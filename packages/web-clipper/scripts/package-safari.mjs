import { execFile, spawn } from 'node:child_process';
import { cp, lstat, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const readCommand = promisify(execFile);
const dist = fileURLToPath(new URL('../dist/', import.meta.url));
const nativeSource = fileURLToPath(new URL('../safari/', import.meta.url));
const source = join(dist, 'safari-unpacked');
const name = 'Code Reader Web Clipper';
const extensionName = `${name} Extension`;
const bundleId = 'com.codereader.web-clipper';
const extensionId = `${bundleId}.Extension`;
const output = join(dist, `${name}.app`);
const osVersion = '13.0';
const networkEntitlement = 'com.apple.security.network.client';
const sandboxEntitlement = 'com.apple.security.app-sandbox';
const loopbackATS = { NSExceptionDomains: { '127.0.0.1': { NSExceptionAllowsInsecureHTTPLoads: true } } };

async function command(program, args) {
  await new Promise((resolve, reject) => {
    const child = spawn(program, args, { stdio: 'inherit' });
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`${program} 执行失败（${signal ?? code}）。`));
    });
  });
}

async function regularFiles(directory, prefix = '') {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const relative = join(prefix, entry.name);
    if (entry.isDirectory()) files.push(...await regularFiles(join(directory, entry.name), relative));
    else if (entry.isFile()) files.push(relative);
    else throw new Error(`Safari 扩展资源必须是普通文件：${relative}`);
  }
  return files;
}

async function appInfo(bundle) {
  const { stdout } = await readCommand('/usr/bin/plutil', ['-convert', 'json', '-o', '-', join(bundle, 'Contents', 'Info.plist')]);
  return JSON.parse(stdout);
}

async function verifySignature(bundle, expectedId) {
  const args = ['--verify', '--strict'];
  if (expectedId === bundleId) args.push('--deep');
  await command('/usr/bin/codesign', [...args, bundle]);
  const { stderr } = await readCommand('/usr/bin/codesign', ['--display', '--verbose=4', bundle]);
  if (!stderr.split('\n').includes('Signature=adhoc') || !stderr.split('\n').includes(`Identifier=${expectedId}`)) {
    throw new Error(`预期 ${expectedId} 使用本地临时签名。`);
  }
}

async function verifyBundle(app, stagedSource, files, version) {
  const extension = join(app, 'Contents', 'PlugIns', `${extensionName}.appex`);
  const [appPlist, extensionPlist] = await Promise.all([appInfo(app), appInfo(extension)]);
  if (appPlist.CFBundleIdentifier !== bundleId || appPlist.CFBundlePackageType !== 'APPL' ||
      extensionPlist.CFBundleIdentifier !== extensionId ||
      extensionPlist.NSExtension?.NSExtensionPointIdentifier !== 'com.apple.Safari.web-extension' ||
      appPlist.CFBundleShortVersionString !== version || extensionPlist.CFBundleShortVersionString !== version) {
    throw new Error('Safari 宿主或扩展的包标识、类型或版本与预期不符。');
  }
  if (JSON.stringify(extensionPlist.NSAppTransportSecurity) !== JSON.stringify(loopbackATS)) {
    throw new Error('Safari 扩展的 HTTP 例外必须仅限本机回环地址。');
  }
  const { stdout: entitlements } = await readCommand('/usr/bin/codesign', ['--display', '--entitlements', '-', '--xml', extension]);
  const expectedEntitlements = [networkEntitlement, sandboxEntitlement];
  const actual = entitlements.replace(/\s+/g, '');
  if ([...actual.matchAll(/<key>/g)].length !== expectedEntitlements.length ||
      expectedEntitlements.some((key) => !actual.includes(`<key>${key}</key><true/>`))) {
    throw new Error('Safari 扩展需要且仅使用 App Sandbox 和作为网络客户端的权限。');
  }
  const resources = join(extension, 'Contents', 'Resources');
  for (const file of files) {
    const [expected, actual] = await Promise.all([readFile(join(stagedSource, file)), readFile(join(resources, file))]);
    if (!expected.equals(actual)) throw new Error(`Safari 扩展资源与构建内容不符：${file}`);
  }
  for (const [bundle, info] of [[app, appPlist], [extension, extensionPlist]]) {
    const binary = join(bundle, 'Contents', 'MacOS', info.CFBundleExecutable);
    const { stdout } = await readCommand('/usr/bin/lipo', ['-archs', binary]);
    if (stdout.trim().split(/\s+/).sort().join(' ') !== 'arm64 x86_64') {
      throw new Error(`Safari 宿主和扩展都需要包含 Apple Silicon 与 Intel 架构：${info.CFBundleIdentifier}`);
    }
    await verifySignature(bundle, info.CFBundleIdentifier);
  }
}

async function applyNativeExtension(project, generated) {
  const extension = join(generated, name, extensionName);
  const [transport, handler] = await Promise.all(['ClipperNativeTransport.swift', 'SafariWebExtensionHandler.swift']
    .map((file) => readFile(join(nativeSource, file), 'utf8')));
  await writeFile(join(extension, 'SafariWebExtensionHandler.swift'), `${transport}\n${handler}`);
  await writeFile(join(extension, 'Network.entitlements'), [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<plist version="1.0"><dict>',
    `<key>${sandboxEntitlement}</key><true/>`,
    `<key>${networkEntitlement}</key><true/>`,
    '</dict></plist>',
  ].join('\n'));
  await command('/usr/bin/plutil', ['-insert', 'NSAppTransportSecurity', '-json', JSON.stringify(loopbackATS), join(extension, 'Info.plist')]);

  const filename = join(project, 'project.pbxproj');
  const original = await readFile(filename, 'utf8');
  let hostSettings = 0;
  let extensionSettings = 0;
  // 转换器可能按显示名称生成宿主标识，同时按命令行标识命名扩展。统一暂存项目中的宿主标识。
  const updated = original.replace(/^(\s*PRODUCT_BUNDLE_IDENTIFIER\s*=\s*)"?([^";\s]+)"?;/gm, (setting, prefix, id) => {
    if (id === extensionId) {
      extensionSettings += 1;
      return `${setting}\n\t\t\t\tCODE_SIGN_ENTITLEMENTS = "${extensionName}/Network.entitlements";`;
    }
    if (!id.startsWith('com.codereader.')) throw new Error('转换器生成了未知的 Safari 目标。');
    hostSettings += 1;
    return `${prefix}"${bundleId}";`;
  });
  if (!hostSettings || !extensionSettings) throw new Error('在转换器项目中找不到 Safari 宿主和扩展的签名标识。');
  if (updated !== original) await writeFile(filename, updated);
}

async function existingApp() {
  let stat;
  try {
    stat = await lstat(output);
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
  if (!stat.isDirectory() || (await appInfo(output)).CFBundleIdentifier !== bundleId) {
    throw new Error(`打包目标已被其他文件占用：${output}`);
  }
  return true;
}

async function publish(app, stagedSource, files, version) {
  const staging = await mkdtemp(join(dist, '.safari-package-'));
  const candidate = join(staging, `${name}.app`);
  const backup = join(staging, 'previous.app');
  let preserveBackup = false;
  try {
    await command('/usr/bin/ditto', [app, candidate]);
    await verifyBundle(candidate, stagedSource, files, version);
    const previous = await existingApp();
    if (previous) await rename(output, backup);
    try {
      await rename(candidate, output);
    } catch (error) {
      if (previous) {
        try {
          await rename(backup, output);
        } catch {
          preserveBackup = true;
          throw new Error(`无法替换 Safari 宿主，原产物保留在 ${backup}。`, { cause: error });
        }
      }
      throw error;
    }
  } finally {
    if (!preserveBackup) await rm(staging, { recursive: true, force: true });
  }
}

async function packageSafari() {
  if (process.platform !== 'darwin') throw new Error('Safari 宿主打包需要 macOS 和完整的 Xcode。');
  try {
    if (!(await lstat(source)).isDirectory()) throw new Error(`Safari 扩展资源目录无效：${source}`);
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('请先运行 pnpm --filter @code-reader/web-clipper build。');
    throw error;
  }

  const temporary = await mkdtemp(join(tmpdir(), 'code-reader-safari-'));
  try {
    const web = join(temporary, 'web');
    await cp(source, web, { recursive: true });
    const files = await regularFiles(web);
    const manifest = JSON.parse(await readFile(join(web, 'manifest.json'), 'utf8'));
    if (manifest.manifest_version !== 3 || manifest.minimum_chrome_version !== undefined ||
        !manifest.browser_specific_settings?.safari || typeof manifest.version !== 'string' ||
        !Array.isArray(manifest.permissions) || !manifest.permissions.includes('nativeMessaging') ||
        !/^\d+(?:\.\d+){0,2}$/.test(manifest.version) ||
        ![manifest.action?.default_popup, 'capture.js', 'popup.js', 'popup.css'].every((file) => files.includes(file))) {
      throw new Error('Safari 扩展清单或网页资源不完整。');
    }
    const generated = join(temporary, 'project');
    await command('/usr/bin/xcrun', [
      'safari-web-extension-packager', '--macos-only', '--copy-resources', '--no-prompt', '--no-open', '--swift',
      '--app-name', name, '--bundle-identifier', bundleId, '--project-location', generated, web,
    ]);
    const project = join(generated, name, `${name}.xcodeproj`);
    await applyNativeExtension(project, generated);

    const products = join(temporary, 'products');
    await command('/usr/bin/xcodebuild', [
      '-quiet', '-project', project, '-scheme', name, '-configuration', 'Release',
      '-destination', 'generic/platform=macOS', '-derivedDataPath', join(temporary, 'DerivedData'),
      `CONFIGURATION_BUILD_DIR=${products}`, `MACOSX_DEPLOYMENT_TARGET=${osVersion}`,
      `MARKETING_VERSION=${manifest.version}`, 'CURRENT_PROJECT_VERSION=1',
      'ARCHS=arm64 x86_64', 'ONLY_ACTIVE_ARCH=NO', 'DEBUG_INFORMATION_FORMAT=dwarf', 'GCC_GENERATE_DEBUGGING_SYMBOLS=NO',
      'ENABLE_USER_SELECTED_FILES=none',
      'CODE_SIGN_STYLE=Manual', 'CODE_SIGN_IDENTITY=-', 'CODE_SIGNING_ALLOWED=YES', 'CODE_SIGNING_REQUIRED=YES',
      'CODE_SIGN_INJECT_BASE_ENTITLEMENTS=NO', 'DEVELOPMENT_TEAM=', 'PROVISIONING_PROFILE_SPECIFIER=', 'PROVISIONING_PROFILE=',
      'build',
    ]);
    await publish(join(products, `${name}.app`), web, files, manifest.version);
    console.log(`Safari 本机测试应用已生成：${output}`);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

try {
  await packageSafari();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
