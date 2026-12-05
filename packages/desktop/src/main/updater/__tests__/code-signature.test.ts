// ================================
// 能否原地安装更新：只有 Developer ID 签名（有 TeamIdentifier）的 macOS 应用可以
// ================================

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appBundlePath, detectUpdateDistribution, hasTeamIdentifier } from '../code-signature';

const EXE = '/Applications/Code Reader.app/Contents/MacOS/Code Reader';

describe('appBundlePath', () => {
  it('取可执行文件所在的 .app 包', () => {
    expect(appBundlePath(EXE)).toBe('/Applications/Code Reader.app');
    expect(appBundlePath('/usr/local/bin/code-reader')).toBeNull();
  });
});

describe('hasTeamIdentifier', () => {
  it('Developer ID 签名有 TeamIdentifier；ad-hoc 签名为 not set', () => {
    expect(hasTeamIdentifier('Signature size=9000\nTeamIdentifier=ABCDE12345\n')).toBe(true);
    expect(hasTeamIdentifier('Signature=adhoc\nTeamIdentifier=not set\n')).toBe(false);
    expect(hasTeamIdentifier('code object is not signed at all')).toBe(false);
  });
});

describe('发行包更新路线', () => {
  let folder: string;
  let executablePath: string;
  let resourcesPath: string;

  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), 'cr-updater-'));
    executablePath = join(folder, 'Code Reader.exe');
    resourcesPath = join(folder, 'resources');
    await mkdir(resourcesPath);
  });

  afterEach(async () => { await rm(folder, { force: true, recursive: true }); });

  const detect = (platform: NodeJS.Platform, env: NodeJS.ProcessEnv = {}) =>
    detectUpdateDistribution({ platform, executablePath, resourcesPath, env });

  it('Windows：仅安装版且明确配置了发布者时运行 NSIS 更新器', async () => {
    const config = join(resourcesPath, 'app-update.yml');
    await writeFile(config, 'publisherName: ["Code Reader"]\n');
    expect(await detect('win32')).toEqual({ target: 'nsis', inPlace: false });
    await writeFile(join(folder, 'Uninstall Code Reader.exe'), '');
    expect(await detect('win32')).toEqual({ target: 'nsis', inPlace: true });
    await writeFile(config, 'publisherName: Code Reader\n');
    expect(await detect('win32')).toEqual({ target: 'nsis', inPlace: true });
    expect(await detect('win32', { PORTABLE_EXECUTABLE_FILE: 'Code-Reader-portable.exe' })).toEqual({ target: 'portable', inPlace: false });

    for (const value of ['{}', 'publisherName: []', 'publisherName: ["  "]', 'publisherName: [0]', 'publisherName: [', 'publisherNames: [Code Reader]']) {
      await writeFile(config, value);
      expect(await detect('win32')).toEqual({ target: 'nsis', inPlace: false });
    }
  });

  it('Linux：用实际运行路径区分 AppImage 和沿用其环境的 deb', async () => {
    expect(await detect('linux')).toEqual({ target: 'linux', inPlace: false });
    const env = { APPIMAGE: join(folder, 'Code-Reader.AppImage'), APPDIR: folder };
    expect(await detect('linux', env)).toEqual({ target: 'appimage', inPlace: true });
    expect(await detect('linux', { ...env, APPDIR: join(folder, 'other') })).toEqual({ target: 'linux', inPlace: false });
    await writeFile(join(resourcesPath, 'package-type'), 'deb\n');
    expect(await detect('linux', env)).toEqual({ target: 'appimage', inPlace: true });
    expect(await detect('linux', { ...env, APPDIR: join(folder, 'other') })).toEqual({ target: 'deb', inPlace: false });
  });

  it('macOS 读取 .app 包的签名信息', async () => {
    const signed = vi.fn(async () => ({ stdout: '', stderr: 'TeamIdentifier=ABCDE12345\n' }));
    expect(await detectUpdateDistribution({ platform: 'darwin', executablePath: EXE, resourcesPath, env: {} }, signed))
      .toEqual({ target: 'mac', inPlace: true });
    expect(signed).toHaveBeenCalledWith('codesign', [
      '-dv',
      '--verbose=2',
      '/Applications/Code Reader.app',
    ]);

    const adhoc = vi.fn(async () => ({
      stdout: '',
      stderr: 'Signature=adhoc\nTeamIdentifier=not set\n',
    }));
    expect(await detectUpdateDistribution({ platform: 'darwin', executablePath: EXE, resourcesPath, env: {} }, adhoc))
      .toEqual({ target: 'mac', inPlace: false });
  });

  it('macOS 不在 .app 中或 codesign 失败时不能原地安装', async () => {
    const run = vi.fn(async () => Promise.reject(new Error('not signed')));
    expect(await detectUpdateDistribution({ platform: 'darwin', executablePath: '/tmp/electron', resourcesPath, env: {} }, run))
      .toEqual({ target: 'mac', inPlace: false });
    expect(await detectUpdateDistribution({ platform: 'darwin', executablePath: EXE, resourcesPath, env: {} }, run))
      .toEqual({ target: 'mac', inPlace: false });
  });
});
