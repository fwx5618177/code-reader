import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const host = vi.hoisted(() => {
  const appImage = { checkForUpdates: vi.fn(), autoDownload: true, autoInstallOnAppQuit: false };
  return {
    appImage,
    makeAppImageUpdater: vi.fn(function () { return appImage; }),
    defaultUpdater: vi.fn(),
    inferDistribution: vi.fn(),
    fetch: vi.fn(),
    dialog: vi.fn(),
    openExternal: vi.fn(),
  };
});

vi.mock('electron', () => ({
  app: { isPackaged: true, getVersion: () => '1.0.0', getPath: () => '/app/exe' },
  BrowserWindow: { getFocusedWindow: () => null },
  dialog: { showMessageBox: host.dialog },
  net: { fetch: host.fetch },
  shell: { openExternal: host.openExternal },
}));

vi.mock('../code-signature', async (importOriginal) => ({
  ...await importOriginal<typeof import('../code-signature')>(),
  detectUpdateDistribution: host.inferDistribution,
}));

vi.mock('electron-updater', () => ({
  default: {
    AppImageUpdater: host.makeAppImageUpdater,
    get autoUpdater() { return host.defaultUpdater(); },
  },
}));

import { setupAutoUpdate, stopAutoUpdate } from '..';

const lifecycle = { flush: vi.fn(async () => {}), quit: vi.fn(async () => {}) };

beforeEach(() => {
  host.makeAppImageUpdater.mockImplementation(function () { return host.appImage; });
  host.dialog.mockResolvedValue({ response: 0 });
});

afterEach(stopAutoUpdate);

describe('打包应用的更新入口', () => {
  it('AppImage 显式使用自己的安装器，避免采用 package-type 选择的默认安装器', async () => {
    host.inferDistribution.mockResolvedValue({ target: 'appimage', inPlace: true });
    host.appImage.checkForUpdates.mockResolvedValue({ isUpdateAvailable: false, updateInfo: { version: '1.0.0' } });

    await setupAutoUpdate(lifecycle)!.checkNow();

    expect(host.appImage.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(host.appImage.autoDownload).toBe(false);
    expect(host.appImage.autoInstallOnAppQuit).toBe(true);
    expect(host.defaultUpdater).not.toHaveBeenCalled();
    expect(host.fetch).not.toHaveBeenCalled();
  });

  it('通过官方发布源提供手动下载，完全不加载默认安装器', async () => {
    host.inferDistribution.mockResolvedValue({ target: 'mac', inPlace: false });
    host.fetch.mockResolvedValue(new Response(JSON.stringify([{
      tag_name: 'v1.1.0', draft: false, prerelease: false,
      assets: [{ name: `Code-Reader-1.1.0-mac-${process.arch}.dmg`, size: 1024, state: 'uploaded' }],
    }])));

    await setupAutoUpdate(lifecycle)!.checkNow();

    expect(host.dialog).toHaveBeenCalledWith(expect.objectContaining({ message: '发现新版本 1.1.0', buttons: ['前往下载', '稍后'] }));
    expect(host.openExternal).toHaveBeenCalledWith('https://github.com/fwx5618177/code-reader/releases/tag/v1.1.0');
    expect(host.defaultUpdater).not.toHaveBeenCalled();
  });
});
