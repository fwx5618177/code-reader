import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { net } from 'electron';
import type { ReleaseTarget } from './code-signature';
import { checkOfficialRelease, type OfficialUpdateCheck } from './release-feed';
import type { PrepareUpdate, PreparedUpdate } from './release-installer';
import { retryUpdateRequest } from './update-network';
import { UPDATE_WITHOUT_INSTALL, UpdateDownloadPaused, type Updater } from './update-service';
import { UpdateTransfer, type DownloadActivity } from './update-transfer';
import { createUpdateAssetFetch } from './updater-transport';

export function createReleaseUpdater(
  currentVersion: string, target: ReleaseTarget, cache: string, prepareInstall: PrepareUpdate,
): Updater {
  let latest: OfficialUpdateCheck | undefined;
  let pending: PreparedUpdate | undefined;
  let active: AbortController | undefined;
  let activity: DownloadActivity = {};
  const fetch = createUpdateAssetFetch();

  return {
    async checkForUpdates() {
      latest = await retryUpdateRequest(() => checkOfficialRelease(
        currentVersion, target, process.arch, (url, options) => net.fetch(url, options), true,
      ));
      if (latest.isUpdateAvailable && !latest.asset) throw new Error('新版本缺少可验证的安装包。');
      return latest;
    },
    async downloadUpdate() {
      if (!latest?.isUpdateAvailable || !latest.asset) throw new Error('没有可验证的更新包。');
      const { asset, updateInfo } = latest;
      const controller = new AbortController();
      active = controller;
      activity = {};
      const transfer = new UpdateTransfer(
        join(cache, 'update-transfers'), JSON.stringify(asset), fetch, controller.signal,
        next => { activity = { ...activity, ...next }; },
      );
      let directory: string | undefined;
      try {
        await transfer.prepare();
        const staging = join(cache, 'update-downloads');
        await mkdir(staging, { recursive: true, mode: 0o700 });
        directory = await mkdtemp(join(staging, 'download-'));
        const archive = await transfer.installer(
          new URL(asset.url), join(directory, asset.name), { algorithm: 'sha256', value: asset.sha256 },
          {
            headers: new Headers(),
            size: asset.size,
            onProgress: (done, total) => { activity = { percent: (done / total) * 100 }; },
          },
        );
        if (pending) {
          await pending.discard();
          pending = undefined;
        }
        const staged = await prepareInstall(archive, updateInfo.version, asset.sha256, controller.signal);
        if (!staged) {
          await transfer.clear().catch(console.warn);
          return UPDATE_WITHOUT_INSTALL;
        }
        if (controller.signal.aborted) {
          await staged.discard().catch(console.warn);
          controller.signal.throwIfAborted();
        }
        pending = staged;
        await transfer.clear().catch(console.warn);
        return undefined;
      } catch (error) {
        controller.signal.throwIfAborted();
        throw error;
      } finally {
        active = undefined;
        if (directory) await rm(directory, { recursive: true, force: true }).catch(console.warn);
        await transfer.release().catch(console.warn);
      }
    },
    downloadActivity: () => activity,
    pauseDownload: () => active?.abort(new UpdateDownloadPaused()),
    async quitAndInstall() {
      if (!pending) throw new Error('更新包尚未准备完成。');
      await pending.install();
    },
  };
}
