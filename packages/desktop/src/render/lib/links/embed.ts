// ================================
// 链接解析上下文
// 把知识库条目转换为嵌入内容（![[笔记]] / ![[图片]]）、标题列表（[[笔记# 补全）与块列表（[[笔记#^ 补全、反链），
// 供编辑器、预览、阅读视图与详情面板共用
// ================================

import { createContext, useContext, useMemo } from 'react';
import { isBaseFile, isStructuredFile } from '@code-reader/reading-formats/document-extensions';
import { previewBase, previewBaseSource } from '../bases/base-preview';
import type { BaseLayoutCatalog } from '../bases/base-layouts';
import type { BaseRow } from '@code-reader/vault-views/base-expression';
import type { KnowledgeItem } from '../../types/knowledge';
import {
  extractHeadings,
  summarizeBlocks,
  type BlockSummary,
  type EmbedResolver,
  type EmbedSource,
  type InlineBaseResolver,
  type MarkdownHeading,
} from '../markdown';
import { localMediaPath } from '../markdown/media';
import { resolveArticle, resolveAttachmentKind } from '../reading/article';
import type { LinkIndex } from './link-index';

export interface LinkResolver {
  /** 按链接目标查找嵌入内容 */
  resolveEmbed: EmbedResolver;
  resolveInlineBase?: InlineBaseResolver;
  /** 链接目标文档中的标题（目标不存在或不是 Markdown 时为空） */
  headings(target: string, sourceId?: string): MarkdownHeading[];
  /** 链接目标文档中的块（目标不存在或不是 Markdown 时为空） */
  blocks(target: string, sourceId?: string): BlockSummary[];
  /** 从普通 Markdown 链接得到可打开的库内引用。 */
  markdownReference(href: string, sourceId?: string): MarkdownReference | undefined;
  openMarkdownReference?: (reference: MarkdownReference) => void;
}

interface MarkdownReference { item: KnowledgeItem; heading: string | null }

export function openMarkdownAnchor(anchor: Element | null, resolver: LinkResolver | null | undefined): boolean {
  const href = anchor?.getAttribute('href');
  if (!href || !resolver?.openMarkdownReference) return false;
  const embedded = anchor?.closest<HTMLElement>('[data-markdown-origin]')?.dataset.markdownOrigin;
  if (embedded === '') return false;
  const reference = resolver.markdownReference(href, embedded);
  if (!reference) return false;
  resolver.openMarkdownReference(reference);
  return true;
}

/** 按 updatedAt 失效的条目解析缓存（条目 ID → 结果，跨索引实例共享） */
function createItemCache<T>(compute: (markdown: string) => T[]): (item: KnowledgeItem) => T[] {
  const cache = new Map<string, { updatedAt: number; value: T[] }>();
  return (item) => {
    const article = resolveArticle(item);
    if (!article || article.format !== 'markdown') return [];
    const updatedAt = item.updatedAt.getTime();
    const cached = cache.get(item.id);
    if (cached && cached.updatedAt === updatedAt) return cached.value;
    const value = compute(article.content);
    cache.set(item.id, { updatedAt, value });
    return value;
  };
}

const headingsOf = createItemCache(extractHeadings);
const blocksOf = createItemCache(summarizeBlocks);

/** 条目 → 嵌入内容：图片 / 视频 / 音频附件按文件嵌入（显示或播放），其余条目嵌入正文 */
function embedSourceOf(item: KnowledgeItem): EmbedSource {
  const kind = item.filePath ? resolveAttachmentKind(item) : null;
  if (item.filePath && (kind === 'image' || kind === 'video' || kind === 'audio')) {
    return {
      kind: 'media', media: kind, title: item.title, filePath: item.filePath,
      mimeType: item.mimeType, revision: item.fileRevision,
    };
  }
  if (kind === 'pdf' || kind === 'epub' || isStructuredFile(item.title)) return { kind: 'document' };
  const article = resolveArticle(item);
  return {
    kind: 'note',
    id: item.id,
    title: item.relativeFilePath ?? item.title,
    content: article?.content ?? '',
    format: article?.format ?? 'markdown',
  };
}

/**
 * 基于链接索引创建解析器
 */
export function createLinkResolver(
  index: LinkIndex, baseRows?: () => readonly BaseRow[], openMarkdownReference?: LinkResolver['openMarkdownReference'],
  baseLayouts?: BaseLayoutCatalog,
): LinkResolver {
  return {
    resolveEmbed(target, sourceId, markdownPath) {
      const fallback = index.resolve(target, sourceId);
      const item = markdownPath !== undefined && sourceId && index.isFileNote(sourceId)
        ? index.resolveMarkdownPath(markdownPath, sourceId) ?? (fallback?.relativeFilePath ? undefined : fallback)
        : fallback;
      if (!item) return null;
      if (baseRows && isBaseFile(item.title)) {
        return { kind: 'base', preview: (view) => previewBase(item, sourceId, view, baseRows(), baseLayouts) };
      }
      return embedSourceOf(item);
    },
    resolveInlineBase: baseRows ? (source, origin) => previewBaseSource(source, origin, null, baseRows(), baseLayouts) : undefined,
    headings(target, sourceId) {
      const item = index.resolve(target, sourceId);
      return item ? headingsOf(item) : [];
    },
    blocks(target, sourceId) {
      const item = index.resolve(target, sourceId);
      return item ? blocksOf(item) : [];
    },
    markdownReference(href, sourceId) {
      if (!sourceId || /^[a-z][\w+.-]*:|^\/\//i.test(href)) return undefined;
      const anchor = href.indexOf('#');
      const path = localMediaPath(anchor < 0 ? href : href.slice(0, anchor));
      const item = index.resolveMarkdownPath(path, sourceId);
      if (!item) return undefined;
      let heading = anchor < 0 ? null : href.slice(anchor + 1);
      try { if (heading) heading = decodeURIComponent(heading); } catch { /* 保留原始标记。 */ }
      return { item, heading: heading || null };
    },
    openMarkdownReference,
  };
}

/** 应用级链接解析上下文（未提供时嵌入显示为“未找到”） */
export const LinkResolverContext = createContext<LinkResolver | null>(null);

/**
 * 渲染正文使用的嵌入解析：只有包含 ![[嵌入]] 或 ![](媒体) 的内容才需要，
 * 其余内容返回 undefined，条目列表变化时不必重新渲染
 */
export function useEmbedResolver(content: string | null | undefined, sourceId?: string): EmbedResolver | undefined {
  const resolver = useLinkResolver(sourceId);
  return content?.includes('![') ? resolver?.resolveEmbed : undefined;
}

export function useLinkResolver(sourceId?: string): LinkResolver | null {
  const resolver = useContext(LinkResolverContext);
  return useMemo(() => {
    if (!resolver || !sourceId) return resolver;
    const inlineBase = resolver.resolveInlineBase;
    return {
      resolveEmbed: (target, origin = sourceId, markdownPath) => resolver.resolveEmbed(target, origin, markdownPath),
      resolveInlineBase: inlineBase ? (source, origin = sourceId) => inlineBase(source, origin) : undefined,
      headings: (target, origin = sourceId) => resolver.headings(target, origin),
      blocks: (target, origin = sourceId) => resolver.blocks(target, origin),
      markdownReference: (href, origin = sourceId) => resolver.markdownReference(href, origin),
      openMarkdownReference: resolver.openMarkdownReference,
    } satisfies LinkResolver;
  }, [resolver, sourceId]);
}
