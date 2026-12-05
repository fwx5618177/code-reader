import { useEffect, useState } from 'react';
import { attachmentMimeType, mediaKindForMime } from '@code-reader/reading-formats/attachments';
import type { CanvasNode } from '@code-reader/vault-views/canvas-document';
import { ArrowUpRight, ImageOff } from 'lucide-react';
import { NotePreview } from '../NotePreview';
import { mobileVault, type VaultEntry } from '../native-vault';
import { useAttachment } from '../use-attachment';
import { fileName, isMarkdown } from '../vault-paths';
import { safeCanvasUrl } from './canvas-state';
import styles from './MobileCanvas.module.scss';

export interface PreviewContext {
  folderId: string;
  canvasPath: string;
  paths: readonly string[];
  attachmentPaths: readonly string[];
  structuredPaths: readonly string[];
  files: ReadonlyMap<string, VaultEntry>;
  resolve: (path: string) => string | undefined;
  onOpen: (path: string, anchor?: string | null) => void;
  onReference: (origin: string, target: string, anchor: string | null) => void;
  onExternal: (url: string) => void;
}

export function canvasNodeLabel(node: CanvasNode): string {
  switch (node.type) {
    case 'text': return (node.text ?? '').trim().split(/\r?\n/, 1)[0]?.replace(/^#+\s+/, '') || '文本';
    case 'file': return node.file ? fileName(node.file) : '文件';
    case 'link': {
      const url = safeCanvasUrl(node.url ?? '');
      return url ? new URL(url).hostname : '网页';
    }
    case 'group': return node.label || '分组';
    default: return node.type || '扩展卡片';
  }
}

function assetKind(path: string) {
  const mime = attachmentMimeType(path);
  return mime && mediaKindForMime(mime);
}

function locationOf(node: CanvasNode): string | null {
  return node.subpath?.replace(/^#/, '') || null;
}

function MarkdownCard({ content, origin, context }: { content: string; origin: string; context: PreviewContext }) {
  return <div className={styles.markdown}>
    <NotePreview
      source={content}
      folderId={context.folderId}
      path={origin}
      heading={null}
      attachmentPaths={context.attachmentPaths}
      structuredPaths={context.structuredPaths}
      onLink={(target, heading) => context.onReference(origin, target, heading)}
      onExternal={(url) => { const safe = safeCanvasUrl(url); if (safe) context.onExternal(safe); }}
    />
  </div>;
}

function LocalImage({ folderId, path, mode }: { folderId: string; path: string; mode?: string }) {
  const result = useAttachment(folderId, path, true);
  const [failed, setFailed] = useState(false);
  if (result?.error || failed) return <span className={styles.previewMessage}><ImageOff size={14} /> 图片无法预览</span>;
  const uri = result?.asset?.url;
  if (!uri) return <span className={styles.previewMessage}>正在加载图片…</span>;
  if (mode === 'repeat') return <div className={styles.repeatedImage} style={{ backgroundImage: `url("${uri}")` }} />;
  return <img className={styles.previewImage} data-cover={mode === 'cover'} src={uri}
    alt={mode ? '' : fileName(path)} draggable={false} onError={() => setFailed(true)} />;
}

function FilePreview({ file, context }: { file: VaultEntry; context: PreviewContext }) {
  const { path, modified, size } = file;
  const { folderId } = context;
  const markdown = isMarkdown(path);
  const canRead = markdown || /\.(?:txt|text|tex|latex|ltx)$/i.test(path);
  const [loaded, setLoaded] = useState<{ content?: string; failed?: boolean }>();
  useEffect(() => {
    if (!canRead || size > 512 * 1024) return;
    let active = true;
    setLoaded(undefined);
    void mobileVault.read({ folderId, path }).then(
      ({ content }) => { if (active) setLoaded({ content: content.slice(0, 4800) }); },
      () => { if (active) setLoaded({ failed: true }); },
    );
    return () => { active = false; };
  }, [canRead, folderId, modified, path, size]);

  if (assetKind(path) === 'image') return <LocalImage folderId={folderId} path={path} />;
  if (!canRead || size > 512 * 1024) return null;
  if (loaded?.failed) return <p className={styles.previewMessage}>预览暂不可用</p>;
  if (loaded?.content === undefined) return <p className={styles.previewMessage}>正在加载预览…</p>;
  return markdown
    ? <MarkdownCard content={loaded.content} origin={path} context={context} />
    : <pre className={styles.plainPreview}>{loaded.content}</pre>;
}

export function CanvasPreview({ node, context, detailed }: { node: CanvasNode; context: PreviewContext; detailed: boolean }) {
  switch (node.type) {
    case 'text':
      return detailed && node.text ? <MarkdownCard content={node.text} origin={context.canvasPath} context={context} />
        : <p className={styles.previewMessage}>{node.text || '空白文本'}</p>;
    case 'file': {
      const path = node.file ? context.resolve(node.file) : undefined;
      const file = path ? context.files.get(path) : undefined;
      if (!path || !file) return <p className={styles.previewMessage}>{node.file ? `找不到文件 ${node.file}` : '尚未选择文件'}</p>;
      const location = locationOf(node);
      return <>
        <button type="button" className={styles.reference} onClick={() => context.onOpen(path, location)}>
          <span>{path}{location ? `#${location}` : ''}</span><ArrowUpRight size={15} aria-hidden="true" />
        </button>
        {detailed && <FilePreview key={`${path}:${file.modified}:${file.size}`} file={file} context={context} />}
      </>;
    }
    case 'link': {
      const url = safeCanvasUrl(node.url ?? '');
      return url ? <button type="button" className={styles.reference} onClick={() => context.onExternal(url)}>
        <span>{url}</span><ArrowUpRight size={15} aria-hidden="true" />
      </button> : <p className={styles.previewMessage}>需要 HTTP 或 HTTPS 地址</p>;
    }
    case 'group': {
      const path = node.background ? context.resolve(node.background) : undefined;
      return detailed && path && assetKind(path) === 'image' && <LocalImage path={path}
        folderId={context.folderId} mode={node.backgroundStyle || 'cover'} />;
    }
    default:
      return <p className={styles.previewMessage}>扩展卡片</p>;
  }
}
