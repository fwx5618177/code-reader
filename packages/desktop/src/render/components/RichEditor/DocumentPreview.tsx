// ================================
// 文档预览组件
// 与编辑器共用 Markdown 解析器与自研数学渲染器，预览与编辑结果一致
// ================================

import React, { useCallback, useContext, useMemo, useRef } from 'react';
import {
  renderContentToHtml,
  wikiLinkClickTarget,
  type ContentFormat,
} from '../../lib/markdown';
import { openMarkdownAnchor, useLinkResolver } from '../../lib/links';
import { VaultQueryContext } from '../../lib/vault-query/context';
import { useEmbedMedia } from '../ReadingWorkspace/embed-media';
import { VaultQueryBlocks } from './VaultQueryBlocks';
import { BaseEmbedLayouts } from '../BaseEditor/BaseEmbedLayouts';
import styles from './RichEditor.module.scss';

export interface DocumentPreviewProps {
  /** 文档源内容（Markdown 或纯文本） */
  content: string;
  /** 内容格式 */
  format: ContentFormat;
  /** 文档标题（嵌入的循环检测） */
  title?: string;
  documentId?: string;
  sourceFile?: boolean;
  /** 点击双向链接（参数为 目标#标题 形式的引用） */
  onWikiLinkClick?: (target: string) => void;
  onNavigateAnchor?: (heading: string) => void;
  /** 自定义类名 */
  className?: string;
}

/**
 * 文档预览组件
 */
export const DocumentPreview: React.FC<DocumentPreviewProps> = ({
  content,
  format,
  title,
  documentId,
  sourceFile,
  onWikiLinkClick,
  onNavigateAnchor,
  className,
}) => {
  const resolver = useLinkResolver(documentId);
  const resolveEmbed = content.includes('![') ? resolver?.resolveEmbed : undefined;
  const resolveInlineBase = resolveEmbed || /base/iu.test(content) ? resolver?.resolveInlineBase : undefined;
  const queryBlocks = Boolean(useContext(VaultQueryContext));
  const containerRef = useRef<HTMLDivElement>(null);
  const rendered = useMemo(
    () => renderContentToHtml(content, format, { resolveEmbed, resolveInlineBase, title, legacyHtml: !sourceFile, queryBlocks }),
    [content, format, resolveEmbed, resolveInlineBase, title, sourceFile, queryBlocks]
  );
  const { html } = rendered;
  useEmbedMedia(containerRef, html);

  const handleClick = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      const link = (event.target as HTMLElement).closest<HTMLElement>('a, [data-wiki-target]');
      if (!link) return;
      if (!link.hasAttribute('data-wiki-target')) {
        if (openMarkdownAnchor(link, resolver)) event.preventDefault();
        return;
      }
      event.preventDefault();
      const click = wikiLinkClickTarget(link, content, format);
      if (click.kind === 'open') {
        onWikiLinkClick?.(click.ref);
      } else if (click.id && link.dataset.wikiHeading && onNavigateAnchor) {
        onNavigateAnchor(link.dataset.wikiHeading);
      } else if (click.id) {
        // [[#标题]]：在预览内滚动
        containerRef.current?.querySelector(`[id="${click.id}"]`)?.scrollIntoView({ block: 'start' });
      }
    },
    [content, format, onWikiLinkClick, onNavigateAnchor, resolver]
  );

  return <>
    <div
      ref={containerRef}
      className={`${styles.previewContent} ${className || ''}`}
      data-page-preview-source={documentId}
      onClick={handleClick}
      dangerouslySetInnerHTML={{ __html: html }}
    />
    {rendered.baseLayouts && <BaseEmbedLayouts container={containerRef} rendered={rendered} onOpen={onWikiLinkClick} />}
    {queryBlocks && <VaultQueryBlocks container={containerRef} html={html} />}
  </>;
};

export default DocumentPreview;
