// ================================
// 自动更新（electron-updater）
// 只在打包后的应用中启用：按发行包决定走原地更新或官方 GitHub Release 下载页。
// 流程见 update-service；能否原地安装见 code-signature
// ================================

import { join } from 'node:path';
import { app, BrowserWindow, dialog, net, shell, type MessageBoxOptions } from 'electron';
import type { UpdateCheckResult } from 'electron-updater';
import { detectUpdateDistribution, type ReleaseTarget } from './code-signature';
import { checkOfficialRelease, releaseUrl } from './release-feed';
import { retryUpdateRequest } from './update-network';
import type { DownloadActivity } from './update-transfer';
import { createUpdateAssetFetch, downloadUpdateWithResume } from './updater-transport';
import {
  createUpdateService,
  UpdateDownloadPaused,
  type Updater,
  type UpdateMessage,
  type UpdateService,
} from './update-service';

let service: UpdateService | null = null;

async function loadAutoUpdater(target: ReleaseTarget) {
  // electron-updater 是 CommonJS 包，主进程以 ESM 动态导入时 module.exports 位于 default 上
  const mod = await import('electron-updater');
  const api = mod.default ?? mod;
  // 多个 Linux 目标可共用打包目录，其 deb 标记可能被一并打进 AppImage。
  const updater = target === 'appimage' ? new api.AppImageUpdater() : api.autoUpdater;
  updater.autoDownload = false;
  updater.autoInstallOnAppQuit = true;
  return { updater, CancellationToken: api.CancellationToken };
}

/** 首次检查时才加载 electron-updater，不拖慢启动 */
function lazyUpdater(getTarget: () => Promise<ReleaseTarget>): Updater {
  let loading: ReturnType<typeof loadAutoUpdater> | null = null;
  let latest: UpdateCheckResult | null = null;
  let activeDownload: AbortController | null = null;
  let activity: DownloadActivity = {};
  const get = () => (loading ??= getTarget().then(loadAutoUpdater));
  return {
    async checkForUpdates() {
      const { updater } = await get();
      latest = await retryUpdateRequest(() => updater.checkForUpdates());
      return latest;
    },
    async downloadUpdate() {
      if (!latest?.isUpdateAvailable) throw new Error('请先检查可用的新版本');
      const { updater, CancellationToken } = await get();
      const token = new CancellationToken();
      const controller = new AbortController();
      const onAbort = () => token.cancel();
      activeDownload = controller;
      activity = {};
      controller.signal.addEventListener('abort', onAbort, { once: true });
      try {
        return await downloadUpdateWithResume({
          updater,
          update: latest.updateInfo,
          token,
          // 更新器会清理自身的 pending 目录，续传缓存必须独立保存。
          cacheDir: join(app.getPath('userData'), 'update-transfers'),
          fetch: createUpdateAssetFetch(updater),
          signal: controller.signal,
          onActivity: next => { activity = { ...activity, ...next }; },
        });
      } catch (error) {
        controller.signal.throwIfAborted();
        throw error;
      } finally {
        controller.signal.removeEventListener('abort', onAbort);
        activeDownload = null;
      }
    },
    downloadActivity: () => activity,
    pauseDownload: () => activeDownload?.abort(new UpdateDownloadPaused()),
    quitAndInstall: () => void get().then(({ updater }) => updater.quitAndInstall()),
  };
}

async function showMessage({
  type,
  message,
  detail,
  buttons = ['好'],
}: UpdateMessage): Promise<number> {
  const options: MessageBoxOptions = {
    type,
    title: '检查更新',
    message,
    detail,
    buttons,
    defaultId: 0,
    cancelId: buttons.length - 1,
    noLink: true,
  };
  const parent = BrowserWindow.getFocusedWindow();
  const { response } = parent
    ? await dialog.showMessageBox(parent, options)
    : await dialog.showMessageBox(options);
  return response;
}

/** 创建更新服务；开发环境（未打包）返回 null */
export function setupAutoUpdate(): UpdateService | null {
  if (!app.isPackaged) return null;
  const currentVersion = app.getVersion();
  let distribution: ReturnType<typeof detectUpdateDistribution> | undefined;
  const getDistribution = () => (distribution ??= detectUpdateDistribution({
    platform: process.platform,
    executablePath: app.getPath('exe'),
    resourcesPath: process.resourcesPath,
    env: process.env,
  }));
  service = createUpdateService({
    updater: lazyUpdater(async () => (await getDistribution()).target),
    currentVersion,
    canInstallInPlace: async () => (await getDistribution()).inPlace,
    checkForRelease: async () => {
      const { target } = await getDistribution();
      return retryUpdateRequest(() => checkOfficialRelease(
        currentVersion, target, process.arch, (url, options) => net.fetch(url, options),
      ));
    },
    showMessage,
    openExternal: (url) => shell.openExternal(url),
    releaseUrl,
  });
  return service;
}

export function stopAutoUpdate(): void {
  service?.stop();
  service = null;
}
