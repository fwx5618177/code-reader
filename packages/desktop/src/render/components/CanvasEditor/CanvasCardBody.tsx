import React, { useContext, useMemo, useRef } from 'react';
import { ArrowUpRight } from 'lucide-react';
import type { CanvasNode } from '@code-reader/vault-views/canvas-document';
import type { CanvasFileEntry, CanvasFiles } from '../../lib/canvas/canvas-files';
import { useLinkResolver } from '../../lib/links';
import { BaseEmbedLayouts } from '../BaseEditor/BaseEmbedLayouts';
import { extractBlock, extractSection, renderContentToHtml, wikiLinkClickTarget, type ContentFormat } from '../../lib/markdown';
import { resolveArticle, resolveAttachmentKind } from '../../lib/reading/article';
import { VaultQueryContext } from '../../lib/vault-query/context';
import { splitFrontmatter } from '@code-reader/vault-views/markdown-frontmatter';
import { useEmbedMedia } from '../ReadingWorkspace/embed-media';
import { useBlobUrl } from '../ReadingWorkspace/hooks';
import { ReadingAttachment } from '../ReadingWorkspace/ReadingAttachment';
import { openExternal } from '../ReadingWorkspace/system';
import { VaultQueryBlocks } from '../RichEditor/VaultQueryBlocks';
import styles from './CanvasEditor.module.scss';

export interface CanvasBindings {
  files: CanvasFiles;
  openFile: (entry: CanvasFileEntry, subpath?: string) => void;
  openWikiLink: (ref: string, sourceId: string) => void;
}

export function nodeLabel(node: CanvasNode): string {
  switch (node.type) {
    case 'text': return '文本';
    case 'file': return node.file?.split('/').pop() || '文件';
    case 'link': return '网页';
    case 'group': return node.label || '分组';
    default: return node.type;
  }
}

function externalUrl(value: string | undefined): string | null {
  try {
    const parsed = new URL(value ?? '');
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.href : null;
  } catch {
    return null;
  }
}

function MarkdownCard({ content, format, sourceId, openWikiLink }: {
  content: string; format: ContentFormat; sourceId: string; openWikiLink: CanvasBindings['openWikiLink'];
}) {
  const ref = useRef<HTMLDivElement>(null);
  const resolver = useLinkResolver(sourceId);
  const resolveEmbed = content.includes('![') ? resolver?.resolveEmbed : undefined;
  const resolveInlineBase = resolveEmbed || /base/iu.test(content) ? resolver?.resolveInlineBase : undefined;
  const queryBlocks = Boolean(useContext(VaultQueryContext));
  const rendered = useMemo(() => renderContentToHtml(content, format, { resolveEmbed, resolveInlineBase, queryBlocks }),
    [format, content, resolveEmbed, resolveInlineBase, queryBlocks]);
  const { html } = rendered;
  useEmbedMedia(ref, html);
  return <><div
    ref={ref}
    className={styles.markdown}
    dangerouslySetInnerHTML={{ __html: html }}
    onClick={(event) => {
      const link = (event.target as HTMLElement).closest<HTMLAnchorElement>('a');
      if (!link) return;
      event.preventDefault();
      if (link.hasAttribute('data-wiki-target')) {
        const target = wikiLinkClickTarget(link, content, format);
        if (target.kind === 'open') openWikiLink(target.ref, sourceId);
        else if (target.id) ref.current?.querySelector(`[id="${target.id}"]`)?.scrollIntoView({ block: 'nearest' });
      } else {
        const url = externalUrl(link.getAttribute('href') ?? undefined);
        if (url) openExternal(url);
      }
    }}
  />{queryBlocks && <VaultQueryBlocks container={ref} html={html} />}
    {rendered.baseLayouts && <BaseEmbedLayouts container={ref} rendered={rendered} onOpen={(target) => openWikiLink(target, sourceId)} />}</>;
}

function GroupBackground({ path, mimeType, mode }: { path: string; mimeType?: string; mode?: string }) {
  const { url } = useBlobUrl(path, mimeType);
  if (!url) return null;
  if (mode === 'repeat') return <div className={styles.groupBackground} style={{ backgroundImage: `url("${url}")` }} />;
  return <img className={styles.groupBackground} data-cover={mode === 'cover'} src={url} alt="" draggable={false} />;
}

function cardMarkdown(content: string, subpath: string | undefined): string {
  const body = splitFrontmatter(content).body.replace(/^\uFEFF/, '');
  const target = subpath?.replace(/^#/, '');
  if (!target) return body;
  return (target.startsWith('^') ? extractBlock(body, target.slice(1)) : extractSection(body, target)) ?? body;
}

export function CanvasCardBody({ node, documentId, bindings }: { node: CanvasNode; documentId: string; bindings: CanvasBindings }) {
  switch (node.type) {
    case 'text':
      return node.text ? <MarkdownCard content={node.text} format="markdown" sourceId={documentId} openWikiLink={bindings.openWikiLink} /> : null;
    case 'file': {
      const entry = node.file && bindings.files.resolve(node.file);
      if (!entry) return node.file ? <p className={styles.message}>
        {bindings.files.isAmbiguous(node.file) ? '有多个文件使用同一路径' : '找不到文件'}「{node.file}」
      </p> : null;
      const kind = resolveAttachmentKind(entry.item);
      const article = resolveArticle(entry.item);
      return <>
        <button type="button" className={styles.openFile} onClick={() => bindings.openFile(entry, node.subpath)}>
          {entry.path}{node.subpath} <ArrowUpRight size={13} aria-hidden="true" />
        </button>
        {entry.item.filePath && (kind === 'image' || kind === 'audio' || kind === 'video') && (
          <ReadingAttachment key={entry.item.fileRevision} filePath={entry.item.filePath}
            kind={kind} mimeType={entry.item.mimeType} title={entry.item.title} />
        )}
        {article && <MarkdownCard content={article.format === 'markdown' ? cardMarkdown(article.content, node.subpath) : article.content}
          format={article.format} sourceId={entry.item.id} openWikiLink={bindings.openWikiLink} />}
      </>;
    }
    case 'link': {
      const url = externalUrl(node.url);
      return url ? <button type="button" className={styles.openFile} onClick={() => openExternal(url)}>
        {url} <ArrowUpRight size={13} aria-hidden="true" />
      </button> : node.url && <p className={styles.message}>请输入 HTTP 或 HTTPS 地址</p>;
    }
    case 'group': {
      const entry = node.background && bindings.files.resolve(node.background);
      const item = entry ? entry.item : null;
      return item?.filePath && item.type === 'image'
        ? <GroupBackground key={item.fileRevision} path={item.filePath} mimeType={item.mimeType} mode={node.backgroundStyle} /> : null;
    }
    default:
      return <p className={styles.message}>保留的扩展卡片</p>;
  }
}
