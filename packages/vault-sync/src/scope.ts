import { attachmentMimeType, mediaKindForMime } from '@code-reader/reading-formats/attachments';

export const vaultSyncAttachmentKinds = ['image', 'audio', 'video', 'pdf', 'epub'] as const;
export type VaultSyncAttachmentKind = typeof vaultSyncAttachmentKinds[number];

export const vaultSyncAttachmentLabels: Readonly<Record<VaultSyncAttachmentKind, string>> = {
  image: '图片', audio: '音频', video: '视频', pdf: 'PDF', epub: 'EPUB',
};

export interface VaultSyncScope {
  excludedFolders: readonly string[];
  excludedAttachments: readonly VaultSyncAttachmentKind[];
}

export const defaultVaultSyncScope: VaultSyncScope = Object.freeze({
  excludedFolders: Object.freeze([]), excludedAttachments: Object.freeze([]),
});

function fold(path: string): string {
  return path.normalize('NFC').toLowerCase();
}

export function parseVaultSyncScope(value: unknown): VaultSyncScope {
  if (value === undefined) return defaultVaultSyncScope;
  if (!value || typeof value !== 'object' || Array.isArray(value) || !('excludedFolders' in value) ||
      !('excludedAttachments' in value) || !Array.isArray(value.excludedFolders) || !Array.isArray(value.excludedAttachments)) {
    throw new Error('同步范围设置无效');
  }
  const folders = new Map<string, string>();
  for (const raw of value.excludedFolders) {
    if (typeof raw !== 'string') throw new Error('请填写知识库内的相对目录');
    if (!raw.trim()) continue;
    const path = raw.replace(/\\/gu, '/').replace(/\/+$/u, '').normalize('NFC');
    if (/^[a-z]:/iu.test(path) || /[\u0000-\u001f\u007f]/u.test(path) ||
        path.split('/').some((part) => !part || part.startsWith('.'))) {
      throw new Error(`「${raw}」不是知识库内的相对目录`);
    }
    const key = fold(path);
    if (!folders.has(key)) folders.set(key, path);
  }
  const excludedAttachments = new Set<VaultSyncAttachmentKind>();
  for (const kind of value.excludedAttachments) {
    const supported = vaultSyncAttachmentKinds.find((candidate) => candidate === kind);
    if (!supported) throw new Error('同步范围中含有未支持的附件类型');
    excludedAttachments.add(supported);
  }
  return { excludedFolders: [...folders.values()], excludedAttachments: vaultSyncAttachmentKinds.filter((kind) => excludedAttachments.has(kind)) };
}

function attachmentKind(path: string): VaultSyncAttachmentKind | undefined {
  const mime = attachmentMimeType(path);
  if (mime === 'application/pdf') return 'pdf';
  if (mime === 'application/epub+zip') return 'epub';
  return mime ? mediaKindForMime(mime) : undefined;
}

export function vaultSyncFilter(input?: VaultSyncScope): (path: string) => boolean {
  const scope = parseVaultSyncScope(input);
  const folders = new Set(scope.excludedFolders.map(fold));
  const attachments = new Set(scope.excludedAttachments);
  if (!folders.size && !attachments.size) return () => true;
  return (path) => {
    if (folders.size) {
      const normalized = fold(path);
      for (let end = normalized.lastIndexOf('/'); end > 0; end = normalized.lastIndexOf('/', end - 1)) {
        if (folders.has(normalized.slice(0, end))) return false;
      }
    }
    const kind = attachments.size ? attachmentKind(path) : undefined;
    return !kind || !attachments.has(kind);
  };
}
