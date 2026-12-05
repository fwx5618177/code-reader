import { bookmarkTarget, updateBookmarks, type Bookmark, type BookmarkGraphOptions, type BookmarkSearchDisplay, type BookmarkTarget } from './bookmarks.js';

export type BookmarkDraft = Pick<Bookmark, 'group' | 'label' | 'target'>;
export interface ObsidianBookmarkImport { entries: BookmarkDraft[]; issues: string[] }

const maxEntries = 1000;
const maxIssues = 100;
const searchOperators = new Set(['file', 'path', 'content', 'tag', 'line', 'block', 'section', 'task', 'task-todo', 'task-done']);
const searchDisplayOptions = new Set(['sort', 'sortOrder', 'collapseAll', 'extraContext', 'showMoreContext', 'explainSearch', 'showSearchTerm', 'showQuery']);
const searchCaseOptions = new Set(['matchCase', 'caseSensitive', 'matchingCase']);
const searchOrders = new Map<unknown, BookmarkSearchDisplay['order']>([
  ['alphabetical', 'name-asc'], ['alphabeticalReverse', 'name-desc'], ['byModifiedTime', 'modified-desc'],
  ['byModifiedTimeReverse', 'modified-asc'], ['byCreatedTime', 'created-desc'], ['byCreatedTimeReverse', 'created-asc'],
]);
const unsafePathPart = /^\.|[\\\u0000-\u001f\u007f]/u;

function fields(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function sourcePath(value: unknown, kind: 'file' | 'folder'): string {
  if (typeof value !== 'string') throw new Error('缺少文件或目录路径。');
  const path = kind === 'folder' ? value.replace(/\/+$/u, '') : value;
  if (kind === 'folder' && !path && (value === '' || value === '/')) return path;
  if (!path || path.length > 2048 || path.split('/').some((part) => !part || unsafePathPart.test(part))) {
    throw new Error('文件或目录位于可导入的知识库路径之外。');
  }
  return path;
}

/** 优先匹配原样路径。同名 Unicode 规范形式不唯一时，避免把书签指向其他文件。 */
export function createObsidianBookmarkPathResolver(paths: Iterable<string>): (path: string) => string | undefined {
  const exact = new Set(paths);
  const normalized = new Map<string, string | null>();
  for (const path of exact) {
    const key = path.normalize('NFC');
    normalized.set(key, normalized.has(key) ? null : path);
  }
  return (path) => exact.has(path) ? path : normalized.get(path.normalize('NFC')) ?? undefined;
}

/** 扫描文字、引号、属性与正则，只接受可对应到本应用的搜索操作符。 */
function checkSearch(query: string) {
  const stack: string[] = [];
  const parts = /"(?:[^"\\]|\\.)*"|\/(?:\\.|\[(?:\\.|[^\]\\])*\]|[^/\\\[])+\/[a-z]*|[^\s()\[\]":/]+:|[()[\]":]|\S/gyu;
  let position = 0;
  while (position < query.length) {
    if (/\s/u.test(query[position]!)) { position++; continue; }
    parts.lastIndex = position;
    const token = parts.exec(query)?.[0];
    if (!token) throw new Error('搜索条件包含不受支持的表达式。');
    const previous = query[position - 1];
    position = parts.lastIndex;
    if (token === '[' || token === '(') stack.push(token);
    else if (token === ']' || token === ')') {
      if (stack.pop() !== (token === ']' ? '[' : '(')) throw new Error('搜索条件的括号未配对。');
    } else if (token === '"') throw new Error('搜索条件的引号未配对。');
    else if (token.startsWith('/') && token.length > 1 && (/\\(?:[1-9]|k<)|\(\?(?:[=!]|<[=!])/u.test(token) ||
      !/\/[imsug]*$/u.test(token))) throw new Error('搜索正则包含不受支持的写法。');
    else if (token.endsWith(':') && token !== ':' && !stack.includes('[') &&
      (!previous || /[\s(]/u.test(previous)) && !searchOperators.has(token.slice(0, -1).replace(/^-+/, '').toLowerCase())) {
      throw new Error(`不支持搜索操作符「${token}」。`);
    }
    if (stack.length > 20) throw new Error('搜索条件的嵌套过深。');
  }
  if (stack.length) throw new Error('搜索条件的括号未配对。');
}

export function parseObsidianBookmarks(text: string, validateQuery?: (query: string) => void): ObsidianBookmarkImport {
  let root: Record<string, unknown> | undefined;
  try { root = fields(JSON.parse(text.replace(/^\uFEFF/u, ''))); }
  catch { throw new Error('Obsidian 书签文件不是有效的 JSON。'); }
  if (!Array.isArray(root?.items)) throw new Error('Obsidian 书签文件缺少书签清单。');
  const entries: BookmarkDraft[] = [];
  const issues: string[] = [];
  let skipped = 0;
  let visited = 0;
  let reachedLimit = false;
  function issue(message: string) {
    if (issues.length < maxIssues) issues.push(message);
    else skipped++;
  }
  function visit(items: unknown[], group: string, depth: number) {
    for (const raw of items) {
      if (++visited > 10_000 || entries.length >= maxEntries) { reachedLimit = true; return; }
      const item = fields(raw);
      const label = typeof item?.title === 'string' ? item.title.trim().slice(0, 200) : '';
      try {
        if (!item) throw new Error('无效的书签条目。');
        let target: BookmarkTarget;
        switch (item.type) {
          case 'group':
            if (!Array.isArray(item.items) || depth >= 32) throw new Error('无效或嵌套过深的书签组。');
            visit(item.items, [group, label || '未命名分组'].filter(Boolean).join(' › ').slice(0, 80), depth + 1);
            continue;
          case 'file': {
            const path = sourcePath(item.path, 'file');
            const anchor = item.subpath;
            if (anchor !== undefined && anchor !== '' && (typeof anchor !== 'string' || !anchor.startsWith('#') || anchor.length > 301)) {
              throw new Error('无法识别文件书签的标题或块引用。');
            }
            target = bookmarkTarget('file', path, typeof anchor === 'string' ? anchor.slice(1) : '');
            break;
          }
          case 'folder':
            target = bookmarkTarget('folder', sourcePath(item.path, 'folder'));
            break;
          case 'search': {
            const options = fields(item.options ?? item.state);
            const query = item.query ?? options?.query;
            if (typeof query !== 'string' || query.length > 2048) throw new Error('搜索书签缺少有效的条件。');
            if (item.matchCase || item.caseSensitive || item.matchingCase || (item.options != null && !options) ||
              Object.entries(options ?? {}).some(([key, value]) => !searchDisplayOptions.has(key) &&
                !(searchCaseOptions.has(key) && value === false) && key !== 'query')) {
              throw new Error('不支持带额外筛选选项的搜索书签。');
            }
            checkSearch(query);
            validateQuery?.(query);
            const collapsed = options?.collapseAll ?? item.collapseAll;
            const expanded = options?.extraContext ?? options?.showMoreContext ?? item.extraContext ?? item.showMoreContext;
            const oldOrder = options?.sortOrder ?? options?.sort ?? item.sortOrder ?? item.sort;
            const order = searchOrders.get(oldOrder);
            const display: BookmarkSearchDisplay = {};
            if (typeof collapsed === 'boolean') display.collapsed = collapsed;
            if (typeof expanded === 'boolean') display.expandedContext = expanded;
            if (order) display.order = order;
            target = { kind: 'search', value: query.trim(), ...(Object.keys(display).length ? { display } : {}) };
            if (!target.value) throw new Error('搜索书签缺少有效的条件。');
            if ((oldOrder != null && !order) || Object.entries(options ?? {}).some(([key, value]) =>
              ['explainSearch', 'showQuery', 'showSearchTerm'].includes(key) && value === true)) {
              issue(`搜索书签「${label || query}」包含当前应用没有对应选项的排序或显示设置。`);
            }
            break;
          }
          case 'graph': {
            const state = fields(item.state);
            const options = fields(item.options ?? state?.options) ?? state;
            if (item.path || item.local || options?.local || options?.path) throw new Error('无法确认此局部图谱的源文件。');
            const query = options?.search ?? options?.query ?? item.query ?? '';
            if (typeof query !== 'string' || query.length > 2048) throw new Error('图谱书签的筛选条件无效。');
            if (query.trim()) { checkSearch(query); validateQuery?.(query); }
            const migrated: BookmarkGraphOptions = {};
            if (typeof options?.showOrphans === 'boolean') migrated.orphans = options.showOrphans;
            if (typeof options?.showAttachments === 'boolean') migrated.attachments = options.showAttachments;
            const existingOnly = options?.hideUnresolved ?? options?.showExistingOnly;
            if (typeof existingOnly === 'boolean') migrated.unresolved = !existingOnly;
            if (options && Object.keys(options).some((key) => !['search', 'query', 'local', 'path', 'showOrphans', 'showAttachments',
              'showExistingOnly', 'hideUnresolved'].includes(key))) {
              issue(`图谱书签「${label || '全局图谱'}」包含当前应用没有对应选项的图谱样式或筛选。`);
            }
            target = { kind: 'graph', value: query.trim(), ...(Object.keys(migrated).length ? { options: migrated } : {}) };
            break;
          }
          case 'url':
            if (typeof item.url !== 'string') throw new Error('网址书签缺少链接。');
            target = bookmarkTarget('web', item.url);
            break;
          default: throw new Error('该书签类型暂不支持。');
        }
        entries.push({ group, label, target });
      } catch (error) {
        const name = label || (typeof item?.path === 'string' ? item.path.slice(0, 200) : '');
        issue(`跳过 Obsidian 书签${name ? `「${name}」` : ''}。${error instanceof Error ? error.message : '无效的配置。'}`);
      }
    }
  }
  visit(root.items, '', 0);
  if (reachedLimit) issue('书签清单已达到迁移上限。');
  if (skipped) issues.push(`另外有 ${skipped} 条迁移提示。`);
  return { entries, issues };
}

interface BookmarkMapping {
  file(path: string): string | undefined;
  folder(path: string): string | undefined;
  search?(query: string): string | undefined;
}

export function mapObsidianBookmarkTargets(plan: ObsidianBookmarkImport, paths: BookmarkMapping): ObsidianBookmarkImport {
  const issues = [...plan.issues];
  const entries = plan.entries.flatMap((entry) => {
    const { target } = entry;
    if (target.kind === 'web') return [entry];
    if (target.kind === 'search' || target.kind === 'graph') {
      const value = paths.search ? paths.search(target.value) : target.value;
      if (value !== undefined && value.length <= 2048 && (value || target.kind === 'graph')) return [{ ...entry, target: { ...target, value } }];
      issues.push(`无法迁移书签「${entry.label || target.value}」的查询条件。`);
      return [];
    }
    const path = target.kind === 'file' ? paths.file(target.value) : target.kind === 'folder' ? paths.folder(target.value)
      : undefined;
    if (path !== undefined) {
      try {
        return [{ ...entry, target: bookmarkTarget(target.kind, path, target.kind === 'file' ? target.anchor : '') }];
      } catch { /* 复制后的路径也需要符合书签约束。 */ }
    }
    issues.push(`跳过 Obsidian 书签「${entry.label || target.value}」，找不到文件或目录「${target.value || '知识库根目录'}」。`);
    return [];
  });
  return { entries, issues };
}

/** 依据分组和目标合并，重复导入时保留用户已经编辑的显示名称。 */
export function mergeObsidianBookmarks(scope: string, entries: readonly BookmarkDraft[]): { added: number; duplicates: number } {
  const key = ({ group, target }: BookmarkDraft) => JSON.stringify([
    group, target.kind, target.value, target.kind === 'file' ? target.anchor ?? '' : '',
    target.kind === 'graph' ? [target.options?.orphans, target.options?.unresolved, target.options?.attachments] : undefined,
    target.kind === 'search' ? [Boolean(target.display?.collapsed), Boolean(target.display?.expandedContext), target.display?.order] : undefined,
  ]);
  let added = 0;
  let duplicates = 0;
  updateBookmarks(scope, (current) => {
    const seen = new Set(current.map(key));
    const next = [...current];
    for (const entry of entries) {
      const signature = key(entry);
      if (seen.has(signature)) { duplicates++; continue; }
      seen.add(signature);
      const id = Array.from(crypto.getRandomValues(new Uint32Array(4)), (part) => part.toString(36)).join('-');
      next.push({ id, ...entry });
      added++;
    }
    return next;
  });
  return { added, duplicates };
}
