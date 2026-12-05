export type BookmarkKind = 'file' | 'folder' | 'search' | 'graph' | 'web';

export interface BookmarkGraphOptions { orphans?: boolean; unresolved?: boolean; attachments?: boolean }
export const bookmarkSearchOrders = {
  'name-asc': '文件名升序', 'name-desc': '文件名降序', 'modified-desc': '最近修改优先', 'modified-asc': '最早修改优先',
  'created-desc': '最近创建优先', 'created-asc': '最早创建优先',
} as const;
export interface BookmarkSearchDisplay { collapsed?: boolean; expandedContext?: boolean; order?: keyof typeof bookmarkSearchOrders }

export type BookmarkTarget =
  | { kind: 'file'; value: string; identity?: string; anchor?: string }
  | { kind: 'folder'; value: string; identity?: string }
  | { kind: 'search'; value: string; display?: BookmarkSearchDisplay }
  | { kind: 'web'; value: string }
  | { kind: 'graph'; value: string; options?: BookmarkGraphOptions };

export interface Bookmark { id: string; label: string; group: string; target: BookmarkTarget }
export const bookmarkKindNames: Record<BookmarkKind, string> = {
  file: '文件', folder: '目录', search: '搜索', graph: '全局图谱', web: '网址',
};

const maxBookmarks = 1000;

export function bookmarkTarget(kind: BookmarkKind, value: string, anchor = '', identity?: string): BookmarkTarget {
  if (value.length > 2048) throw new Error('书签目标过长');
  if (kind === 'graph') return { kind, value: value.trim() };
  if (kind === 'file' || kind === 'folder') {
    if (kind === 'folder' && value === '') return { kind, value };
    if (!value || value.split('/').some((part) => !part || part === '.' || part === '..' || /[\\\u0000-\u001f]/u.test(part))) {
      throw new Error('请输入知识库内的相对路径');
    }
    return kind === 'file' ? { kind, value, identity, anchor: anchor.trim().slice(0, 300) || undefined } : { kind, value, identity };
  }
  if (kind === 'search') {
    if (!value.trim()) throw new Error('请输入要保存的搜索');
    return { kind, value: value.trim() };
  }
  let url: URL;
  try { url = new URL(value); } catch { throw new Error('请输入有效网址'); }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw new Error('只支持无凭据的 HTTP 或 HTTPS 网址');
  return { kind, value: url.href };
}

export function bookmarkLabel(target: BookmarkTarget): string {
  if (target.kind === 'graph') return target.value ? `${bookmarkKindNames.graph} · ${target.value}` : bookmarkKindNames.graph;
  const name = target.kind === 'file' || target.kind === 'folder' ? target.value.split('/').at(-1)! : target.value;
  return target.kind === 'file' && target.anchor ? `${name} # ${target.anchor}` : name || '知识库根目录';
}

export const bookmarkKey = (scope: string) => `code-reader.vault-bookmarks.${scope}`;
export const bookmarksChanged = 'code-reader:bookmarks-changed';

type PathBookmarkTarget = Extract<BookmarkTarget, { kind: 'file' | 'folder' }>;

function saveBookmarks(scope: string, items: Bookmark[]): void {
  localStorage.setItem(bookmarkKey(scope), JSON.stringify(items));
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(bookmarksChanged, { detail: scope }));
}

export function parseBookmarkRecords(raw: unknown): Bookmark[] {
  if (!Array.isArray(raw)) return [];
  const ids = new Set<string>();
  return raw.slice(0, maxBookmarks).flatMap((entry: Partial<Bookmark> | null) => {
      if (!entry || typeof entry.id !== 'string' || !entry.id || entry.id.length > 128 || ids.has(entry.id) ||
          typeof entry.label !== 'string' || typeof entry.group !== 'string' || !entry.target) return [];
      const { id, label, group, target } = entry;
      if (!Object.hasOwn(bookmarkKindNames, target.kind) || typeof target.value !== 'string') return [];
      try {
        const anchor = target.kind === 'file' && typeof target.anchor === 'string' ? target.anchor : '';
        const identity = (target.kind === 'file' || target.kind === 'folder') &&
          typeof target.identity === 'string' && target.identity.length <= 128 ? target.identity : undefined;
        let parsed = bookmarkTarget(target.kind, target.value, anchor, identity);
        if (parsed.kind === 'graph' && target.kind === 'graph' && target.options && typeof target.options === 'object') {
          const options: BookmarkGraphOptions = {};
          for (const key of ['orphans', 'unresolved', 'attachments'] as const) {
            if (typeof target.options[key] === 'boolean') options[key] = target.options[key];
          }
          if (Object.keys(options).length) parsed = { ...parsed, options };
        }
        if (parsed.kind === 'search' && target.kind === 'search' && target.display) {
          const { collapsed, expandedContext, order } = target.display;
          const display: BookmarkSearchDisplay = {};
          if (typeof collapsed === 'boolean') display.collapsed = collapsed;
          if (typeof expandedContext === 'boolean') display.expandedContext = expandedContext;
          if (typeof order === 'string' && Object.hasOwn(bookmarkSearchOrders, order)) display.order = order;
          if (Object.keys(display).length) parsed = { ...parsed, display };
        }
        ids.add(id);
        return [{ id, label: label.slice(0, 200), group: group.slice(0, 80), target: parsed }];
      } catch { return []; }
  });
}

export function readBookmarks(scope: string): Bookmark[] {
  try {
    return parseBookmarkRecords(JSON.parse(localStorage.getItem(bookmarkKey(scope)) ?? '[]'));
  } catch { return []; }
}

export function updateBookmarks(scope: string, change: (items: Bookmark[]) => Bookmark[]): Bookmark[] {
  const next = change(readBookmarks(scope));
  if (next.length > maxBookmarks) throw new Error('此知识库的书签已达到上限');
  saveBookmarks(scope, next);
  return next;
}

export function relocateBookmarks(scope: string, map: (path: string) => string): void {
  const current = readBookmarks(scope);
  const next = current.map((item) => {
    if (item.target.kind !== 'file' && item.target.kind !== 'folder') return item;
    const value = map(item.target.value);
    return value === item.target.value ? item : { ...item, target: { ...item.target, value } };
  });
  if (next.some((item, index) => item !== current[index])) saveBookmarks(scope, next);
}

export function refreshBookmarkTargets(scope: string, resolve: (target: PathBookmarkTarget) =>
  { value: string; identity: string } | undefined): void {
  const current = readBookmarks(scope);
  const next = current.map((item) => {
    const { target } = item;
    if (target.kind !== 'file' && target.kind !== 'folder') return item;
    const binding = resolve(target);
    if (!binding || (target.identity === binding.identity && target.value === binding.value)) return item;
    return { ...item, target: { ...target, ...binding } };
  });
  if (next.some((item, index) => item !== current[index])) saveBookmarks(scope, next);
}

export function moveBookmark(items: Bookmark[], id: string, direction: -1 | 1): Bookmark[] {
  const selected = items.findIndex((item) => item.id === id);
  const entry = items[selected];
  if (!entry) return items;
  for (let index = selected + direction; index >= 0 && index < items.length; index += direction) {
    if (items[index]!.group !== entry.group) continue;
    [items[selected], items[index]] = [items[index]!, entry];
    break;
  }
  return items;
}
