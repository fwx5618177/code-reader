// ================================
// 导出当前知识库
// - Markdown：按文件夹结构写出 .md（头部 YAML 记录类型、标签、时间、来源与摘要），附件文件放在条目所在文件夹，
//   文件名即条目标题，笔记中的 ![[图片.png]] 与 [[笔记]] 在 Obsidian 等工具中可直接解析
// - JSON：knowledge-export.json（全部字段，可用“导入 → 本应用 JSON”还原）+ attachments/ 目录
// ================================

import type { KnowledgeItem, Tag } from '../../types/knowledge';
import { DOCUMENT_EXTENSIONS, isBaseFile, isCanvasFile } from '@code-reader/reading-formats/document-extensions';
import { rewriteCanvasFilePaths } from '@code-reader/vault-views/canvas-document';
import { createCanvasFiles } from '../canvas/canvas-files';
import { rewriteBasePaths } from '@code-reader/vault-views/base-paths';
import type { Folder } from '../folders/types';
import { displayTitle, normalizeLinkTarget, textExtension } from '../links/link-index';
import { rewriteWikiTargets } from '../links/rename';
import { documentProperties, hasFrontMatterTags, setFrontMatterTags } from '../markdown/front-matter';
import { fileExtension, TitleRegistry } from './common';
import { locateFrontmatter, splitFrontmatter } from '@code-reader/vault-views/markdown-frontmatter';
import { buildKnowledgeExport, KNOWLEDGE_EXPORT_FILE } from './json-format';

export type ExportFormat = 'markdown' | 'json';

export interface ExportProgress {
  done: number;
  total: number;
}

export interface ExportResult {
  path: string;
  items: number;
  files: number;
  failed: Array<{ title: string; error: string }>;
}

export interface ExportInput {
  workspace: string;
  items: KnowledgeItem[];
  tags: Tag[];
  folders: Folder[];
}

/** 文件名与目录名中不允许的字符 */
export function safeName(name: string): string {
  return name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim() || '未命名';
}

/** 文件夹 ID → 路径（父文件夹缺失或成环时截断） */
export function folderPathResolver(folders: Folder[]): (folderId: string | undefined) => string[] {
  const byId = new Map(folders.map((folder) => [folder.id, folder]));
  return (folderId) => {
    const path: string[] = [];
    const seen = new Set<string>();
    for (let id = folderId; id && byId.has(id) && !seen.has(id); id = byId.get(id)!.parentId ?? undefined) {
      seen.add(id);
      path.unshift(byId.get(id)!.name);
    }
    return path;
  };
}

function yamlString(value: string): string {
  return JSON.stringify(value);
}

function exportProperties(item: KnowledgeItem, tagNames: string[]): Map<string, string[]> {
  const fields = new Map([['type', [`type: ${item.type}`]]]);
  if (tagNames.length > 0) fields.set('tags', ['tags:', ...tagNames.map((name) => `  - ${yamlString(name)}`)]);
  fields.set('created', [`created: ${item.createdAt.toISOString()}`]);
  fields.set('updated', [`updated: ${item.updatedAt.toISOString()}`]);
  if (item.sourceUrl) fields.set('source', [`source: ${yamlString(item.sourceUrl)}`]);
  if (item.summary) fields.set('summary', [`summary: ${yamlString(item.summary)}`]);

  // 旧版 Obsidian 导入把原属性从正文移到了 metadata，导出时补回缺失的属性。
  const legacy = item.metadata?.frontmatter;
  if (legacy && typeof legacy === 'object' && !Array.isArray(legacy)) {
    for (const [key, value] of Object.entries(legacy)) {
      if (fields.has(key) || !/^[\p{L}\p{N}_ -]+$/u.test(key)) continue;
      if (typeof value === 'string' || (Array.isArray(value) && value.every((entry) => typeof entry === 'string'))) {
        fields.set(key, [`${key}: ${JSON.stringify(value)}`]);
      }
    }
  }
  return fields;
}

/** Markdown 头部 YAML */
export function frontmatterFor(item: KnowledgeItem, tagNames: string[]): string {
  const lines = [...exportProperties(item, tagNames).values()].flat();
  return `---\n${lines.join('\n')}\n---\n\n`;
}

/** 保留已有 YAML 的字面内容，在同一段头部补齐条目属性 */
function markdownNote(item: KnowledgeItem, tagNames: string[], original: string): string {
  const { data, header } = splitFrontmatter(original);
  if (!header) return frontmatterFor(item, tagNames) + original;

  const hasTags = hasFrontMatterTags(original);
  const tags = [...new Set([...documentProperties(original).tags, ...tagNames])];
  const content = hasTags ? setFrontMatterTags(original, tags) : original;
  const fields = exportProperties(item, hasTags ? [] : tags);
  for (const key of Object.keys(data)) fields.delete(key);
  if (fields.size === 0) return content;
  const { yamlEnd, eol } = locateFrontmatter(content)!;
  return content.slice(0, yamlEnd) + [...fields.values()].flat().join(eol) + eol + content.slice(yamlEnd);
}

/** 非笔记条目的 Markdown 正文：正文 / 要点 / 转写 */
function companionBody(item: KnowledgeItem, content: string, attachmentName: string | null): string {
  const parts: string[] = [];
  if (attachmentName) parts.push(item.type === 'image' ? `![[${attachmentName}]]` : `[[${attachmentName}]]`);
  if (content) parts.push(content);
  if (item.keyPoints?.length) parts.push(`## 要点\n\n${item.keyPoints.map((point) => `- ${point}`).join('\n')}`);
  if (item.transcript) parts.push(`## 转写\n\n${item.transcript}`);
  return parts.join('\n\n');
}

/** 每个目录内文件名去重（大小写不敏感，兼容不区分大小写的文件系统） */
class DirectoryNames {
  private readonly registries = new Map<string, TitleRegistry>();

  claim(directory: string[], name: string): string {
    const key = directory.join('/');
    let registry = this.registries.get(key);
    if (!registry) {
      registry = new TitleRegistry();
      this.registries.set(key, registry);
    }
    return registry.claim(name);
  }
}

function joinPath(directory: string[], name: string): string {
  return [...directory.map(safeName), name].join('/');
}

/** 附件的导出文件名：标题已带扩展名时用标题，否则补上原文件的扩展名 */
function attachmentFileName(item: KnowledgeItem): string {
  const extension = fileExtension(item.filePath ?? '');
  const title = safeName(item.title);
  return extension && fileExtension(title) !== extension ? `${title}.${extension}` : title;
}

/** 先确定实际文件名，防止规整、重名或补扩展名后留下旧链接。 */
function planMarkdownExport(items: KnowledgeItem[]) {
  const names = new TitleRegistry();
  const targets = new Map<string, { item: KnowledgeItem; filename: string }>();
  const planned = items.map((item) => {
    const canvas = item.type === 'note' && isCanvasFile(item.title);
    const base = item.type === 'note' && isBaseFile(item.title);
    const extension = item.type === 'note' ? (canvas ? '.canvas' : base ? '.base' : textExtension(item.title) || '.md') : '';
    const attachment = item.type !== 'note' && item.filePath ? names.claim(attachmentFileName(item)) : null;
    const title = canvas || base ? item.title.slice(0, -extension.length) : displayTitle(item.title);
    const filename = item.type === 'note' ? names.claim(safeName(title) + extension) : null;
    return { item, extension, filename, attachment };
  }).map((entry) => {
    const { item, attachment, filename } = entry;
    const hasText = Boolean(item.content || item.summary || item.keyPoints?.length || item.transcript);
    const companion = !filename && (!attachment || hasText || item.tagIds.length > 0 || item.sourceUrl)
      ? names.claim(`${safeName(displayTitle(item.title))}.md`)
      : null;
    const target = filename ?? attachment ?? companion;
    const key = normalizeLinkTarget(item.title);
    const previous = targets.get(key);
    if (target && (!previous || previous.item.updatedAt < item.updatedAt)) targets.set(key, { item, filename: target });
    return { ...entry, companion };
  });

  return {
    planned,
    rewrite: (content: string) => rewriteWikiTargets(content, (target) => {
      const destination = targets.get(normalizeLinkTarget(target));
      if (!destination) return undefined;
      return textExtension(target) ? destination.filename : displayTitle(destination.filename);
    }).content,
  };
}

/**
 * 写出导出内容。exportId 为主进程登记的导出目录
 */
export async function writeExport(
  exportId: string,
  path: string,
  format: ExportFormat,
  input: ExportInput,
  onProgress: (progress: ExportProgress) => void
): Promise<ExportResult> {
  const transfer = window.electron.transfer;
  const tagName = new Map(input.tags.map((tag) => [tag.id, tag.name]));
  const folderPathOf = folderPathResolver(input.folders);
  const result: ExportResult = { path, items: 0, files: 0, failed: [] };
  const total = input.items.length;
  onProgress({ done: 0, total });

  if (format === 'json') {
    const attachmentPaths = new Map<string, { path: string; fileName: string }>();
    const names = new DirectoryNames();
    for (const [index, item] of input.items.entries()) {
      if (item.filePath) {
        const fileName = attachmentFileName(item);
        const relative = `attachments/${names.claim(['attachments'], fileName)}`;
        try {
          await transfer.copyExportFile(exportId, relative, item.filePath);
          attachmentPaths.set(item.id, { path: relative, fileName });
          result.files += 1;
        } catch (error) {
          result.failed.push({ title: item.title, error: error instanceof Error ? error.message : String(error) });
        }
      }
      onProgress({ done: index + 1, total });
    }
    const data = buildKnowledgeExport({
      workspace: input.workspace,
      items: input.items,
      tags: input.tags,
      folderPathOf,
      folderPaths: input.folders.map((folder) => folderPathOf(folder.id)),
      attachmentOf: (item) => attachmentPaths.get(item.id),
    });
    await transfer.writeExportFile(exportId, KNOWLEDGE_EXPORT_FILE, JSON.stringify(data, null, 2));
    result.items = input.items.length;
    return result;
  }

  const { planned, rewrite } = planMarkdownExport(input.items);
  const originalFiles = createCanvasFiles(input.items, folderPathOf);
  const exportedPaths = new Map(planned.map(({ item, filename, attachment, companion }) => [
    item.id, joinPath(folderPathOf(item.folderId), (filename ?? attachment ?? companion)!),
  ]));
  const exportedFolders = new Map(input.folders.map(({ id }) => {
    const folder = folderPathOf(id);
    return [folder.join('/'), folder.map(safeName).join('/')];
  }));
  for (const [index, { item, extension, filename, attachment, companion }] of planned.entries()) {
    const directory = folderPathOf(item.folderId);
    const tags = item.tagIds.flatMap((id) => tagName.get(id) ?? []);
    try {
      const content = item.content ?? '';
      if (filename) {
        let document = content;
        if (DOCUMENT_EXTENSIONS.markdown.includes(extension.toLowerCase())) {
          document = markdownNote(item, tags, rewrite(content));
        } else if (isCanvasFile(filename)) {
          document = rewriteCanvasFilePaths(content, (path) => {
            const destination = originalFiles.resolve(path);
            return destination && exportedPaths.get(destination.item.id);
          });
        } else if (isBaseFile(filename)) {
          document = rewriteBasePaths(content, {
            folder: (path) => exportedFolders.get(path),
            file: (path) => {
              const entry = originalFiles.resolve(path);
              return entry && exportedPaths.get(entry.item.id);
            },
          });
        }
        await transfer.writeExportFile(exportId, joinPath(directory, filename), document);
        result.files += 1;
      } else {
        if (attachment && item.filePath) {
          await transfer.copyExportFile(exportId, joinPath(directory, attachment), item.filePath);
          result.files += 1;
        }
        if (companion) {
          const body = companionBody(item, rewrite(content), attachment);
          await transfer.writeExportFile(exportId, joinPath(directory, companion), frontmatterFor(item, tags) + body);
          result.files += 1;
        }
      }
      result.items += 1;
    } catch (error) {
      result.failed.push({ title: item.title, error: error instanceof Error ? error.message : String(error) });
    }
    onProgress({ done: index + 1, total });
  }
  return result;
}
