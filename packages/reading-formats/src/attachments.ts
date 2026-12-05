const ATTACHMENT_MIME_TYPES: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
  avif: 'image/avif',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
  mkv: 'video/x-matroska',
  ogv: 'video/ogg',
  mpeg: 'video/mpeg',
  mp3: 'audio/mpeg',
  mpga: 'audio/mpeg',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/ogg',
  flac: 'audio/flac',
  pdf: 'application/pdf',
  epub: 'application/epub+zip',
};

export type MediaKind = 'image' | 'audio' | 'video';

export function attachmentMimeType(path: string): string | undefined {
  const extension = /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase();
  return extension ? ATTACHMENT_MIME_TYPES[extension] : undefined;
}

export function mediaKindForMime(mimeType: string): MediaKind | undefined {
  const kind = mimeType.split('/')[0];
  if (kind === 'image' || kind === 'audio' || kind === 'video') return kind;
  return undefined;
}
