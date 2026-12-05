// ================================
// Obsidian 库导入：Markdown、纯文本与 LaTeX 为文档，二进制文件为附件，目录结构为文件夹
// - 原始 frontmatter 保留在 Markdown 中，标签与时间同时写入条目索引
// - 正文行内标签（#标签、#父/子）一并加入标签
// - 链接按 Obsidian 规则解析（路径式、按文件名“最短路径优先”），改写为本应用按标题解析的链接与嵌入
// ================================

import type { ImportFileEntry } from '../../types/electron';
import { DOCUMENT_EXTENSIONS } from '@code-reader/reading-formats/document-extensions';
import { normalizeTagPath } from '../../../shared/tag-path';
import { normalizeVaultPath } from '@code-reader/reading-formats/vault-path';
import { documentProperties } from '../markdown/front-matter';
import {
  attachmentItemType,
  baseName,
  directorySegments,
  fileExtension,
  mimeFromFileName,
  sanitizeTitle,
  stripExtension,
  TitleRegistry,
  toIsoDate,
} from './common';
import { frontmatterString, splitFrontmatter } from '@code-reader/vault-views/markdown-frontmatter';
import { proseLines, rewriteLinks, type LinkTarget } from './link-rewrite';
import type { ImportEntry, ImportPlan } from './types';

const NOTE_EXTENSIONS = new Set(Object.values(DOCUMENT_EXTENSIONS).flat());
const INLINE_TAG = /(?:^|\s)#([\p{L}\p{N}_/-]+)/gu;

/** 正文中的行内标签（代码以外；不能全是数字） */
export function inlineTags(markdown: string): string[] {
  const tags: string[] = [];
  for (const line of proseLines(markdown)) {
    for (const match of line.matchAll(INLINE_TAG)) {
      const tag = match[1].replace(/[/-]+$/, '');
      if (tag && !/^\d+$/.test(tag)) tags.push(tag);
    }
  }
  return tags;
}

interface VaultFile {
  path: string;
  dir: string;
  target: LinkTarget;
}

/** 按文件名查找：同目录优先，否则取路径最短的 */
function pickCandidate(candidates: VaultFile[] | undefined, fromDir: string): VaultFile | null {
  if (!candidates || candidates.length === 0) return null;
  return (
    candidates.find((file) => file.dir === fromDir) ??
    [...candidates].sort((a, b) => a.path.split('/').length - b.path.split('/').length || a.path.localeCompare(b.path))[0]
  );
}

export function parseObsidianVault(files: ImportFileEntry[]): ImportPlan {
  const titles = new TitleRegistry();
  const warnings: string[] = [];
  const byPath = new Map<string, VaultFile>();
  const byFoldedPath = new Map<string, VaultFile | null>();
  const byName = new Map<string, VaultFile[]>();
  const register = (file: VaultFile, names: string[]) => {
    byPath.set(file.path, file);
    const folded = file.path.normalize('NFC').toLowerCase();
    byFoldedPath.set(folded, byFoldedPath.has(folded) ? null : file);
    for (const key of new Set(names.map((name) => name.normalize('NFC').toLowerCase()))) {
      byName.set(key, [...(byName.get(key) ?? []), file]);
    }
  };

  const notes: ImportFileEntry[] = [];
  const attachments: ImportFileEntry[] = [];
  const skipped = new Map<string, number>();
  for (const file of files) {
    const extension = fileExtension(file.path);
    if (file.text !== undefined && NOTE_EXTENSIONS.has(`.${extension}`)) notes.push(file);
    else if (file.text === undefined) attachments.push(file);
    else skipped.set(extension, (skipped.get(extension) ?? 0) + 1);
  }
  if (skipped.size > 0) {
    const count = [...skipped.values()].reduce((sum, n) => sum + n, 0);
    const kinds = [...skipped.keys()].map((ext) => `.${ext}`).join('、');
    warnings.push(`跳过 ${count} 个不支持的文件（${kinds}）`);
  }

  // 先确定所有标题，正文改写时才能引用最终标题
  for (const file of notes) {
    const name = baseName(file.path);
    const extension = `.${fileExtension(name)}`;
    const title = titles.claim(sanitizeTitle(stripExtension(name)) + extension);
    const aliases = DOCUMENT_EXTENSIONS.markdown.includes(extension) ? documentProperties(file.text!).aliases : [];
    register(
      { path: file.path, dir: directorySegments(file.path).join('/'), target: { title, isNote: true } },
      [name, stripExtension(name), ...aliases]
    );
  }
  for (const file of attachments) {
    const name = baseName(file.path);
    const title = titles.claim(sanitizeTitle(name));
    register({ path: file.path, dir: directorySegments(file.path).join('/'), target: { title, isNote: false } }, [name]);
  }

  const entries: ImportEntry[] = [];
  for (const file of notes) {
    const dir = directorySegments(file.path).join('/');
    const self = byPath.get(file.path)!;
    const isMarkdown = DOCUMENT_EXTENSIONS.markdown.includes(`.${fileExtension(file.path)}`);
    const { data, header, body } = isMarkdown ? splitFrontmatter(file.text!) : { data: {}, header: '', body: file.text! };

    const findPath = (path: string): LinkTarget | null => {
      const normalized = normalizeVaultPath(path);
      if (!normalized) return null;
      const candidates = [normalized, ...DOCUMENT_EXTENSIONS.markdown.map((extension) => normalized + extension)];
      for (const candidate of candidates) {
        const exact = byPath.get(candidate);
        if (exact) return exact.target;
      }
      for (const candidate of candidates) {
        const folded = byFoldedPath.get(candidate.normalize('NFC').toLowerCase());
        if (folded !== undefined) return folded?.target ?? null;
      }
      return null;
    };

    const resolveWiki = (target: string): LinkTarget | null => {
      if (!target) return self.target;
      if (/^\.{1,2}\//.test(target)) return findPath(dir ? `${dir}/${target}` : target);
      if (target.includes('/')) return findPath(target);
      return pickCandidate(byName.get(baseName(target).normalize('NFC').toLowerCase()), dir)?.target ?? null;
    };
    const resolvePath = (path: string): LinkTarget | null => {
      if (path.startsWith('/')) return findPath(path);
      const relative = findPath(dir ? `${dir}/${path}` : path);
      if (relative || /^\.{1,2}\//.test(path)) return relative;
      if (path.includes('/')) return findPath(path);
      const fromRoot = findPath(path);
      if (fromRoot) return fromRoot;
      return pickCandidate(byName.get(baseName(path).normalize('NFC').toLowerCase()), dir)?.target ?? null;
    };

    const content = isMarkdown ? header + rewriteLinks(body, { wiki: resolveWiki, path: resolvePath }) : body;
    const yamlTags = header ? documentProperties(content).tags : [];
    const tags = [
      ...yamlTags,
      ...(isMarkdown ? inlineTags(body) : []),
    ]
      .map(normalizeTagPath)
      .filter(Boolean);
    entries.push({
      key: file.path,
      type: 'note',
      title: self.target.title,
      content,
      tags: [...new Set(tags)],
      folderPath: directorySegments(file.path),
      createdAt: toIsoDate(frontmatterString(data.created ?? data.date ?? data.created_at)),
      updatedAt: toIsoDate(frontmatterString(data.updated ?? data.modified ?? data.updated_at)),
      ...(yamlTags.length > 0 ? { metadata: { yamlTags } } : {}),
    });
  }

  for (const file of attachments) {
    const target = byPath.get(file.path)!.target;
    const mimeType = mimeFromFileName(file.path);
    entries.push({
      key: file.path,
      type: attachmentItemType(mimeType),
      title: target.title,
      tags: [],
      folderPath: directorySegments(file.path),
      file: { source: { kind: 'file', path: file.path }, fileName: baseName(file.path), mimeType },
    });
  }

  return { entries, warnings };
}
