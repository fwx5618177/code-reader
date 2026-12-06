import { execFile, spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, copyFile, lstat, mkdtemp, realpath, rm } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { app, shell } from 'electron';
import { appBundlePath, type ReleaseTarget } from './code-signature';

const run = promisify(execFile);
const STAGE_PREFIX = '.code-reader-update-';
const MAC_HELPER = 'code-reader-update';

export interface PreparedUpdate {
  install(): void | Promise<void>;
  discard(): Promise<void>;
}

export type PrepareUpdate = (archive: string, version: string) => Promise<PreparedUpdate>;
export type QuitForUpdate = (launch: () => Promise<void>) => Promise<void>;

export function updateFailureFile(): string {
  return join(app.getPath('userData'), 'update-install-error.log');
}

async function canAccess(path: string, mode = constants.F_OK): Promise<boolean> {
  try {
    await access(path, mode);
    return true;
  } catch {
    return false;
  }
}

async function launchDetached(command: string, args: string[], env?: NodeJS.ProcessEnv): Promise<void> {
  const child = spawn(command, args, {
    detached: true,
    stdio: ['ignore', 'pipe', 'ignore'],
    env,
    windowsHide: true,
    cwd: app.getPath('userData'),
  });
  // 安装助手须确认已经开始等待旧进程，避免在系统拒绝运行助手时先退出应用。
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('安装助手启动超时。')), 10_000);
      const finish = (error?: Error) => {
        clearTimeout(timer);
        if (error) reject(error);
        else resolve();
      };
      child.once('error', finish);
      child.once('close', () => finish(new Error('安装助手未能启动。')));
      child.stdout.once('data', (chunk: Buffer) => {
        finish(chunk.toString('utf8').startsWith('READY') ? undefined : new Error('安装助手响应无效。'));
      });
    });
  } catch (error) {
    child.kill();
    throw error;
  } finally {
    child.stdout.destroy();
  }
  child.unref();
}

function removeStage(directory: string): Promise<void> {
  return rm(directory, { force: true, recursive: true });
}

async function bundleProperty(bundle: string, key: string): Promise<string> {
  const plist = join(bundle, 'Contents', 'Info.plist');
  return (await run('/usr/libexec/PlistBuddy', ['-c', `Print ${key}`, plist])).stdout.trim();
}

async function prepareMac(archive: string, version: string, bundle: string, quit: QuitForUpdate): Promise<PreparedUpdate> {
  // 同卷交换保证替换时应用路径始终存在。不可写的安装目录在退出前报告错误。
  const directory = await mkdtemp(join(dirname(bundle), STAGE_PREFIX));
  try {
    const staged = join(directory, 'Code Reader.app');
    await run('/usr/bin/ditto', ['-x', '-k', archive, directory]);
    await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', staged]);
    const [identifier, bundleVersion, executable] = await Promise.all([
      bundleProperty(staged, 'CFBundleIdentifier'),
      bundleProperty(staged, 'CFBundleShortVersionString'),
      bundleProperty(staged, 'CFBundleExecutable'),
    ]);
    if (identifier !== 'com.codereader.app' || bundleVersion !== version || executable !== 'Code Reader') {
      throw new Error('macOS 更新包的应用标识或版本不匹配。');
    }
    const helper = join(directory, MAC_HELPER);
    await copyFile(join(bundle, 'Contents', 'MacOS', MAC_HELPER), helper, constants.COPYFILE_EXCL);
    return {
      install: () => quit(async () => {
        if (await bundleProperty(bundle, 'CFBundleShortVersionString') !== app.getVersion()) {
          throw new Error('安装目录中的应用已变化。请打开该目录中的版本后重新检查更新。');
        }
        await launchDetached(helper, [String(process.pid), bundle, staged, updateFailureFile()]);
      }),
      discard: () => removeStage(directory),
    };
  } catch (error) {
    await removeStage(directory).catch(console.warn);
    throw error;
  }
}

// 参数由固定环境变量传入，文件名中的引号、空格和 PowerShell 元字符不会被当作命令。
const WINDOWS_INSTALL = String.raw`
$ErrorActionPreference = 'Stop'
$target = $env:CODEREADER_UPDATE_TARGET
$stage = $env:CODEREADER_UPDATE_STAGE
$installer = Join-Path $stage 'update.exe'
$backup = Join-Path $stage 'previous.exe'
$swapped = $false
$retainBackup = $false
$canRelaunch = $false
try {
  $parent = Get-Process -Id ([int]$env:CODEREADER_UPDATE_PID) -ErrorAction SilentlyContinue
  [Console]::WriteLine('READY')
  [Console]::Out.Flush()
  if ($parent -and !$parent.WaitForExit(120000)) { throw 'The previous instance is still running.' }
  $canRelaunch = $true
  if ($env:CODEREADER_UPDATE_MODE -eq 'portable') {
    # 便携启动器会在应用进程退出后再释放自身文件句柄。
    for ($i = 0; $i -lt 80; $i++) {
      try {
        [IO.File]::Replace($installer, $target, $backup)
        $swapped = $true
        break
      } catch [IO.IOException] {
        if ($i -eq 79) { throw }
        Start-Sleep -Milliseconds 250
      }
    }
    Start-Process -FilePath $target
  } else {
    $process = Start-Process -FilePath $installer -ArgumentList '--updated','/S','--force-run' -PassThru -Wait
    if ($process.ExitCode -ne 0) { throw "Installer exited with code $($process.ExitCode)." }
  }
} catch {
  $failure = $_.Exception.Message
  if ($swapped) {
    try { [IO.File]::Replace($backup, $target, $null) }
    catch { $retainBackup = $true; $failure += " Rollback failed. Backup: $backup" }
  }
  [IO.File]::WriteAllText($env:CODEREADER_UPDATE_REPORT, $failure)
  if ($canRelaunch -and !$retainBackup) { Start-Process -FilePath $target -ErrorAction SilentlyContinue }
} finally {
  if (!$retainBackup) {
    Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue
  }
}
`;

async function prepareWindows(
  archive: string, mode: 'portable' | 'nsis', executable: string, quit: QuitForUpdate,
): Promise<PreparedUpdate> {
  const parent = mode === 'portable' ? dirname(executable) : app.getPath('userData');
  const directory = await mkdtemp(join(parent, STAGE_PREFIX));
  try {
    await copyFile(archive, join(directory, 'update.exe'), constants.COPYFILE_EXCL);
    const command = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const script = Buffer.from(WINDOWS_INSTALL, 'utf16le').toString('base64');
    return {
      install: () => quit(() => launchDetached(command, ['-NoProfile', '-NonInteractive', '-EncodedCommand', script], {
        ...process.env,
        CODEREADER_UPDATE_PID: String(process.pid),
        CODEREADER_UPDATE_MODE: mode,
        CODEREADER_UPDATE_TARGET: executable,
        CODEREADER_UPDATE_STAGE: directory,
        CODEREADER_UPDATE_REPORT: updateFailureFile(),
      })),
      discard: () => removeStage(directory),
    };
  } catch (error) {
    await removeStage(directory).catch(console.warn);
    throw error;
  }
}

async function prepareDeb(archive: string, flush: () => Promise<void>): Promise<PreparedUpdate> {
  const directory = await mkdtemp(join(app.getPath('userData'), STAGE_PREFIX));
  const path = join(directory, 'code-reader.deb');
  try {
    await copyFile(archive, path, constants.COPYFILE_EXCL);
    return {
      async install() {
        if (await canAccess('/usr/bin/pkcon', constants.X_OK)) {
          await flush();
          await run('/usr/bin/pkcon', ['-y', 'install-local', path], { timeout: 10 * 60 * 1000 });
          await removeStage(directory).catch(console.warn);
          app.relaunch();
          app.quit();
          return;
        }
        // 发行版没有 PackageKit 时交给已注册的系统安装程序处理本地文件。
        const error = await shell.openPath(path);
        if (error) throw new Error(error);
      },
      discard: () => removeStage(directory),
    };
  } catch (error) {
    await removeStage(directory).catch(console.warn);
    throw error;
  }
}

export async function findReleaseInstaller(
  target: ReleaseTarget, executable: string, quit: QuitForUpdate, flush: () => Promise<void>,
): Promise<PrepareUpdate | undefined> {
  switch (target) {
    case 'mac': {
      const bundle = appBundlePath(executable);
      if (!bundle || !await canAccess(join(bundle, 'Contents', 'MacOS', MAC_HELPER), constants.X_OK)) return;
      return (archive, version) => prepareMac(archive, version, bundle, quit);
    }
    case 'portable': {
      const wrapper = process.env.PORTABLE_EXECUTABLE_FILE;
      if (!wrapper || !isAbsolute(wrapper) || !wrapper.toLowerCase().endsWith('.exe') ||
          dirname(wrapper) !== process.env.PORTABLE_EXECUTABLE_DIR) return;
      if (!(await lstat(wrapper).catch(() => undefined))?.isFile()) return;
      const installed = await realpath(wrapper);
      return archive => prepareWindows(archive, 'portable', installed, quit);
    }
    case 'nsis': {
      const uninstaller = join(dirname(executable), `Uninstall ${basename(executable)}`);
      if (!await canAccess(uninstaller)) return;
      return archive => prepareWindows(archive, 'nsis', executable, quit);
    }
    case 'deb':
      return archive => prepareDeb(archive, flush);
    default:
      return;
  }
}
