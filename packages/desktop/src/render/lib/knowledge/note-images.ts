import { NOTE_IMAGE_DIRECTORY, NOTE_IMAGE_ID, noteImageFormat } from '../../../shared/note-images';
import type { KnowledgeItem } from '../../types/knowledge';
import { workspaceService } from '../../services/workspaceService';

const imageIds = new WeakMap<File, string>();

export function isImageFile(file: File): boolean {
  return file.type.startsWith('image/') || Boolean(noteImageFormat(file.name, file.type));
}

export function imageFilesOf(transfer: DataTransfer): File[] {
  const files = Array.from(transfer.files ?? []).filter(isImageFile);
  if (files.length) return files;
  return Array.from(transfer.items ?? []).flatMap(item => {
    const file = item.kind === 'file' ? item.getAsFile() : null;
    return file && isImageFile(file) ? [file] : [];
  });
}

export function isInlineNoteImage(item: KnowledgeItem): boolean {
  if (item.type !== 'image') return false;
  if (item.metadata?.inlineImage === true) return true;
  const prefix = `${NOTE_IMAGE_DIRECTORY}/cr-`;
  const path = item.relativeFilePath;
  return !!path && path.startsWith(prefix) && NOTE_IMAGE_ID.test(path.slice(prefix.length, prefix.length + 36));
}

export function imageEmbeds(targets: readonly string[]): string {
  return targets.map(target => `![[${target}]]`).join('\n\n');
}

export function appendImageEmbeds(content: string, targets: readonly string[]): string {
  if (!targets.length) return content;
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const separator = !content || content.endsWith(eol + eol) ? '' : content.endsWith(eol) ? eol : eol + eol;
  return content + separator + imageEmbeds(targets).replace(/\n/g, eol) + eol;
}

export async function importNoteImages(files: readonly File[], workspaceId?: string): Promise<string[]> {
  const scope = workspaceId ?? (await workspaceService.getCurrent()).id;
  const payload = await Promise.all(files.map(async file => {
    let id = imageIds.get(file);
    if (!id) {
      id = crypto.randomUUID();
      imageIds.set(file, id);
    }
    return { id, name: file.name, mime: file.type, bytes: new Uint8Array(await file.arrayBuffer()) };
  }));
  return window.electron.workspace.saveNoteImages(scope, payload);
}
