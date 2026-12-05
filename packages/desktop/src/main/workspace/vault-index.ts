import { randomUUID } from 'node:crypto';
import { watch, type FSWatcher } from 'node:fs';
import { isAbsolute, join, relative as relativePath, sep, posix } from 'node:path';
import { attachmentMimeType } from '@code-reader/reading-formats/attachments';
import { DOCUMENT_EXTENSIONS, keepStructuredFileType } from '@code-reader/reading-formats/document-extensions';
import { FILE_SOURCE_CONFLICT, type DocumentWrite, type FolderWrite, type StorageWrite } from '../../shared/document-write';
import { hashContent } from '../../render/lib/core/delta/content-hasher';
import type { SQLiteService } from '../database/sqlite';
import { VaultFiles, type VaultAttachment } from './vault-files';

const editableExtensions = new Set(Object.values(DOCUMENT_EXTENSIONS).flat());

interface NoteRow {
  title: string;
  content: string | null;
  file_path: string | null;
  folder_id: string | null;
  type: string;
  is_deleted: number;
}

interface Binding {
  item_id: string;
  relative_path: string;
  revision: string;
  identity: string;
}

interface IndexedFolder {
  id: string;
  name: string;
  parent_id: string | null;
  is_deleted: number;
}

const BINDING_COLUMNS = 'item_id, relative_path, revision, identity';

/** 把磁盘正文投影到 SQLite，供全文索引、链接、版本和 AI 读取。 */
export class VaultIndex {
  private watcher: FSWatcher | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private fallback: ReturnType<typeof setInterval> | null = null;
  private scanned = new Map<string, string>();
  private notifyFoldersChanged: (() => void) | null = null;

  constructor(readonly files: VaultFiles, private readonly db: SQLiteService) {}

  write<T>(context: StorageWrite, run: () => T): T {
    return 'folderId' in context ? this.runFolderWrite(context, run) : this.runWrite(context, run);
  }

  containsPath(path: string): boolean {
    if (!isAbsolute(path)) return false;
    const relative = relativePath(this.files.root, path);
    return Boolean(relative) && relative !== '..' && !relative.startsWith(`..${sep}`) && !isAbsolute(relative);
  }

  /** 只提供当前文件夹知识库中仍然存在的已登记附件。 */
  resolveAttachment(path: string): VaultAttachment | null {
    if (!this.containsPath(path)) return null;
    const relative = relativePath(this.files.root, path).split(sep).join('/');
    if (!this.db.get(
      `SELECT 1 FROM vault_documents v JOIN knowledge_items k ON k.id = v.item_id
       WHERE v.relative_path = ? AND k.file_path = ? AND k.is_deleted = 0`, [relative, path]
    )) return null;
    try {
      return this.files.attachment(relative);
    } catch {
      return null;
    }
  }

  indexAttachment(id: string, revision: string, content: string, replacePdfText: boolean): boolean {
    const filePath = this.db.get<{ file_path: string }>(
      `SELECT k.file_path FROM knowledge_items k JOIN vault_documents v ON v.item_id = k.id
       WHERE k.id = ? AND k.type = 'document' AND k.is_deleted = 0 AND v.revision = ?
         AND (k.content IS NULL OR (? = 1 AND k.mime_type = 'application/pdf'))`,
      [id, revision, Number(replacePdfText)]
    )?.file_path;
    if (!filePath || this.resolveAttachment(filePath)?.revision !== revision) return false;
    return this.db.run('UPDATE knowledge_items SET content = ? WHERE id = ?', [content, id]).changes === 1;
  }

  start(onChanged: (itemIds: string[]) => void): void {
    this.notifyFoldersChanged = () => onChanged([]);
    const refresh = () => {
      try {
        const changed = this.reconcile();
        if (changed.length) onChanged(changed);
      } catch (error) {
        console.error('[Vault] 刷新文件夹失败:', error);
      }
    };
    const useFallback = () => {
      this.watcher?.close();
      this.watcher = null;
      this.fallback ??= setInterval(refresh, 4000);
    };
    const scheduleRefresh = () => {
      if (this.timer) clearTimeout(this.timer);
      this.timer = setTimeout(refresh, 200);
    };
    try {
      this.watcher = watch(this.files.root, { recursive: true, persistent: false }, (_event, filename) => {
        if (filename?.split(/[/\\]/).some((part) => part.startsWith('.'))) return;
        scheduleRefresh();
      });
      this.watcher.on('error', useFallback);
      // 补扫初次索引和系统启用监视之间可能漏掉的变动。
      scheduleRefresh();
    } catch {
      useFallback();
    }
  }

  stop(): void {
    this.watcher?.close();
    if (this.timer) clearTimeout(this.timer);
    if (this.fallback) clearInterval(this.fallback);
    this.watcher = null;
    this.timer = null;
    this.fallback = null;
    this.notifyFoldersChanged = null;
  }

  reconcile(): string[] {
    const { files, directories } = this.files.inventory();
    const paths = new Set(files.map(({ path }) => path));
    const bindings = this.db.all<Binding>(`SELECT ${BINDING_COLUMNS} FROM vault_documents`);
    const byPath = new Map(bindings.map((binding) => [binding.relative_path, binding]));
    const displaced = new Map<string, Binding | null>();
    for (const binding of bindings) {
      if (paths.has(binding.relative_path)) continue;
      const key = binding.identity;
      displaced.set(key, displaced.has(key) ? null : binding);
    }
    const scanned = new Map<string, string>();
    let foldersAdded = false;
    const result = this.db.transaction(() => {
      const changed: string[] = [];
      const moved = new Set<string>();
      const findFolder = this.findFolders(directories, () => { foldersAdded = true; });
      for (const { path, stamp, mimeType } of files) {
        if (byPath.has(path) && this.scanned.get(path) === stamp) {
          scanned.set(path, stamp);
          continue;
        }
        let file;
        try {
          file = mimeType ? this.files.attachment(path) : this.files.read(path);
        } catch (error) {
          console.error('[Vault] 无法读取文件:', path, error);
          continue;
        }
        if (!file) continue;
        scanned.set(path, stamp);
        const key = file.identity;
        const binding = byPath.get(path) ?? displaced.get(key);
        if (binding && binding.relative_path !== path) {
          displaced.delete(key);
          moved.add(binding.item_id);
        }
        const previous = binding && this.note(binding.item_id);
        const attachment = 'mimeType' in file ? file : null;
        const previousRevision = binding?.revision === file.revision;
        const content = 'content' in file ? file.content : previousRevision ? previous?.content ?? null : null;
        if (binding?.relative_path === path && previousRevision && previous && !previous.is_deleted &&
            previous.content === content && previous.file_path === (attachment?.filePath ?? null)) {
          if (binding.identity !== file.identity) this.bind(binding.item_id, path, file);
          continue;
        }
        const id = binding?.item_id ?? randomUUID();
        const folderId = findFolder(posix.dirname(path), true) ?? null;
        const timestamp = previous ? new Date().toISOString() : file.modifiedAt;
        if (previous && (previous.file_path || attachment) && !previousRevision) this.clearAttachmentIndex(id);
        this.db.run(
          `INSERT INTO knowledge_items (id, title, content, folder_id, type, file_path, file_size, mime_type, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ready', ?, ?)
           ON CONFLICT(id) DO UPDATE SET title = excluded.title, content = excluded.content,
             folder_id = excluded.folder_id, type = excluded.type, file_path = excluded.file_path,
             file_size = excluded.file_size, mime_type = excluded.mime_type, updated_at = excluded.updated_at,
             is_deleted = 0, deleted_at = NULL`,
          [id, posix.basename(path), content, folderId, attachment?.type ?? 'note',
            attachment?.filePath ?? null, attachment?.size ?? null, attachment?.mimeType ?? null, file.modifiedAt, timestamp]
        );
        this.bind(id, path, file);
        changed.push(id);
      }
      for (const binding of bindings) {
        if (paths.has(binding.relative_path) || moved.has(binding.item_id)) continue;
        const result = this.db.run('UPDATE knowledge_items SET is_deleted = 1, deleted_at = ? WHERE id = ? AND is_deleted = 0',
          [new Date().toISOString(), binding.item_id]);
        if (result.changes) changed.push(binding.item_id);
      }
      return changed;
    });
    this.scanned = scanned;
    if (foldersAdded && !result.length) this.notifyFoldersChanged?.();
    return result;
  }

  /** 主进程确认文件写入成功后，SQLite 写事务才提交。 */
  runWrite<T>(write: DocumentWrite, run: () => T): T {
    const { itemId, baseHash, baseTitle, exactTitle } = write;
    return this.db.transaction(() => {
      const binding = this.db.get<Binding>(`SELECT ${BINDING_COLUMNS} FROM vault_documents WHERE item_id = ?`, [itemId]);
      const before = this.note(itemId);
      if (baseHash && (!before || before.is_deleted || baseHash !== hashContent(before.content ?? ''))) {
        throw new Error(FILE_SOURCE_CONFLICT);
      }
      const result = run();
      const after = this.note(itemId);
      if (!after || (!binding && (before || after.type !== 'note'))) return result;
      if (binding && before && baseTitle !== undefined && baseTitle !== before.title && after.title !== before.title) {
        throw new Error(FILE_SOURCE_CONFLICT);
      }

      if (after.is_deleted) {
        if (binding && !before?.is_deleted) this.files.trash(binding.relative_path, binding.revision);
        return result;
      }

      if (binding && before?.title === after.title && before?.content === after.content && before?.folder_id === after.folder_id) {
        return result;
      }
      const directory = binding && before?.folder_id === after.folder_id
        ? posix.dirname(binding.relative_path)
        : this.relativeFolderPath(after.folder_id);
      const name = after.title || '未命名.md';
      if (/[/\\]/.test(name) || name.startsWith('.')) throw new Error('无效的文档文件名');
      if (binding && after.type !== 'note') {
        const extension = posix.extname(binding.relative_path);
        if (attachmentMimeType(name) && !name.toLowerCase().endsWith(extension.toLowerCase())) {
          throw new Error('不能更改附件文件类型');
        }
        const title = name.toLowerCase().endsWith(extension.toLowerCase()) ? name : `${name}${extension}`;
        const relative = posix.join(directory, title);
        this.removeDeletedBinding(itemId, relative);
        const revision = this.files.move(binding.relative_path, relative, binding.revision);
        this.updateAttachmentPath(binding, relative, revision);
        this.db.run('UPDATE knowledge_items SET title = ? WHERE id = ?', [title, itemId]);
        return result;
      }
      const editableName = binding ? keepStructuredFileType(posix.basename(binding.relative_path), name) : name;
      const preferred = editableExtensions.has(posix.extname(editableName).toLowerCase()) ? editableName : `${editableName}.md`;
      const title = binding || exactTitle ? preferred : this.availableTitle(directory, preferred);
      const relative = posix.join(directory, title);
      this.removeDeletedBinding(itemId, relative);
      const content = after.content ?? '';
      const original = binding?.relative_path;
      const expected = binding?.revision ?? null;
      if (binding && original && original !== relative) this.files.move(original, relative, binding.revision);
      let written: Pick<Binding, 'revision' | 'identity'>;
      try {
        written = binding && before?.content === after.content
          ? binding
          : this.files.save(relative, content, expected);
      } catch (error) {
        if (binding && original && original !== relative) this.files.move(relative, original, binding.revision);
        throw error;
      }
      if (title !== after.title) this.db.run('UPDATE knowledge_items SET title = ? WHERE id = ?', [title, itemId]);
      this.bind(itemId, relative, written);
      return result;
    });
  }

  private runFolderWrite<T>({ folderId }: FolderWrite, run: () => T): T {
    return this.db.transaction(() => {
      const before = this.pathOfFolder(folderId);
      const result = run();
      const after = this.pathOfFolder(folderId);
      if (before === after) return result;
      if (!before && after) {
        this.files.createDirectory(after);
      } else if (before && after) {
        this.db.run(`UPDATE vault_documents SET relative_path = ? || substr(relative_path, length(?) + 1)
          WHERE substr(relative_path, 1, length(?)) = ?`, [after, before, `${before}/`, `${before}/`]);
        const bindings = this.db.all<Binding>(`SELECT ${BINDING_COLUMNS} FROM vault_documents
          WHERE substr(relative_path, 1, length(?)) = ?`, [`${after}/`, `${after}/`]);
        for (const binding of bindings) {
          if (attachmentMimeType(binding.relative_path)) this.updateAttachmentPath(binding, binding.relative_path, binding.revision);
        }
        this.files.moveDirectory(before, after);
      } else if (before) {
        this.unfileDocuments(before);
      }
      return result;
    });
  }

  private pathOfFolder(id: string): string | null {
    return this.db.get('SELECT 1 FROM folders WHERE id = ? AND is_deleted = 0', [id]) ? this.relativeFolderPath(id) : null;
  }

  /** 解除归档时移动知识库条目，保留原目录中未登记的文件。 */
  private unfileDocuments(directory: string): void {
    const bindings = this.db.all<Binding>(`SELECT ${BINDING_COLUMNS} FROM vault_documents
      WHERE substr(relative_path, 1, length(?)) = ?`, [`${directory}/`, `${directory}/`]);
    const moved: Array<{ binding: Binding; to: string; revision: string }> = [];
    try {
      for (const binding of bindings) {
        const note = this.note(binding.item_id);
        if (!note || note.is_deleted) continue;
        const destination = posix.join(this.relativeFolderPath(note.folder_id), posix.basename(binding.relative_path));
        if (destination === binding.relative_path) continue;
        this.removeDeletedBinding(binding.item_id, destination);
        const revision = this.files.move(binding.relative_path, destination, binding.revision);
        moved.push({ binding, to: destination, revision });
        if (note.file_path) this.updateAttachmentPath(binding, destination, revision);
        else this.bind(binding.item_id, destination, binding);
      }
    } catch (error) {
      for (const { binding, to, revision } of moved.reverse()) this.files.move(to, binding.relative_path, revision);
      throw error;
    }
  }

  private availableTitle(directory: string, preferred: string): string {
    const extension = posix.extname(preferred);
    const stem = preferred.slice(0, -extension.length);
    let title = preferred;
    for (let index = 2; this.files.hasPath(posix.join(directory, title)); index++) title = `${stem} (${index})${extension}`;
    return title;
  }

  private note(id: string): NoteRow | undefined {
    return this.db.get<NoteRow>('SELECT title, content, file_path, folder_id, type, is_deleted FROM knowledge_items WHERE id = ?', [id]);
  }

  private updateAttachmentPath(binding: Binding, path: string, revision: string): void {
    this.bind(binding.item_id, path, { revision, identity: binding.identity });
    this.db.run('UPDATE knowledge_items SET file_path = ? WHERE id = ?', [join(this.files.root, path), binding.item_id]);
  }

  private removeDeletedBinding(id: string, path: string): void {
    this.db.run(`DELETE FROM vault_documents WHERE relative_path = ? AND item_id <> ?
      AND item_id IN (SELECT id FROM knowledge_items WHERE is_deleted = 1)`, [path, id]);
  }

  private clearAttachmentIndex(id: string): void {
    this.db.run('DELETE FROM item_embedding_chunks WHERE item_id = ?', [id]);
    this.db.run('UPDATE knowledge_items SET is_indexed = 0 WHERE id = ?', [id]);
  }

  private bind(id: string, path: string, file: Pick<Binding, 'revision' | 'identity'>): void {
    this.db.run(`INSERT INTO vault_documents (item_id, relative_path, revision, identity) VALUES (?, ?, ?, ?)
      ON CONFLICT(item_id) DO UPDATE SET relative_path = excluded.relative_path,
        revision = excluded.revision, identity = excluded.identity`, [id, path, file.revision, file.identity]);
  }

  private findFolders(directories: string[], onAdded: () => void) {
    const entries = new Map<string | null, Map<string, IndexedFolder>>();
    for (const row of this.db.all<IndexedFolder>('SELECT id, name, parent_id, is_deleted FROM folders')) {
      const siblings = entries.get(row.parent_id) ?? new Map<string, IndexedFolder>();
      const existing = siblings.get(row.name);
      if (!existing || (existing.is_deleted && !row.is_deleted)) siblings.set(row.name, row);
      entries.set(row.parent_id, siblings);
    }

    const paths = new Map<string, string | null>([['.', null]]);
    const find = (directory: string, forFile: boolean): string | null | undefined => {
      const known = paths.get(directory);
      if (known !== undefined) return known;
      const parent = posix.dirname(directory);
      const parentId = forFile ? find(parent, true) : paths.get(parent);
      if (parentId === undefined) return undefined;
      const name = posix.basename(directory);
      const existing = entries.get(parentId)?.get(name);
      // 解除归档会保留原目录。只有新索引的文件才沿用旧行为，重新登记其中的目录。
      if (existing?.is_deleted && !forFile) return undefined;
      const id = existing && !existing.is_deleted ? existing.id : randomUUID();
      if (id !== existing?.id) {
        this.db.run('INSERT INTO folders (id, name, parent_id) VALUES (?, ?, ?)', [id, name, parentId]);
        onAdded();
      }
      paths.set(directory, id);
      return id;
    };
    for (const directory of directories) find(directory, false);
    return find;
  }

  private relativeFolderPath(id: string | null): string {
    const names: string[] = [];
    const seen = new Set<string>();
    while (id) {
      if (seen.has(id)) throw new Error('知识库文件夹存在循环');
      seen.add(id);
      const folder: { name: string; parent_id: string | null } | undefined = this.db.get(
        'SELECT name, parent_id FROM folders WHERE id = ? AND is_deleted = 0', [id]
      );
      if (!folder || /[/\\]/.test(folder.name) || folder.name.startsWith('.')) throw new Error('无效的文件夹名称');
      names.unshift(folder.name);
      id = folder.parent_id;
    }
    return names.join('/');
  }
}
