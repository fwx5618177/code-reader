import { useEffect, useRef, useState } from 'react';
import { AudioLines, Captions, Expand, Image, Play, Video } from 'lucide-react';
import type { MediaKind } from '@code-reader/reading-formats/attachments';
import { canTranscribeAttachment } from './transcription';
import { useAttachment } from './use-attachment';
import { fileName } from './vault-paths';
import styles from './Reader.module.scss';

interface Props {
  folderId: string;
  path: string;
  kind: MediaKind;
  title?: string;
  inline?: boolean;
  onOpen?: () => void;
  onTranscribe?: (path: string) => void;
}

export default function AttachmentMedia({ folderId, path, kind, title, inline = false, onOpen, onTranscribe }: Props) {
  const label = title || fileName(path);
  const holder = useRef<HTMLElement | null>(null);
  const [requested, setRequested] = useState(!inline);
  const [failed, setFailed] = useState(false);
  const result = useAttachment(folderId, path, requested);
  useEffect(() => {
    if (requested || kind !== 'image' || !holder.current) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry?.isIntersecting) setRequested(true);
    }, { rootMargin: '160px' });
    observer.observe(holder.current);
    return () => observer.disconnect();
  }, [kind, requested]);
  const Icon = kind === 'image' ? Image : kind === 'audio' ? AudioLines : Video;
  const Container = inline ? 'span' : 'div';
  return <Container ref={(element: HTMLElement | null) => { holder.current = element; }} className={inline ? styles.inlineMedia : styles.mediaPage}>
    {result?.asset && !failed && (kind === 'image'
      ? <img src={result.asset.url} alt={label} onError={() => setFailed(true)} />
      : kind === 'audio'
        ? <audio aria-label={label} controls preload="metadata" src={result.asset.url} onError={() => setFailed(true)} />
        : <video aria-label={label} controls playsInline preload="metadata" src={result.asset.url} onError={() => setFailed(true)} />)}
    {result?.error || failed ? <p role="status" className={styles.mediaStatus}>{result?.error ?? '当前设备无法播放此文件'}</p> : null}
    {!result && requested && <div className={styles.assetLabel}><Icon size={18} /> <span>正在打开 {label}</span></div>}
    {!requested && kind !== 'image' && <button type="button" className={styles.assetLabel} onClick={() => setRequested(true)}>
      <Play size={17} /> <span>{label}</span>
    </button>}
    {inline && onOpen && <button className={styles.openMedia} type="button" onClick={onOpen} aria-label={`打开 ${label}`}><Expand size={16} /></button>}
    {onTranscribe && canTranscribeAttachment(path) && <button type="button" className={styles.transcribe}
      onClick={() => onTranscribe(path)}><Captions size={16} aria-hidden="true" />转写录音</button>}
  </Container>;
}
