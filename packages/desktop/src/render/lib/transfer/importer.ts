// ================================
// 执行导入：把 ImportPlan 写入当前知识库
// - 所有条目放在新建的顶层文件夹「导入 · 来源名」下，按来源的目录结构建子文件夹
// - 与知识库中已有条目重名时标题追加序号，并同步改写导入笔记中对它的 [[链接]] 与 ![[嵌入]]
// - 附件复制（或由 base64 写入）到当前知识库的附件目录；标签按层级规范化写入
// - 单个条目失败不影响其余条目，失败原因计入结果；导入的条目不自动提交 AI 处理
// ================================

import type { ImportSource } from '../../types/electron';
import { DOCUMENT_EXTENSIONS, isBaseFile, isCanvasFile, isStructuredFile } from '@code-reader/reading-formats/document-extensions';
import { canvasFilePath, rewriteCanvasFilePaths } from '@code-reader/vault-views/canvas-document';
import { dailyNotePath, parseDailyNoteOptions, type DailyNoteLocale, type DailyNoteOptions } from '@code-reader/vault-views/daily-notes';
import { createObsidianDailyNoteDateLookup, parseObsidianDailyNoteSettings } from '@code-reader/vault-views/obsidian-daily-notes';
import { createObsidianBookmarkPathResolver, mapObsidianBookmarkTargets, parseObsidianBookmarks,
  type ObsidianBookmarkImport } from '@code-reader/vault-views/obsidian-bookmarks';
import { canvasPathLookup } from '../canvas/canvas-files';
import { normalizeVaultPath } from '@code-reader/reading-formats/vault-path';
import { rewriteBasePaths } from '@code-reader/vault-views/base-paths';
import { knowledgeRepository } from '../knowledge/repository';
import { folderService } from '../folders/service';
import { normalizeLinkTarget, textExtension } from '../links/link-index';
import { baseName, stripExtension, TitleRegistry } from './common';
import { rewriteLinks } from './link-rewrite';
import type { ImportEntry, ImportPlan } from './types';
import { parseEnexFiles } from './enex';
import { KNOWLEDGE_EXPORT_FILE, parseKnowledgeExport } from './json-format';
import { parseNotionExport } from './notion';
import { parseObsidianVault } from './obsidian';
import { locateFrontmatter } from '@code-reader/vault-views/markdown-frontmatter';

export const IMPORT_SOURCE_LABELS: Record<ImportSource['kind'], string> = {
  obsidian: 'Obsidian',
  notion: 'Notion',
  evernote: '印象笔记',
  json: '本应用 JSON',
};

export interface ImportProgress {
  done: number;
  total: number;
}

export interface ImportResult {
  folderName: string;
  created: number;
  /** 其中附件数 */
  attachments: number;
  /** 因与已有条目重名而改名的条目数 */
  renamed: number;
  failed: Array<{ key: string; error: string }>;
  warnings: string[];
  dailyNotes?: { options: DailyNoteOptions; savedPaths: Record<string, string> };
  obsidianBookmarks?: ObsidianBookmarkImport;
}

const parentPath = (path: string) => path.slice(0, path.lastIndexOf('/')).normalize('NFC');
const isMarkdownPath = (path: string) => DOCUMENT_EXTENSIONS.markdown.some((ext) => path.toLowerCase().endsWith(ext));

/** 按来源类型解析 */
export function parseImportSource(source: ImportSource): ImportPlan {
  switch (source.kind) {
    case 'obsidian': return applyObsidianImportConfiguration(parseObsidianVault(source.files), source);
    case 'notion':
      return parseNotionExport(source.files);
    case 'evernote':
      return parseEnexFiles(source.files);
    case 'json': {
      const file = source.files.find((entry) => entry.path.endsWith('.json'));
      if (!file?.text) throw new Error(`没有找到 ${KNOWLEDGE_EXPORT_FILE}`);
      return parseKnowledgeExport(file.text);
    }
  }
}

export function applyObsidianImportConfiguration(base: ImportPlan, source: ImportSource, dateLocale?: DailyNoteLocale): ImportPlan {
  const plan = { ...base, warnings: [...base.warnings] };
  if (source.obsidianDailyNotesError) plan.warnings.push(source.obsidianDailyNotesError);
  if (source.obsidianDailyNotes !== undefined) {
    try {
      const paths = source.files.filter(({ path, text }) => text !== undefined && isMarkdownPath(path)).map(({ path }) => path);
      plan.dailyNotes = parseObsidianDailyNoteSettings(source.obsidianDailyNotes, paths, dateLocale);
    } catch (error) {
      plan.warnings.push(`无法采用 Obsidian 日记设置。${error instanceof Error ? error.message : '配置无效。'}`);
    }
  }
  if (source.obsidianBookmarksError) plan.warnings.push(source.obsidianBookmarksError);
  if (source.obsidianBookmarks !== undefined) {
    try { plan.obsidianBookmarks = parseObsidianBookmarks(source.obsidianBookmarks); }
    catch (error) { plan.warnings.push(`无法采用 Obsidian 书签。${error instanceof Error ? error.message : '配置无效。'}`); }
  }
  return plan;
}

/**
 * 与已有条目重名的标题改名，并改写导入笔记中对改名条目的引用
 */
export function resolveTitleConflicts(entries: ImportEntry[], existingTitles: Iterable<string>): {
  entries: ImportEntry[];
  renamed: number;
} {
  const registry = new TitleRegistry(existingTitles);
  const renames = new Map<string, { title: string; isNote: boolean }>();
  const titled = entries.map((entry) => {
    const title = registry.claim(entry.title);
    if (title === entry.title) return entry;
    renames.set(normalizeLinkTarget(entry.title), { title, isNote: !!textExtension(title) });
    return { ...entry, title };
  });
  if (renames.size === 0) return { entries: titled, renamed: 0 };
  const resolvers = { wiki: (target: string) => renames.get(normalizeLinkTarget(target)) ?? null, path: () => null };
  return {
    entries: titled.map((entry) => {
      if (entry.type !== 'note' || !entry.content || isStructuredFile(entry.title)) return entry;
      const bodyStart = locateFrontmatter(entry.content)?.bodyStart ?? 0;
      const content = entry.content.slice(0, bodyStart) + rewriteLinks(entry.content.slice(bodyStart), resolvers);
      return { ...entry, content };
    }),
    renamed: renames.size,
  };
}

interface ImportedFolder { id: string; path: string }

/** 文件夹按来源路径复用，同时记录知识库中的实际目录名。 */
class FolderBuilder {
  private readonly created = new Map<string, ImportedFolder>();
  private readonly root: ImportedFolder;

  constructor(root: { id: string; name: string }, private readonly expectedWorkspaceId?: string) {
    this.root = { id: root.id, path: root.name };
  }

  async ensure(path: string[]): Promise<ImportedFolder> {
    let parent = this.root;
    for (let depth = 1; depth <= path.length; depth += 1) {
      const key = path.slice(0, depth).join('/');
      let folder = this.created.get(key);
      if (!folder) {
        const saved = await folderService.createFolder({ name: path[depth - 1], parentId: parent.id,
          ...(this.expectedWorkspaceId ? { expectedWorkspaceId: this.expectedWorkspaceId } : {}) });
        folder = { id: saved.id, path: `${parent.path}/${saved.name}` };
        this.created.set(key, folder);
      }
      parent = folder;
    }
    return parent;
  }

  importedDirectory(source: string): string {
    if (!source) return this.root.path;
    const exact = this.created.get(source);
    if (exact) return exact.path;
    const normalized = source.normalize('NFC');
    const candidates = [...this.created].filter(([path]) => path.normalize('NFC') === normalized);
    if (candidates.length === 1) return candidates[0][1].path;
    return [this.root.path, ...source.split('/').map((segment) => segment.trim())].join('/');
  }

  bookmarkDirectories(): Map<string, string> {
    return new Map([['', this.root.path], ...[...this.created].map(([source, folder]): [string, string] => [source, folder.path])]);
  }
}

/** 在顶层新建不重名的导入文件夹 */
async function createRootFolder(base: string, expectedWorkspaceId?: string): Promise<{ id: string; name: string }> {
  for (let n = 1; ; n += 1) {
    const name = n === 1 ? base : `${base} (${n})`;
    try {
      const folder = await folderService.createFolder({ name, parentId: null, ...(expectedWorkspaceId ? { expectedWorkspaceId } : {}) });
      return { id: folder.id, name: folder.name };
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes('同名')) throw error;
    }
  }
}

async function saveFile(sourceId: string, entry: ImportEntry, expectedWorkspaceId?: string): Promise<{ filePath: string; size: number } | undefined> {
  const file = entry.file;
  if (!file) return undefined;
  return file.source.kind === 'file'
    ? expectedWorkspaceId ? window.electron.transfer.copyAttachment(sourceId, file.source.path, expectedWorkspaceId)
      : window.electron.transfer.copyAttachment(sourceId, file.source.path)
    : window.electron.transfer.writeAttachment(file.fileName, file.source.data);
}

function importedDailyNotes(source: DailyNoteOptions, directory: string, saved: ReadonlyMap<string, string>,
  warnings: string[]): ImportResult['dailyNotes'] {
  const template = source.template ? saved.get(source.template) : '';
  if (template === undefined) warnings.push(`日记模板「${source.template}」未成功导入，应用设置时将使用空模板。`);
  try {
    const options = parseDailyNoteOptions({ directory, format: source.format, locale: source.locale, template: template ?? '' });
    const dateOf = createObsidianDailyNoteDateLookup(source);
    const candidates = new Map<string, string | null>();
    let differentDirectory = false;
    for (const [original, actual] of saved) {
      const day = dateOf(original);
      if (!day) continue;
      const canonical = dailyNotePath(day, options);
      if (parentPath(canonical) !== parentPath(actual)) {
        differentDirectory = true;
        continue;
      }
      const prior = candidates.get(canonical);
      candidates.set(canonical, prior === undefined || prior === actual ? actual : null);
    }
    if (differentDirectory) warnings.push('部分日记的实际目录与导入的日期格式不一致，未关联这些日记。');
    if ([...candidates.values()].includes(null)) warnings.push('有多篇导入笔记匹配同一天，未自动关联这些日记。');
    const renamed = [...candidates].filter((entry): entry is [string, string] => entry[1] !== null && entry[0] !== entry[1]);
    return { options, savedPaths: Object.fromEntries(renamed) };
  } catch (error) {
    warnings.push(`无法应用导入的日记设置。${error instanceof Error ? error.message : '配置无效。'}`);
    return undefined;
  }
}

async function importedBookmarks(plan: ObsidianBookmarkImport, source: ImportSource, folders: FolderBuilder,
  saved: ReadonlyMap<string, string>, root: string): Promise<ObsidianBookmarkImport> {
  const { parseQuery } = await import('@code-reader/vault-search/query');
  const findDirectory = createObsidianBookmarkPathResolver(source.obsidianFolders ?? []);
  const issues = [...plan.issues];
  for (const path of new Set(plan.entries.flatMap(({ target }) => target.kind === 'folder' ? [target.value] : []))) {
    const exact = path ? findDirectory(path) : undefined;
    if (!exact) continue;
    try { await folders.ensure(exact.split('/')); }
    catch { issues.push(`无法在目标知识库创建书签目录「${path}」。`); }
  }
  const directories = folders.bookmarkDirectories();
  const directoryKey = createObsidianBookmarkPathResolver(directories.keys());
  const fileKey = createObsidianBookmarkPathResolver(saved.keys());
  const rootPattern = root.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&').replace(/\//gu, '\\/');
  return mapObsidianBookmarkTargets({ entries: plan.entries, issues }, {
    file: (path) => saved.get(fileKey(path) ?? ''),
    folder: (path) => { const key = directoryKey(path); return key === undefined ? undefined : directories.get(key); },
    search: (query) => {
      if (/[\u0000-\u001f\u007f]/u.test(root)) return undefined;
      const scoped = `path:/^${rootPattern}\\//${query ? ` (${query})` : ''}`;
      try { parseQuery(scoped); return scoped; }
      catch { return undefined; }
    },
  });
}

/**
 * 写入知识库。调用方负责之后结束导入（清理临时文件）与刷新界面
 */
export async function runImport(
  source: ImportSource,
  plan: ImportPlan,
  onProgress: (progress: ImportProgress) => void,
  expectedWorkspaceId?: string
): Promise<ImportResult> {
  const existing = await knowledgeRepository.listAll();
  const { entries, renamed } = resolveTitleConflicts(
    plan.entries,
    existing.map((item) => item.title)
  );
  const root = await createRootFolder(`导入 · ${IMPORT_SOURCE_LABELS[source.kind]} · ${source.name}`, expectedWorkspaceId);
  const folders = new FolderBuilder(root, expectedWorkspaceId);
  for (const path of plan.folders ?? []) await folders.ensure(path);
  const importedPaths = new Map<string, string>();
  const pathsByName = new Map<string, string[]>();
  entries.forEach((entry, index) => {
    const original = plan.entries[index]!;
    const originalPath = canvasFilePath([...original.folderPath, original.title].join('/'));
    const importedPath = [root.name, ...entry.folderPath.map((segment) => segment.trim()), entry.title].join('/');
    if (originalPath) importedPaths.set(originalPath, importedPath);
    if (source.kind === 'obsidian') {
      const sourcePath = canvasFilePath(original.key);
      if (sourcePath) {
        importedPaths.set(sourcePath, importedPath);
        const name = baseName(sourcePath);
        for (const key of new Set([name, ...(isMarkdownPath(name) ? [stripExtension(name)] : [])])) {
          const folded = key.normalize('NFC').toLowerCase();
          const paths = pathsByName.get(folded);
          if (paths) paths.push(sourcePath);
          else pathsByName.set(folded, [sourcePath]);
        }
      }
    }
  });
  const resolveCanvasImport = canvasPathLookup(importedPaths);
  const resolveImportedBasePath = (path: string, origin: string): string | undefined => {
    const exact = resolveCanvasImport(path);
    if (exact) return exact;
    const wiki = path.startsWith('[[') && path.endsWith(']]');
    const target = wiki ? path.slice(2, -2) : path;
    const index = target.search(/[|#]/u);
    const name = index < 0 ? target : target.slice(0, index);
    const suffix = index < 0 ? '' : target.slice(index);
    const parent = origin.slice(0, Math.max(0, origin.lastIndexOf('/')));
    const scoped = parent && !name.startsWith('/') ? `${parent}/${name}` : name;
    const lookup = (candidate: string) => resolveCanvasImport(candidate) ??
      DOCUMENT_EXTENSIONS.markdown.map((extension) => resolveCanvasImport(candidate + extension)).find((match) => !!match);
    const related = lookup(scoped) ?? (/^\.{1,2}\//u.test(name) ? undefined : lookup(name));
    const candidates = name.includes('/') ? [] : pathsByName.get(name.normalize('NFC').toLowerCase()) ?? [];
    const resolved = related ?? (candidates.length === 1 ? resolveCanvasImport(candidates[0]!) : undefined);
    if (!resolved) return undefined;
    return wiki ? `[[${resolved}${suffix}]]` : resolved + suffix;
  };

  const result: ImportResult = {
    folderName: root.name,
    created: 0,
    attachments: 0,
    renamed,
    failed: [],
    warnings: [...plan.warnings],
  };
  const savedMarkdown = plan.dailyNotes && new Map<string, string>();
  const savedBookmarkFiles = plan.obsidianBookmarks && new Map<string, string>();
  const total = entries.length;
  onProgress({ done: 0, total });

  for (const [index, entry] of entries.entries()) {
    try {
      const saved = await saveFile(source.id, entry, expectedWorkspaceId);
      const content = entry.content && isCanvasFile(entry.title)
        ? rewriteCanvasFilePaths(entry.content, (path) => resolveCanvasImport(path) ?? undefined)
        : entry.content && isBaseFile(entry.title) ? rewriteBasePaths(entry.content, {
          file: (path) => resolveImportedBasePath(path, entry.key),
          folder: (path) => {
            const folder = normalizeVaultPath(path);
            return folder === null ? undefined : folders.importedDirectory(folder);
          },
        }) : entry.content;
      const folder = await folders.ensure(entry.folderPath);
      const item = await knowledgeRepository.create({
        title: entry.title,
        type: entry.type,
        content,
        summary: entry.summary,
        keyPoints: entry.keyPoints,
        transcript: entry.transcript,
        sourceUrl: entry.sourceUrl,
        folderId: folder.id,
        filePath: saved?.filePath,
        fileSize: saved?.size,
        mimeType: entry.file?.mimeType,
        metadata: entry.metadata,
        isFavorite: entry.isFavorite,
        isPinned: entry.isPinned,
        createdAt: entry.createdAt,
        updatedAt: entry.updatedAt ?? entry.createdAt,
        ...(expectedWorkspaceId ? { expectedWorkspaceId } : {}),
      });
      if (entry.tags.length > 0) {
        if (expectedWorkspaceId) await knowledgeRepository.setItemTags(item.id, entry.tags, expectedWorkspaceId);
        else await knowledgeRepository.setItemTags(item.id, entry.tags);
      }
      if (savedMarkdown && entry.type === 'note' && isMarkdownPath(entry.key)) {
        savedMarkdown.set(entry.key, item.relativeFilePath ?? `${folder.path}/${item.title}`);
      }
      savedBookmarkFiles?.set(entry.key, item.relativeFilePath ?? `${folder.path}/${item.title}`);
      result.created += 1;
      if (saved) result.attachments += 1;
    } catch (error) {
      result.failed.push({ key: entry.key, error: error instanceof Error ? error.message : String(error) });
    }
    onProgress({ done: index + 1, total });
  }

  // 只为还没有颜色的标签还原颜色
  const colors = plan.tagColors ?? {};
  if (Object.keys(colors).length > 0) {
    for (const tag of await knowledgeRepository.listTags()) {
      const color = colors[tag.name];
      if (color && !tag.color) await knowledgeRepository.setTagColor(tag.id, color);
    }
  }
  if (plan.dailyNotes && savedMarkdown) {
    const dailyNotes = importedDailyNotes(plan.dailyNotes, folders.importedDirectory(plan.dailyNotes.directory), savedMarkdown, result.warnings);
    if (dailyNotes) result.dailyNotes = dailyNotes;
  }
  if (plan.obsidianBookmarks && savedBookmarkFiles) {
    result.obsidianBookmarks = await importedBookmarks(plan.obsidianBookmarks, source, folders, savedBookmarkFiles, root.name);
  }
  return result;
}
