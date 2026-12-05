import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { TextDecoder } from 'node:util';
import { getSQLiteService } from '../database/sqlite';
import { isInside } from '../transfer/files';
import { getWorkspaceManager } from '../workspace/workspace-manager';

const MAX_TEXT_BYTES = 8 * 1024 * 1024;

/** 只读取当前知识库已有条目的托管附件，调用方不能传入任意路径。 */
export async function readPluginReaderText(itemId: unknown): Promise<string> {
  if (typeof itemId !== 'string' || !itemId || itemId.length > 256) throw new Error('附件条目无效。');
  const manager = getWorkspaceManager();
  const workspace = manager.getCurrent();
  const row = getSQLiteService().get<{ file_path: string }>(
    "SELECT file_path FROM knowledge_items WHERE id = ? AND is_deleted = 0 AND type IN ('file','document') AND file_path IS NOT NULL",
    [itemId],
  );
  if (!row) throw new Error('附件已删除或不在当前知识库。');

  const [root, target] = await Promise.all([
    realpath(workspace.attachmentsPath),
    realpath(row.file_path),
  ]).catch(() => { throw new Error('无法读取附件，文件可能已移走或删除。'); });
  if (!isInside(root, target)) throw new Error('此附件未保存在当前知识库的附件目录中。');
  const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile()) throw new Error('附件没有指向普通文件。');
    if (info.size > MAX_TEXT_BYTES) throw new Error('此文本附件超过自定义阅读器可处理的 8 MiB。');
    const bytes = Buffer.alloc(info.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== info.size) throw new Error('读取期间附件大小发生变化，请重新打开。');
    const latest = await file.stat();
    if (latest.mtimeMs !== info.mtimeMs || latest.ctimeMs !== info.ctimeMs) throw new Error('读取期间附件发生变化，请重新打开。');
    if (manager.getCurrent().id !== workspace.id) throw new Error('当前知识库已切换。');
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, offset));
      if (text.includes('\u0000')) throw new Error('附件含二进制内容。');
      return text;
    } catch { throw new Error('自定义阅读器需要 UTF-8 文本附件。'); }
  } finally {
    await file.close();
  }
}
