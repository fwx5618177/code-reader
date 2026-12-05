import { attachmentMimeType } from '@code-reader/reading-formats/attachments';
import { createFileLinkResolver, createNoteLinkResolver, decodeVaultAddress, fileName, resolveFileLink } from './vault-paths';

const attachmentExtension = (path: string): string => attachmentMimeType(path) ? path.slice(path.lastIndexOf('.')) : '';

export function createVaultFileResolver(files: readonly string[]) {
  const notes = createNoteLinkResolver(files.filter((path) => !attachmentMimeType(path)));
  const attachments = createFileLinkResolver(files.filter((path) => attachmentMimeType(path)), attachmentExtension);
  return (target: string, origin: string) => attachmentMimeType(decodeVaultAddress(target))
    ? attachments(target, origin) ?? notes(target, origin)
    : notes(target, origin) ?? attachments(target, origin);
}

export function resolveAttachmentLink(target: string, origin: string, files: readonly string[]): string | undefined {
  if (!target) return undefined;
  return resolveFileLink(target, origin, files.filter((file) => attachmentMimeType(file)), attachmentExtension);
}

/** 摘录用库根引用，保留文件名中的分隔符及可选的阅读位置。 */
export function makeExcerpt(path: string, text: string, location: string): string {
  const target = path.replace(/[%#[\]|]/g, (character) => encodeURIComponent(character));
  const name = fileName(path);
  const alias = /[[\]|]/.test(name) ? '' : `|${name}`;
  const body = text.trim().split(/\r\n?|\n/).map((line) => line ? `> ${line}` : '>').join('\n');
  return `# 摘录\n\n来源 [[/${target}${location ? `#${location}` : ''}${alias}]]\n\n${body}\n`;
}
