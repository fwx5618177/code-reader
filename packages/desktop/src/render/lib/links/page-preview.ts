import type { KnowledgeItem } from '../../types/knowledge';
import { getFileTypeId } from '../documents/file-types';
import { blockRefId, extractBlock, extractSection } from '../markdown';
import { renderLinkPreviewToHtml } from '../markdown/html';
import { resolveArticle } from '../reading/article';
import type { LinkResolver } from './embed';
import type { LinkIndex } from './link-index';

export interface PreviewReference { item: KnowledgeItem; heading: string | null }
export type PagePreviewMode = 'hover' | 'modifier' | 'off';

export const PAGE_PREVIEW_SETTING = 'code-reader:page-preview-mode';

export function readPagePreviewMode(): PagePreviewMode {
  try {
    const value = localStorage.getItem(PAGE_PREVIEW_SETTING);
    if (value === 'modifier' || value === 'off') return value;
  } catch { /* 使用默认设置。 */ }
  return 'hover';
}

export const PAGE_PREVIEW_TARGET = '[data-page-preview-item], [data-wiki-target], a[href]';

export function resolvePagePreview(anchor: HTMLElement, index: LinkIndex, resolver: LinkResolver): PreviewReference | undefined {
  const explicitItem = anchor.dataset.pagePreviewItem;
  if (explicitItem) {
    const item = index.itemById(explicitItem);
    return item && !item.isDeleted ? { item, heading: anchor.dataset.pagePreviewHeading || null } : undefined;
  }
  const origin = anchor.closest<HTMLElement>('[data-markdown-origin], [data-page-preview-source]');
  const sourceId = origin?.dataset.markdownOrigin ?? origin?.dataset.pagePreviewSource;
  if (!sourceId) return undefined;
  if (anchor.hasAttribute('data-wiki-target')) {
    const { wikiTarget, wikiHeading } = anchor.dataset;
    const item = wikiTarget ? index.resolve(wikiTarget, sourceId) : index.itemById(sourceId);
    return item && !item.isDeleted ? { item, heading: wikiHeading || null } : undefined;
  }
  const href = anchor.getAttribute('href');
  if (!href) return undefined;
  if (href.startsWith('#') && href.length > 1) {
    const item = index.itemById(sourceId);
    let heading = href.slice(1);
    try { heading = decodeURIComponent(heading); } catch { /* 保留原来的锚点。 */ }
    return item && !item.isDeleted ? { item, heading } : undefined;
  }
  const reference = resolver.markdownReference(href, sourceId);
  return reference?.item.isDeleted ? undefined : reference;
}

const EXCERPT_CHARACTERS = 12_000;

export function pagePreviewBody({ item, heading }: PreviewReference, liveContent?: string): { html: string; detail: string } {
  const article = resolveArticle(liveContent === undefined ? item : { ...item, content: liveContent });
  const format = getFileTypeId(item.title) === 'latex' ? 'plain' : article?.format;
  if (!article || !format) return { html: '', detail: '打开原文查看此条目。' };
  const block = blockRefId(heading);
  const content = heading && format === 'markdown'
    ? block ? extractBlock(article.content, block) : extractSection(article.content, heading)
    : article.content;
  if (content === null) return { html: '', detail: block ? '找不到引用的块。' : '找不到引用的章节。' };
  const excerpt = content.slice(0, EXCERPT_CHARACTERS);
  return {
    html: renderLinkPreviewToHtml(excerpt, format),
    detail: excerpt.length < content.length ? '仅显示开头，打开原文查看全文。' : '',
  };
}
