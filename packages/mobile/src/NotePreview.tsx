import { lazy, Suspense, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import { createPortal } from 'react-dom';
import { attachmentMimeType, mediaKindForMime } from '@code-reader/reading-formats/attachments';
import { isBaseFile, isCanvasFile } from '@code-reader/reading-formats/document-extensions';
import { vaultWikiTarget } from '@code-reader/reading-formats/vault-path';
import { BookOpen, FileText, Table2, Workflow } from 'lucide-react';
import AttachmentMedia from './AttachmentMedia';
import type { BaseNoteEdit } from './bases/base-note-write';
import { markdownAddress, previewMarkdown } from './markdown';
import type { VaultEntry } from './native-vault';
import { resolveAttachmentLink } from './reading-links';
import { QueryPreview } from './search/QueryPreview';
import { QueryPreviewContext } from './search/query-preview-context';
import { decodeVaultAddress, fileName, resolveNoteLink } from './vault-paths';
import styles from './Workspace.module.scss';
import reader from './Reader.module.scss';
import math from './LatexPreview.module.scss';

const BasePreview = lazy(() => import('./bases/BasePreview'));
const noPaths: readonly string[] = [];

interface PreviewProps {
  source: string;
  folderId: string;
  path: string;
  files?: readonly VaultEntry[];
  attachmentPaths: readonly string[];
  structuredPaths?: readonly string[];
  heading: string | null;
  onLink: (target: string, heading: string | null) => void;
  onExternal: (url: string) => void;
  onTranscribe?: (path: string) => void;
  onNoteEdit?: (edit: BaseNoteEdit) => Promise<void>;
  onMoveBaseFile?: (path: string, directory: string) => Promise<void>;
}

export function NotePreview({
  source, folderId, path, files, attachmentPaths, structuredPaths = noPaths, heading, onLink, onExternal, onTranscribe, onNoteEdit, onMoveBaseFile,
}: PreviewProps) {
  const article = useRef<HTMLElement>(null);
  const [embeds, setEmbeds] = useState<Array<{ placeholder: HTMLElement; resolved: string }>>([]);
  const [dataBlocks, setDataBlocks] = useState<HTMLElement[]>([]);
  const queryEmbeds = Boolean(useContext(QueryPreviewContext));
  const baseEmbeds = files !== undefined;
  const html = useMemo(() => previewMarkdown(source, queryEmbeds, baseEmbeds), [source, queryEmbeds, baseEmbeds]);
  useLayoutEffect(() => {
    setDataBlocks([...(article.current?.querySelectorAll<HTMLElement>('[data-vault-query], [data-vault-base]') ?? [])]);
  }, [html]);
  useLayoutEffect(() => {
    const nodes = [...(article.current?.querySelectorAll<HTMLElement>('[data-vault-media], [data-vault-embed]') ?? [])];
    setEmbeds(nodes.flatMap((placeholder) => {
      const target = placeholder.dataset.vaultMedia ?? placeholder.dataset.vaultEmbed ?? '';
      const anchored = placeholder.dataset.vaultMedia !== undefined && target && !target.startsWith('/') && !target.startsWith('.') ? `./${target}` : target;
      const media = resolveAttachmentLink(anchored, path, attachmentPaths);
      const resolved = media ?? (placeholder.dataset.vaultEmbed !== undefined
        ? resolveNoteLink(anchored, path, structuredPaths) : undefined);
      placeholder.toggleAttribute('data-vault-ready', Boolean(resolved));
      return resolved ? [{ placeholder, resolved }] : [];
    }));
  }, [attachmentPaths, html, path, structuredPaths]);
  useEffect(() => {
    if (!heading && article.current) article.current.scrollTop = 0;
  }, [heading]);
  useEffect(() => {
    const body = article.current;
    if (!heading || !body) return;
    const block = heading.startsWith('^') ? heading.slice(1) : null;
    const headingKey = (value: string) => value.trim().replace(/\s+/g, ' ').toLowerCase();
    const headingMatches = (title: string, key: string) => title === key || title.replace(/ /g, '-') === key;
    const findHeading = () => {
      const key = headingKey(heading);
      const path = heading.split('#').map(headingKey);
      const ancestors: Array<{ level: number; title: string }> = [];
      let nested: HTMLHeadingElement | undefined;
      for (const node of body.querySelectorAll<HTMLHeadingElement>('h1,h2,h3,h4,h5,h6')) {
        const title = headingKey(node.textContent?.replace(/\s+\^[a-z\d-]+\s*$/i, '') ?? '');
        if (headingMatches(title, key)) return node;
        if (path.length === 1 || nested) continue;
        const level = Number(node.tagName.slice(1));
        while ((ancestors.at(-1)?.level ?? 0) >= level) ancestors.pop();
        ancestors.push({ level, title });
        if (ancestors.length >= path.length && ancestors.slice(-path.length).every((part, index) =>
          headingMatches(part.title, path[index]!))) nested = node;
      }
      return nested;
    };
    const target = block !== null
      ? [...body.querySelectorAll<HTMLElement>('[data-vault-block]')].find((node) => node.dataset.vaultBlock === block)
      : [...body.querySelectorAll('[id]')].find((node) => node.id === heading)
        ?? findHeading();
    target?.scrollIntoView({ block: 'start' });
  }, [heading, html]);

  function click(event: MouseEvent<HTMLElement>) {
    const anchor = (event.target as Element).closest('a');
    if (!anchor) return;
    event.preventDefault();
    if (anchor.dataset.wikiTarget !== undefined) {
      onLink(anchor.dataset.wikiTarget, anchor.dataset.wikiHeading || null);
      return;
    }
    const url = anchor.getAttribute('href');
    if (!url) return;
    if (/^https?:\/\//i.test(url)) {
      onExternal(url);
      return;
    }
    if (url.startsWith('#')) {
      onLink('', decodeVaultAddress(url.slice(1)));
      return;
    }
    if (/^[a-z][a-z\d+.-]*:|^\/\//i.test(url)) return;
    const hash = url.indexOf('#');
    const hint = hash === -1 ? null : url.slice(hash + 1);
    const target = markdownAddress(url);
    if (target) onLink(target, hint === null ? null : decodeVaultAddress(hint));
  }

  const openRow = (target: string) => onLink(vaultWikiTarget(target), null);
  return <>
    <article ref={article} className={`${styles.markdown} ${math.mathScope}`} aria-label="笔记预览" onClick={click} dangerouslySetInnerHTML={{ __html: html }} />
    {dataBlocks.map((placeholder, index) => {
      const inlineBase = placeholder.dataset.vaultBase;
      if (inlineBase !== undefined) {
        if (!files) return null;
        return createPortal(<Suspense fallback={<p className={styles.empty}>正在打开 Base</p>}>
          <BasePreview folderId={folderId} path={path} files={files} source={inlineBase} onOpenRow={openRow}
            onNoteEdit={onNoteEdit} onMoveFile={onMoveBaseFile} />
        </Suspense>, placeholder, `base:${index}`);
      }
      return createPortal(<QueryPreview query={placeholder.dataset.vaultQuery ?? ''} />, placeholder, `query:${index}`);
    })}
    {embeds.map(({ placeholder, resolved }, index) => {
      const type = attachmentMimeType(resolved);
      const kind = type && mediaKindForMime(type);
      const label = placeholder.dataset.vaultLabel || fileName(resolved);
      const anchor = placeholder.dataset.vaultLocation || null;
      const open = () => onLink(vaultWikiTarget(resolved), anchor);
      const Icon = isBaseFile(resolved) ? Table2 : isCanvasFile(resolved) ? Workflow : type === 'application/pdf' ? FileText : BookOpen;
      const opener = <button type="button" className={reader.assetLabel} onClick={open}><Icon size={18} /><span>{label}</span></button>;
      const content = kind ? <AttachmentMedia key={resolved} folderId={folderId} path={resolved} kind={kind} title={label}
        inline onOpen={open} onTranscribe={onTranscribe} />
        : isBaseFile(resolved) && files ? <Suspense fallback={opener}>
          <BasePreview folderId={folderId} path={resolved} files={files} anchor={anchor} origin={path} label={placeholder.dataset.vaultLabel || undefined}
            onOpen={open} onOpenRow={openRow} onNoteEdit={onNoteEdit} onMoveFile={onMoveBaseFile} />
        </Suspense> : opener;
      return createPortal(content, placeholder, `${index}:${resolved}`);
    })}
  </>;
}
