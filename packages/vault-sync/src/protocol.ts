import { attachmentMimeType } from '@code-reader/reading-formats/attachments';
import { DOCUMENT_EXTENSIONS } from '@code-reader/reading-formats/document-extensions';

export const VAULT_SYNC_FORMAT = 2;
export const DEVICE_ID = /^[0-9a-f-]{36}$/;
export const BLOB_HASH = /^[0-9a-f]{64}$/;
export const ENCRYPTION_MAGIC = 'CRS1';
export const ENCRYPTION_IV_BYTES = 12;
export const ENCRYPTION_TAG_BYTES = 16;
export const AUTH_TAG_OFFSET = ENCRYPTION_MAGIC.length + ENCRYPTION_IV_BYTES;
export const ENCRYPTION_HEADER_BYTES = AUTH_TAG_OFFSET + ENCRYPTION_TAG_BYTES;
export const PASSPHRASE_CHECK = 'code-reader-sync-passphrase-check';
export const PREFERENCES_PAYLOAD_LIMIT = 48 * 1024;
export const BOOKMARKS_PAYLOAD_LIMIT = 512 * 1024;
const textExtensions = new Set(Object.values(DOCUMENT_EXTENSIONS).flat());

export interface KdfParams {
  algorithm: 'scrypt';
  salt: string;
  N: number;
  r: number;
  p: number;
}

export interface EncryptionInfo {
  kdf: KdfParams;
  check: string;
}

export function encryptionIdentity(encryption: EncryptionInfo | null): string {
  if (!encryption) return 'plain';
  const { check, kdf: { algorithm, salt, N, r, p } } = encryption;
  return JSON.stringify([algorithm, salt, N, r, p, check]);
}

export interface SyncFolderInfo {
  format: number;
  kind?: 'vault';
  id: string;
  createdAt: string;
  encryption: EncryptionInfo | null;
}

export interface DeviceInfo {
  deviceId: string;
  name: string;
  lastSeq: number;
  updatedAt: string;
}

export interface Changeset<RecordType> {
  format: number;
  deviceId: string;
  seq: number;
  createdAt: string;
  records: RecordType[];
}

export interface VaultVersion {
  id: string;
  path: string;
  hash: string | null;
  clock: number;
  deviceId: string;
  parents?: string[];
}

export interface VaultRecord extends VaultVersion {
  parents: string[];
  merged?: true;
}

export interface VaultFileVersion {
  hash: string | null;
  parents: string[];
}

export interface VaultLocalFile extends VaultFileVersion {
  pending: VaultFileVersion | null;
  republish?: true;
}

export class VaultFileChanged extends Error {
  constructor(occupied = false) {
    super(occupied ? '文件夹内已有同名文件' : '文件已被外部修改或移除');
  }
}

export class VaultPathOccupied extends Error {}

export class SyncBlobUnavailable extends Error {
  constructor(readonly hash: string, cause: unknown) {
    super('同步文件尚未完整到达，或无法通过内容校验', { cause });
  }
}

export class SyncChangesetUnavailable extends Error {
  constructor(message: string, cause: unknown) { super(message, { cause }); }
}

export function changesetName(seq: number): string {
  return `${String(seq).padStart(9, '0')}.json`;
}

export function sequencesAfter(names: readonly string[], after: number): number[] {
  return names.flatMap((name) => {
    const seq = Number(/^(\d{9,16})\.json$/.exec(name)?.[1]);
    return Number.isSafeInteger(seq) && seq > after && changesetName(seq) === name ? [seq] : [];
  }).sort((a, b) => a - b);
}

export function isVaultSyncPath(path: string): boolean {
  return path.split('/').every((part) => !!part && !part.startsWith('.') && !/[\\\u0000]/.test(part)) &&
    (textExtensions.has(path.slice(path.lastIndexOf('.')).toLowerCase()) || Boolean(attachmentMimeType(path)));
}

export function isVaultSyncText(path: string): boolean {
  return textExtensions.has(path.slice(path.lastIndexOf('.')).toLowerCase());
}

export function isDeviceInfo(value: unknown, id: string): value is DeviceInfo {
  if (!value || typeof value !== 'object') return false;
  const info = value as Partial<DeviceInfo>;
  return info.deviceId === id && typeof info.name === 'string' && typeof info.updatedAt === 'string' &&
    typeof info.lastSeq === 'number' && Number.isSafeInteger(info.lastSeq) && info.lastSeq >= 0;
}

export function isChangeset(value: unknown, id: string, seq: number): value is Changeset<unknown> {
  if (!value || typeof value !== 'object') return false;
  const batch = value as Partial<Changeset<unknown>>;
  return batch.deviceId === id && batch.seq === seq && Array.isArray(batch.records);
}
