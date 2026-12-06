import { attachmentMimeType } from '@code-reader/reading-formats/attachments';

export const NOTE_IMAGE_DIRECTORY = 'code-reader-attachments';
export const NOTE_IMAGE_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

const IMAGE_EXTENSIONS = new Map([
  ['image/png', 'png'],
  ['image/jpeg', 'jpg'],
  ['image/gif', 'gif'],
  ['image/webp', 'webp'],
  ['image/bmp', 'bmp'],
  ['image/svg+xml', 'svg'],
  ['image/avif', 'avif'],
]);

export function noteImageFormat(name: string, mime: string): { extension: string; mime: string } | undefined {
  const detected = IMAGE_EXTENSIONS.has(mime) ? mime : attachmentMimeType(name);
  const extension = detected && IMAGE_EXTENSIONS.get(detected);
  return detected && extension ? { extension, mime: detected } : undefined;
}

export interface NoteImageInput {
  id: string;
  name: string;
  mime: string;
  bytes: Uint8Array;
}
