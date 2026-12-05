import type { KnowledgeItem } from '../../types/knowledge';
import { canvasFilePath } from '@code-reader/vault-views/canvas-document';

export interface CanvasFileEntry {
  path: string;
  item: KnowledgeItem;
}

export interface CanvasFiles {
  entries: readonly CanvasFileEntry[];
  byId: ReadonlyMap<string, CanvasFileEntry>;
  resolve: (path: string) => CanvasFileEntry | undefined;
  isAmbiguous: (path: string) => boolean;
}

/** 文件名精确匹配优先，只有大小写折叠后目标唯一时才回退。 */
export function canvasPathLookup<T>(exact: ReadonlyMap<string, T | null>): (path: string) => T | null | undefined {
  const folded = new Map<string, T | null>();
  for (const [path, entry] of exact) {
    const key = path.toLowerCase();
    folded.set(key, folded.has(key) ? null : entry);
  }
  return (path) => {
    const normalized = canvasFilePath(path);
    if (!normalized) return undefined;
    return exact.has(normalized) ? exact.get(normalized) : folded.get(normalized.toLowerCase());
  };
}

export function createCanvasFiles(
  items: readonly KnowledgeItem[],
  folderPath: (id: string | undefined) => readonly string[]
): CanvasFiles {
  const exact = new Map<string, CanvasFileEntry | null>();
  const byId = new Map<string, CanvasFileEntry>();
  const folders = new Map<string | undefined, readonly string[]>();
  for (const item of items) {
    if (item.isDeleted) continue;
    const parents = folders.get(item.folderId) ?? folderPath(item.folderId);
    folders.set(item.folderId, parents);
    const path = canvasFilePath(item.relativeFilePath ?? [...parents, item.title].join('/'));
    if (!path) continue;
    const entry = { path, item };
    byId.set(item.id, entry);
    const previous = exact.get(path);
    if (!exact.has(path) || (item.relativeFilePath && !previous?.item.relativeFilePath)) exact.set(path, entry);
    else if (!previous?.item.relativeFilePath) exact.set(path, null);
  }
  const lookup = canvasPathLookup(exact);
  return {
    entries: [...exact.values()].filter((entry): entry is CanvasFileEntry => !!entry),
    byId,
    resolve: (path) => lookup(path) ?? undefined,
    isAmbiguous: (path) => lookup(path) === null,
  };
}

/** 已登记文件改名或移动时按条目 ID 找到新路径。 */
export function movedCanvasFiles(before: CanvasFiles, after: CanvasFiles): ReadonlyMap<string, string> {
  const moved = new Map<string, string>();
  for (const [id, entry] of before.byId) {
    const next = after.byId.get(id);
    if (next && next.path !== entry.path) moved.set(id, next.path);
  }
  return moved;
}
