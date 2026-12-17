// ================================
// 应用更新流程（与 Electron 无关，便于测试）
// 启动后延迟检查一次，之后定期检查；菜单“帮助 → 检查更新…”手动检查。
// - 能原地安装：确认后后台下载（可暂停），完成后保存并重启安装。
// - 未识别的发行方式：独立查询 GitHub Release，展示相应发布页。
// 自动检查只在发现新版本时打扰用户，同一版本选过“稍后”后本次运行不再提示；手动检查总是给出结果
// ================================

import { isTransientUpdateError } from './update-network';
import type { DownloadActivity } from './update-transfer';

export interface UpdateCheck {
  isUpdateAvailable: boolean;
  updateInfo: { version: string };
}

/** electron-updater 的 AppUpdater 中用到的部分 */
export interface Updater {
  checkForUpdates(): Promise<UpdateCheck | null>;
  downloadUpdate(): Promise<unknown>;
  downloadActivity?(): DownloadActivity;
  pauseDownload?(): void;
  quitAndInstall(): void | Promise<void>;
}

export class UpdateDownloadPaused extends Error {
  constructor() {
    super('更新下载已暂停');
    this.name = 'UpdateDownloadPaused';
  }
}

/** 便携版不能原地更新，已由用户选择另存或取消，保持当前应用运行。 */
export const UPDATE_WITHOUT_INSTALL = Symbol('update-without-install');

export interface UpdateMessage {
  type: 'info' | 'warning' | 'error';
  message: string;
  detail?: string;
  /** 默认只有“好”；最后一个按钮同时是取消（Esc / 关闭对话框） */
  buttons?: string[];
}

export interface UpdateServiceDeps {
  updater: Updater;
  currentVersion: string;
  canInstallInPlace: () => Promise<boolean>;
  checkForRelease: () => Promise<UpdateCheck>;
  /** 显示对话框，返回所点按钮的序号 */
  showMessage: (message: UpdateMessage) => Promise<number>;
  openExternal: (url: string) => Promise<void>;
  /** 某个版本的下载页 */
  releaseUrl: (version: string) => string;
  log?: Pick<Console, 'info' | 'warn'>;
}

export interface UpdateSchedule {
  initialDelayMs?: number;
  intervalMs?: number;
}

export interface UpdateService {
  /** 手动检查：无论结果如何都告诉用户 */
  checkNow(): Promise<void>;
  /** 自动检查：只在有新版本时提示 */
  checkInBackground(): Promise<void>;
  start(schedule?: UpdateSchedule): void;
  stop(): void;
}

export const DEFAULT_INITIAL_DELAY_MS = 10_000;
export const DEFAULT_INTERVAL_MS = 6 * 60 * 60 * 1000;

type Phase = 'idle' | 'checking' | 'downloading' | 'downloaded' | 'installing';

/** electron-updater 的错误信息可能带整段响应内容，对话框里只显示开头 */
function describeError(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.length > 300 ? `${text.slice(0, 300)}…` : text;
}

export function createUpdateService(deps: UpdateServiceDeps): UpdateService {
  const { updater, currentVersion, showMessage, log = console } = deps;
  let phase: Phase = 'idle';
  let downloadedVersion = '';
  let pausedVersion = '';
  /** 本次运行中用户选过“稍后”的版本，自动检查不再提示 */
  const postponed = new Set<string>();
  let initialTimer: ReturnType<typeof setTimeout> | null = null;
  let intervalTimer: ReturnType<typeof setInterval> | null = null;

  async function openDownloadPage(version: string): Promise<void> {
    try {
      await deps.openExternal(deps.releaseUrl(version));
    } catch (error) {
      log.warn('[Updater] 打开下载页失败:', error);
    }
  }

  async function installDownloaded(): Promise<void> {
    phase = 'installing';
    try {
      await updater.quitAndInstall();
    } catch (error) {
      log.warn('[Updater] 安装更新失败:', error);
      await showMessage({ type: 'error', message: '安装更新失败', detail: describeError(error) });
    } finally {
      // 退出被未保存的草稿阻止时，还能从更新入口继续安装。
      phase = 'downloaded';
    }
  }

  async function offerDownloadPage(version: string): Promise<void> {
    const choice = await showMessage({
      type: 'info',
      message: `发现新版本 ${version}`,
      detail:
        `当前版本 ${currentVersion}。\n` +
        '请从官方下载页下载适用于当前系统和安装方式的新版本。',
      buttons: ['前往下载', '稍后'],
    });
    if (choice === 0) await openDownloadPage(version);
    else postponed.add(version);
  }

  async function offerInstall(version: string): Promise<void> {
    const resuming = pausedVersion === version;
    const choice = await showMessage({
      type: 'info',
      message: `发现新版本 ${version}`,
      detail: resuming
        ? '继续下载后会复用已经保存的数据。下载和校验完成后将保存草稿并安装更新。'
        : `当前版本 ${currentVersion}。新版本会在后台下载，校验通过后保存草稿并重启安装。`,
      buttons: [resuming ? '继续下载' : '下载并安装', '稍后'],
    });
    if (choice !== 0) {
      postponed.add(version);
      return;
    }
    phase = 'downloading';
    try {
      for (;;) {
        try {
          if (await updater.downloadUpdate() === UPDATE_WITHOUT_INSTALL) {
            postponed.add(version);
            pausedVersion = '';
            return;
          }
          break;
        } catch (error) {
          if (error instanceof UpdateDownloadPaused) {
            pausedVersion = version;
            postponed.add(version);
            return;
          }
          log.warn('[Updater] 下载或安装更新失败:', error);
          const canResume = isTransientUpdateError(error);
          const next = await showMessage({
            type: 'warning',
            message: '新版本下载或安装失败',
            detail: canResume
              ? `${describeError(error)}\n网络恢复后可继续下载，已下载的数据会保留。`
              : `${describeError(error)}\n可以重新检查更新并重试。`,
            buttons: canResume ? ['继续下载', '关闭'] : ['关闭'],
          });
          if (canResume && next === 0) continue;
          if (canResume) pausedVersion = version;
          return;
        }
      }
      phase = 'downloaded';
      downloadedVersion = version;
      pausedVersion = '';
      await installDownloaded();
    } finally {
      if (phase === 'downloading') phase = 'idle';
    }
  }

  async function showDownloadActivity(): Promise<void> {
    const { percent, retryInMs } = updater.downloadActivity?.() ?? {};
    const progress = percent !== undefined ? `已下载 ${Math.floor(percent)}%。` : '';
    const detail = retryInMs
      ? `${progress}网络中断，正在等待重试。`
      : `${progress}校验通过后会保存草稿并重启安装。`;
    const choice = await showMessage({
      type: 'info',
      message: '正在下载新版本',
      detail,
      ...(updater.pauseDownload ? { buttons: ['暂停下载', '后台继续'] } : {}),
    });
    if (choice === 0 && phase === 'downloading') updater.pauseDownload?.();
  }

  async function check(manual: boolean): Promise<void> {
    if (phase === 'checking' || phase === 'downloading') {
      if (manual) {
        if (phase === 'checking') await showMessage({ type: 'info', message: '正在检查更新…' });
        else await showDownloadActivity();
      }
      return;
    }
    if (phase === 'installing') {
      if (manual) await showMessage({ type: 'info', message: '正在安装更新…' });
      return;
    }
    if (phase === 'downloaded') {
      if (manual && await showMessage({
        type: 'info',
        message: `新版本 ${downloadedVersion} 已下载`,
        buttons: ['安装并重启', '稍后'],
      }) === 0) await installDownloaded();
      return;
    }

    phase = 'checking';
    try {
      const native = await deps.canInstallInPlace() ? await updater.checkForUpdates() : null;
      const result = native ?? await deps.checkForRelease();
      if (!result.isUpdateAvailable) {
        if (manual) {
          await showMessage({
            type: 'info',
            message: native ? '已是最新版本' : '没有适用于当前安装包的新版本',
            detail: `当前版本 ${currentVersion}。`,
          });
        }
        return;
      }

      const { version } = result.updateInfo;
      if (!manual && postponed.has(version)) return;
      log.info(`[Updater] 发现新版本 ${version}（当前 ${currentVersion}），${native ? '可在应用内安装' : '引导到下载页'}`);
      if (native) await offerInstall(version);
      else await offerDownloadPage(version);
    } catch (error) {
      log.warn('[Updater] 检查更新失败:', error);
      if (manual) {
        await showMessage({ type: 'error', message: '检查更新失败', detail: describeError(error) });
      }
    } finally {
      if (phase === 'checking') phase = 'idle';
    }
  }

  function clearTimers(): void {
    if (initialTimer) clearTimeout(initialTimer);
    if (intervalTimer) clearInterval(intervalTimer);
    initialTimer = null;
    intervalTimer = null;
  }

  return {
    checkNow: () => check(true),
    checkInBackground: () => check(false),
    start({ initialDelayMs = DEFAULT_INITIAL_DELAY_MS, intervalMs = DEFAULT_INTERVAL_MS } = {}) {
      clearTimers();
      initialTimer = setTimeout(() => void check(false), initialDelayMs);
      intervalTimer = setInterval(() => void check(false), intervalMs);
      // 定时器不阻止应用退出
      initialTimer.unref?.();
      intervalTimer.unref?.();
    },
    stop() {
      clearTimers();
      updater.pauseDownload?.();
    },
  };
}
