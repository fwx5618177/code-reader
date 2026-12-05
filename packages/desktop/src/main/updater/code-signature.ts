// ================================
// 判断当前应用能否在应用内原地安装更新
// macOS 的 Squirrel.Mac 要求新版本满足当前应用签名的指定要求（designated requirement）：
// ad-hoc 签名的指定要求是本次构建的 cdhash，换一个构建必然不满足，下载后也装不上。
// 因此只有带 Developer ID（有 TeamIdentifier）签名的应用才原地安装，其余引导用户下载安装包替换。
// ================================

import { execFile } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { parse } from 'yaml';

export type RunCommand = (
  file: string,
  args: string[]
) => Promise<{ stdout: string; stderr: string }>;

const runCommand: RunCommand = (file, args) =>
  new Promise((resolve, reject) => {
    execFile(file, args, (error, stdout, stderr) =>
      error ? reject(error) : resolve({ stdout, stderr })
    );
  });

/** 由可执行文件路径（…/Code Reader.app/Contents/MacOS/Code Reader）取 .app 包路径；不在 .app 中时返回 null */
export function appBundlePath(executablePath: string): string | null {
  const match = /^(.*?\.app)\/Contents\/MacOS\//.exec(executablePath);
  return match ? match[1]! : null;
}

/** codesign -dv 的输出（写在 stderr）中带有 TeamIdentifier 时为 Developer ID 签名 */
export function hasTeamIdentifier(codesignOutput: string): boolean {
  const match = /^TeamIdentifier=(.+)$/m.exec(codesignOutput);
  return match != null && /^[A-Z0-9]{10}$/.test(match[1]!.trim());
}

async function canInstallMacUpdateInPlace(
  executablePath: string,
  run: RunCommand
): Promise<boolean> {
  const bundle = appBundlePath(executablePath);
  if (!bundle) return false;
  try {
    const { stdout, stderr } = await run('codesign', ['-dv', '--verbose=2', bundle]);
    return hasTeamIdentifier(`${stdout}\n${stderr}`);
  } catch {
    return false;
  }
}

export type ReleaseTarget = 'mac' | 'nsis' | 'portable' | 'appimage' | 'deb' | 'linux' | 'unsupported';

interface UpdateEnvironment {
  platform: NodeJS.Platform;
  executablePath: string;
  resourcesPath: string;
  env: NodeJS.ProcessEnv;
}

async function canInstallWindowsUpdateInPlace(executablePath: string, resourcesPath: string): Promise<boolean> {
  try {
    // electron-updater 读取单数键，接受一个发布者或发布者列表。
    const config = parse(await readFile(join(resourcesPath, 'app-update.yml'), 'utf8')) as { publisherName?: unknown } | null;
    const publisher = config?.publisherName;
    const names = Array.isArray(publisher) ? publisher : [publisher];
    if (!names.length || !names.every((name) => typeof name === 'string' && name.trim().length > 0)) return false;
    // 解包版和安装版可能共用 app-update.yml，只有 NSIS 安装版旁边有卸载程序。
    const uninstaller = join(dirname(executablePath), `Uninstall ${basename(executablePath)}`);
    return (await stat(uninstaller)).isFile();
  } catch {
    return false;
  }
}

export async function detectUpdateDistribution(
  { platform, executablePath, resourcesPath, env }: UpdateEnvironment,
  run: RunCommand = runCommand,
): Promise<{ target: ReleaseTarget; inPlace: boolean }> {
  if (platform === 'darwin') return { target: 'mac', inPlace: await canInstallMacUpdateInPlace(executablePath, run) };
  if (platform === 'win32') {
    if (env.PORTABLE_EXECUTABLE_FILE || env.PORTABLE_EXECUTABLE_DIR || env.PORTABLE_EXECUTABLE_APP_FILENAME) {
      return { target: 'portable', inPlace: false };
    }
    return { target: 'nsis', inPlace: await canInstallWindowsUpdateInPlace(executablePath, resourcesPath) };
  }
  if (platform === 'linux') {
    if (env.APPIMAGE && isAbsolute(env.APPIMAGE) && env.APPDIR && isAbsolute(env.APPDIR)) {
      // 避免从同一个 shell 启动的解包版误用继承来的 AppImage 路径。
      const fromMount = relative(env.APPDIR, executablePath);
      if (fromMount && fromMount !== '..' && !fromMount.startsWith(`..${sep}`) && !isAbsolute(fromMount)) {
        return { target: 'appimage', inPlace: true };
      }
    }
    const marker = await readFile(join(resourcesPath, 'package-type'), 'utf8').catch(() => '');
    if (marker.trim() === 'deb') return { target: 'deb', inPlace: false };
    return { target: 'linux', inPlace: false };
  }
  return { target: 'unsupported', inPlace: false };
}
