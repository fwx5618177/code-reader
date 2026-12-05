import { lazy, Suspense } from 'react';
import { attachmentMimeType, mediaKindForMime } from '@code-reader/reading-formats/attachments';
import AttachmentMedia from './AttachmentMedia';
import { useAttachment } from './use-attachment';
import { readerPositionKey } from './reader-position';
import styles from './Reader.module.scss';

const PdfAttachment = lazy(() => import('./PdfAttachment'));
const EpubAttachment = lazy(() => import('./EpubAttachment'));

function Book({ folderId, path, epub, anchor, excerpt }: {
  folderId: string; path: string; epub: boolean; anchor: string | null; excerpt: (text: string, location: string) => void;
}) {
  const result = useAttachment(folderId, path, true);
  if (!result?.asset) return <p className={styles.mediaStatus} role="status">{result?.error || '正在读取原目录文件'}</p>;
  const Reader = epub ? EpubAttachment : PdfAttachment;
  const positionKey = readerPositionKey(folderId, path);
  return <Suspense fallback={<p className={styles.mediaStatus}>正在打开阅读器</p>}>
    <Reader asset={result.asset} positionKey={positionKey} anchor={anchor} excerpt={excerpt} />
  </Suspense>;
}

export default function AttachmentReader({ folderId, path, anchor, excerpt, onTranscribe }: {
  folderId: string; path: string; anchor: string | null; excerpt: (text: string, location: string) => void;
  onTranscribe?: (path: string) => void;
}) {
  const type = attachmentMimeType(path);
  const media = type && mediaKindForMime(type);
  if (media) return <AttachmentMedia folderId={folderId} path={path} kind={media} onTranscribe={onTranscribe} />;
  if (type === 'application/pdf' || type === 'application/epub+zip') {
    return <Book folderId={folderId} path={path} anchor={anchor} epub={type === 'application/epub+zip'} excerpt={excerpt} />;
  }
  return <p className={styles.mediaStatus} role="status">无法打开此附件</p>;
}
