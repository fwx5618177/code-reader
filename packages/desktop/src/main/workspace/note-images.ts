import { mkdir, open, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { NOTE_IMAGE_DIRECTORY, NOTE_IMAGE_ID, noteImageFormat, type NoteImageInput } from '../../shared/note-images';
import { getSQLiteService } from '../database/sqlite';
import { getWorkspaceManager } from './workspace-manager';

function checkedImage(input: unknown) {
  if (!input || typeof input !== 'object') throw new Error('图片附件数据无效。');
  const { id, name, mime, bytes } = input as Partial<NoteImageInput>;
  if (typeof id !== 'string' || !NOTE_IMAGE_ID.test(id) || typeof name !== 'string' ||
      typeof mime !== 'string' || !ArrayBuffer.isView(bytes) || bytes.BYTES_PER_ELEMENT !== 1 || !bytes.byteLength) {
    throw new Error('图片附件数据无效。');
  }
  const format = noteImageFormat(name, mime);
  if (!format) throw new Error(`不支持此图片格式：${name}`);
  const label = Array.from(name.replace(/\.[^.]+$/, '').replace(/[^\p{L}\p{N} _.-]/gu, '_').trim()).slice(0, 40).join('');
  return {
    id,
    name: `cr-${id}-${label || '图片'}.${format.extension}`,
    mime: format.mime,
    bytes: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
  };
}

async function writeManagedImage(path: string, bytes: Buffer): Promise<boolean> {
  const handle = await open(path, 'wx', 0o600).catch(async error => {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    if (!bytes.equals(await readFile(path))) throw new Error('同名图片已变化，请重新添加。');
    return null;
  });
  if (!handle) return false;
  try {
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (error) {
    await rm(path, { force: true }).catch(console.warn);
    throw error;
  }
  return true;
}

/** 写入可重试的一组图文附件；引用只返回库内路径或受管附件名。 */
export async function saveNoteImages(workspaceId: unknown, input: unknown): Promise<string[]> {
  const manager = getWorkspaceManager();
  const workspace = manager.getCurrent();
  const vault = manager.getActiveVault();
  const checkWorkspace = () => {
    if (workspaceId !== manager.getCurrent().id || vault !== manager.getActiveVault()) {
      throw new Error('知识库已切换，请回到原知识库重试。');
    }
  };
  checkWorkspace();
  if (!Array.isArray(input)) throw new Error('图片列表无效。');
  const images = input.map(checkedImage);
  if (!images.length) return [];
  const cleanup: Array<() => void | Promise<void>> = [];
  try {
    if (vault) {
      const paths: string[] = [];
      for (const image of images) {
        const path = `${NOTE_IMAGE_DIRECTORY}/${image.name}`;
        const existing = vault.files.attachment(path);
        if (existing) {
          let offset = 0;
          for await (const chunk of vault.files.readBytes(path, existing.revision)) {
            if (!image.bytes.subarray(offset, offset + chunk.length).equals(chunk)) throw new Error('同名图片已变化，请重新添加。');
            offset += chunk.length;
          }
          if (offset !== image.bytes.length) throw new Error('同名图片已变化，请重新添加。');
        } else {
          async function* contents() { yield image.bytes; }
          await vault.files.writeBytes(path, contents(), null);
          const revision = vault.files.byteStamp(path);
          if (revision) cleanup.push(() => {
            if (vault.files.byteStamp(path) === revision) vault.files.trashBytes(path, revision);
          });
        }
        paths.push(path);
      }
      checkWorkspace();
      vault.reconcile();
      return paths;
    }

    await mkdir(workspace.attachmentsPath, { recursive: true, mode: 0o700 });
    for (const image of images) {
      const path = join(workspace.attachmentsPath, image.name);
      if (await writeManagedImage(path, image.bytes)) cleanup.push(() => rm(path, { force: true }));
    }
    checkWorkspace();
    const db = getSQLiteService();
    db.transaction(() => {
      const now = new Date().toISOString();
      for (const image of images) {
        const path = join(workspace.attachmentsPath, image.name);
        db.run(
          `INSERT INTO knowledge_items (id, title, type, status, file_path, file_size, mime_type, metadata, created_at, updated_at)
           VALUES (?, ?, 'image', 'ready', ?, ?, ?, '{"inlineImage":true}', ?, ?)
           ON CONFLICT(id) DO NOTHING`,
          [image.id, image.name, path, image.bytes.length, image.mime, now, now],
        );
        const item = db.get<{ file_path: string }>(
          "SELECT file_path FROM knowledge_items WHERE id = ? AND is_deleted = 0 AND type = 'image'", [image.id],
        );
        if (item?.file_path !== path) throw new Error('图片附件已移动或删除，请重新添加。');
      }
    });
    return images.map(image => image.name);
  } catch (error) {
    await Promise.allSettled(cleanup.map(async remove => remove()));
    throw error;
  }
}
