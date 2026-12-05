import { attachmentMimeType } from '@code-reader/reading-formats/attachments';
import { base64, makeSha256 } from './bytes.js';
import type { VaultExchange, VaultSyncFiles } from './engine.js';
import { DEVICE_ID, isVaultSyncPath, isVaultSyncText, SyncBlobUnavailable, VaultPathOccupied,
  type VaultLocalFile, type VaultVersion } from './protocol.js';
import { vaultSyncFilter, type VaultSyncScope } from './scope.js';

export const historyPageSize = 25;
const previewLimit = 2 * 1024 * 1024;
const previewImages = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif']);

export interface HistoryCursor { clock: number; id: string }
export interface HistoryQuery {
  path?: string;
  search?: string;
  deleted?: boolean;
  before?: HistoryCursor;
}
export interface HistoryEntry extends HistoryCursor {
  path: string;
  deviceId: string;
  deleted: boolean;
}
export interface HistoryPage { entries: HistoryEntry[]; next: HistoryCursor | null }

type PreviewContent =
  | { kind: 'text'; text: string }
  | { kind: 'image'; mime: string; data: string }
  | { kind: 'file' }
  | { kind: 'large' };

export interface HistoryTicket { id: string; context: string; stamp: string | null }
export interface HistoryPreview { content: PreviewContent; ticket: HistoryTicket | null; path: string }

interface HistorySource {
  context: string;
  version(id: string): VaultVersion | undefined;
  localFile(path: string): VaultLocalFile | undefined;
  files: VaultSyncFiles;
  folder: VaultExchange;
  scope?: VaultSyncScope;
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && DEVICE_ID.test(value);
}

function validCursor(value: unknown): value is HistoryCursor {
  if (!value || typeof value !== 'object') return false;
  const { clock, id } = value as Partial<HistoryCursor>;
  return typeof clock === 'number' && Number.isSafeInteger(clock) && clock > 0 && validId(id);
}

export function parseHistoryQuery(input: unknown): HistoryQuery {
  if (input === undefined) return {};
  if (!input || typeof input !== 'object') throw new Error('无效的同步历史查询');
  const { path, search, deleted, before } = input as HistoryQuery;
  if (path !== undefined && (typeof path !== 'string' || path.length > 4096 || !isVaultSyncPath(path))) throw new Error('无效的文件路径');
  if (search !== undefined && (typeof search !== 'string' || search.length > 300)) throw new Error('搜索词过长');
  if (deleted !== undefined && typeof deleted !== 'boolean') throw new Error('无效的删除记录筛选');
  if (before !== undefined && !validCursor(before)) throw new Error('同步历史分页无效');
  return { path, search: search?.trim(), deleted, before };
}

export function historyPage(records: readonly VaultVersion[]): HistoryPage {
  const entries = records.slice(0, historyPageSize).map(({ id, path, deviceId, clock, hash }) =>
    ({ id, path, deviceId, clock, deleted: hash === null }));
  const last = entries.at(-1);
  return { entries, next: last && records.length > historyPageSize ? { id: last.id, clock: last.clock } : null };
}

export function historyFromVersions(records: Iterable<VaultVersion>, query: HistoryQuery): HistoryPage {
  const { path, search, deleted, before } = query;
  const matches = [...records].filter((entry) =>
    (!path || entry.path === path) && (!search || entry.path.includes(search)) &&
    (!deleted || entry.hash === null) &&
    (!before || entry.clock < before.clock || (entry.clock === before.clock && entry.id < before.id)));
  matches.sort((a, b) => b.clock - a.clock || (a.id === b.id ? 0 : a.id < b.id ? 1 : -1));
  return historyPage(matches);
}

function readableVersion(source: HistorySource, id: unknown) {
  const version = validId(id) ? source.version(id) : undefined;
  if (!version?.hash || !isVaultSyncPath(version.path)) throw new Error('找不到可恢复的同步版本');
  if (!vaultSyncFilter(source.scope)(version.path)) throw new Error('此文件已排除在本机同步范围之外');
  return { ...version, hash: version.hash };
}

async function readContent(source: HistorySource, path: string, hash: string): Promise<PreviewContent> {
  const isText = isVaultSyncText(path);
  const mime = attachmentMimeType(path);
  if (!isText && (!mime || !previewImages.has(mime))) {
    if (!await source.folder.hasBlob(hash)) throw new SyncBlobUnavailable(hash, null);
    return { kind: 'file' };
  }
  const parts: Uint8Array[] = [];
  let length = 0;
  for await (const part of source.folder.readBlobStream(hash)) {
    length += part.byteLength;
    if (length > previewLimit) return { kind: 'large' };
    parts.push(part);
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.byteLength;
  }
  if (mime && !isText) return { kind: 'image', mime, data: base64(bytes) };
  try {
    return { kind: 'text', text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) };
  } catch {
    return { kind: 'file' };
  }
}

export async function previewVaultHistory(source: HistorySource, id: unknown): Promise<HistoryPreview> {
  const version = readableVersion(source, id);
  let ticket: HistoryTicket | null;
  try {
    const stamp = await source.files.byteStamp(version.path);
    ticket = stamp !== null && !await source.files.hasExactPath(version.path) ? null : { id: version.id, context: source.context, stamp };
  } catch (error) {
    if (!(error instanceof VaultPathOccupied)) throw error;
    ticket = null;
  }
  return { path: version.path, content: await readContent(source, version.path, version.hash), ticket };
}

export async function restoreVaultHistory(source: HistorySource, input: unknown): Promise<boolean> {
  if (!input || typeof input !== 'object') throw new Error('请先预览要恢复的版本');
  const { id, context, stamp } = input as Partial<HistoryTicket>;
  if (context !== source.context || !validId(id) || (stamp !== null && (typeof stamp !== 'string' || stamp.length > 512))) {
    throw new Error('知识库连接已变化，请重新预览');
  }
  const version = readableVersion(source, id);
  const current = await source.files.byteStamp(version.path);
  if (current !== stamp || (current !== null && !await source.files.hasExactPath(version.path))) {
    throw new Error('文件已变化，请重新预览后恢复');
  }
  let currentHash: string | null = null;
  if (current !== null) {
    const digest = makeSha256();
    for await (const part of source.files.readBytes(version.path, current)) digest.update(part);
    currentHash = digest.hex();
  }
  const local = source.localFile(version.path);
  if (!local || local.pending || local.hash !== currentHash) throw new Error('请先同步当前改动，再恢复历史版本');
  if (version.hash === currentHash) return false;
  // 写入使用磁盘修订号。下一次同步会把恢复后的内容作为本机的新改动提交。
  await source.files.writeBytes(version.path, source.folder.readBlobStream(version.hash), current);
  return true;
}
