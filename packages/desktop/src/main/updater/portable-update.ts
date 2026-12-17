import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, rename, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { app, dialog, shell } from 'electron';
import { verifiedFile } from './update-transfer';

async function copyVerified(
  archive: string, destination: string, sha256: string, signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  await copyFile(archive, destination, constants.COPYFILE_EXCL);
  try {
    if (!await verifiedFile(destination, { algorithm: 'sha256', value: sha256 }, signal)) {
      throw new Error('便携版副本校验失败，请检查磁盘或网络连接。');
    }
  } catch (error) {
    await unlink(destination).catch(console.warn);
    throw error;
  }
}

async function offerPortableCopy(archive: string, sha256: string, signal: AbortSignal): Promise<void> {
  const { response } = await dialog.showMessageBox({
    type: 'warning',
    title: '更新便携版',
    message: '无法在原目录准备更新',
    detail: '请检查共享盘连接和目录的写入、重命名权限。也可以把已下载的新版另存到本机，退出当前版本后打开新文件。',
    buttons: ['另存为…', '取消'],
    cancelId: 1,
  });
  if (response !== 0) return;
  signal.throwIfAborted();
  const { canceled, filePath } = await dialog.showSaveDialog({
    title: '保存新版便携程序，请选择未使用的文件名',
    defaultPath: join(app.getPath('downloads'), basename(archive)),
    filters: [{ name: 'Windows 便携程序', extensions: ['exe'] }],
  });
  if (canceled || !filePath) return;
  try {
    await copyVerified(archive, filePath, sha256, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new Error('文件已存在。为保护原程序，请使用新的文件名。');
    }
    throw error;
  }
  shell.showItemInFolder(filePath);
}

/** 共享盘可能允许写文件却不允许创建目录。用同目录普通文件保证替换不跨卷。 */
export async function stagePortableUpdate(
  archive: string, executable: string, sha256: string, signal: AbortSignal,
): Promise<string | undefined> {
  const prefix = join(dirname(executable), `CodeReader-${randomUUID()}`);
  const incoming = `${prefix}.part`;
  const staged = `${prefix}.tmp`;
  try {
    await copyVerified(archive, incoming, sha256, signal);
    try {
      // 在退出应用前确认共享目录允许重命名，不能操作时保留原程序。
      await rename(incoming, staged);
      return staged;
    } catch (error) {
      await unlink(incoming).catch(console.warn);
      throw error;
    }
  } catch (error) {
    signal.throwIfAborted();
    console.warn('[Updater] 无法在便携程序旁暂存更新:', error);
    await offerPortableCopy(archive, sha256, signal);
    return undefined;
  }
}
