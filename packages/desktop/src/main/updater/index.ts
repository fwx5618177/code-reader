// ================================
// 自动更新（electron-updater）
// 打包应用按安装类型选用原生更新器或经官方摘要校验的发布包安装器。
// ================================

import { join } from 'node:path';
import { readFile, rm } from 'node:fs/promises';
import { app, BrowserWindow, dialog, net, shell, type MessageBoxOptions } from 'electron';
import type { UpdateCheckResult } from 'electron-updater';
import { detectUpdateDistribution, type ReleaseTarget } from './code-signature';
import { checkOfficialRelease, releaseUrl } from './release-feed';
import { findReleaseInstaller, updateFailureFile, type QuitForUpdate } from './release-installer';
import { createReleaseUpdater } from './release-updater';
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
function lazyUpdater(target: ReleaseTarget, flush: () => Promise<void>): Updater {
  let loading: ReturnType<typeof loadAutoUpdater> | null = null;
  let latest: UpdateCheckResult | null = null;
  let activeDownload: AbortController | null = null;
  let activity: DownloadActivity = {};
  const get = () => (loading ??= loadAutoUpdater(target));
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
    async quitAndInstall() {
      await flush();
      const { updater } = await get();
      // Windows 安装包更新在原安装位置静默执行；系统仍按安装权限决定是否显示授权。
      if (target === 'nsis') updater.quitAndInstall(true, true);
      else updater.quitAndInstall();
    },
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

export interface UpdateLifecycle {
  flush(): Promise<void>;
  quit: QuitForUpdate;
}

async function showPreviousInstallError(): Promise<void> {
  const path = updateFailureFile();
  const detail = await readFile(path, 'utf8').catch(() => '');
  if (!detail) return;
  await rm(path, { force: true });
  await showMessage({ type: 'warning', message: '上次更新未完成', detail: detail.trim().slice(0, 300) });
}

/** 创建更新服务；开发环境（未打包）返回 null */
export function setupAutoUpdate(lifecycle: UpdateLifecycle): UpdateService | null {
  if (!app.isPackaged) return null;
  const currentVersion = app.getVersion();
  let distribution: ReturnType<typeof detectUpdateDistribution> | undefined;
  const getDistribution = () => (distribution ??= detectUpdateDistribution({
    platform: process.platform,
    executablePath: app.getPath('exe'),
    resourcesPath: process.resourcesPath,
    env: process.env,
  }));
  let selection: Promise<Updater | undefined> | undefined;
  let active: Updater | undefined;
  const select = () => (selection ??= getDistribution().then(async ({ target, inPlace }) => {
    if (inPlace) return (active = lazyUpdater(target, lifecycle.flush));
    const installer = await findReleaseInstaller(target, app.getPath('exe'), lifecycle.quit, lifecycle.flush);
    if (installer) return (active = createReleaseUpdater(currentVersion, target, app.getPath('userData'), installer));
    return undefined;
  }).catch(error => {
    selection = undefined;
    throw error;
  }));
  const requireUpdater = () => {
    if (!active) throw new Error('当前安装方式没有可用的更新器。');
    return active;
  };
  service = createUpdateService({
    updater: {
      checkForUpdates: () => requireUpdater().checkForUpdates(),
      downloadUpdate: () => requireUpdater().downloadUpdate(),
      downloadActivity: () => active?.downloadActivity?.() ?? {},
      pauseDownload: () => active?.pauseDownload?.(),
      quitAndInstall: () => requireUpdater().quitAndInstall(),
    },
    currentVersion,
    canInstallInPlace: async () => Boolean(await select()),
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
  void showPreviousInstallError().catch(error => console.warn('[Updater] 无法读取安装结果:', error));
  return service;
}

export function stopAutoUpdate(): void {
  service?.stop();
  service = null;
}
