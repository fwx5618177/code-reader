import { bookmarkLabel, parseBookmarkRecords, readBookmarks, updateBookmarks, type Bookmark } from '@code-reader/vault-views/bookmarks';
import { base64, fromBinary, oneChunk, toBinary, unbase64 } from './bytes.js';
import type { SyncHubBookmarks } from './hub.js';
import { BOOKMARKS_PAYLOAD_LIMIT, ENCRYPTION_HEADER_BYTES } from './protocol.js';
import { deriveSyncKey, openEncryptedStream, sealStream, systemRandom } from './vault-crypto.js';

const magic = 'BKM1';
const envelope = 20;
const headerEnd = envelope + ENCRYPTION_HEADER_BYTES;
const encoder = new TextEncoder();

export type BookmarkConflictChoice = 'local' | 'remote';
export interface BookmarkBinding { endpoint: string; vaultId: string; account: string }
export interface BookmarkRemote extends BookmarkBinding, SyncHubBookmarks {}
export interface BookmarkSyncResult { account: string; conflicts: string[]; count?: number }
export interface BookmarkTransport {
  read(): Promise<BookmarkRemote>;
  write(binding: BookmarkBinding, revision: string | null, payload: string): Promise<SyncHubBookmarks | null>;
}

function portable(item: Bookmark): Bookmark {
  const { target: original } = item;
  const { kind, value } = original;
  const target = kind === 'file' ? { kind, value, anchor: original.anchor } : kind === 'graph' ? { kind, value: '' as const } : { kind, value };
  return { id: item.id, label: item.label, group: item.group, target };
}

function same(left: unknown, right: unknown): boolean { return JSON.stringify(left) === JSON.stringify(right); }

/** 以共同快照逐条判断新增、修改和删除，同步顺序只比较双方都保留的旧书签。 */
export function mergeBookmarkProfiles(local: Bookmark[], remote: Bookmark[], previous: Bookmark[], choice?: BookmarkConflictChoice) {
  const byId = (items: Bookmark[]) => new Map(items.map((item) => [item.id, item]));
  const here = byId(local);
  const there = byId(remote);
  const baseline = byId(previous);
  const selected = new Map<string, Bookmark>();
  const conflicts: string[] = [];
  for (const id of new Set([...here.keys(), ...there.keys()])) {
    const a = here.get(id);
    const b = there.get(id);
    const old = baseline.get(id);
    let next: Bookmark | undefined;
    if (same(a, b) || same(b, old)) next = a;
    else if (same(a, old)) next = b;
    else if (choice) next = choice === 'local' ? a : b;
    else {
      const item = a ?? b!;
      conflicts.push(item.label || bookmarkLabel(item.target));
    }
    if (next) selected.set(id, next);
  }
  const common = (items: Bookmark[]) => items.flatMap(({ id }) =>
    baseline.has(id) && here.has(id) && there.has(id) && selected.has(id) ? [id] : []);
  const baseOrder = common(previous);
  const localOrder = common(local);
  const remoteOrder = common(remote);
  const movedHere = !same(baseOrder, localOrder);
  const movedThere = !same(baseOrder, remoteOrder);
  if (movedHere && movedThere && !same(localOrder, remoteOrder) && !choice) conflicts.push('书签顺序');
  const localFirst = remote.length === 0 || (movedHere && (!movedThere || choice === 'local'));
  const ordered = localFirst ? [...local, ...remote] : [...remote, ...local];
  const bookmarks = Array.from(new Set(ordered.map(({ id }) => id))).flatMap((id) => {
    const item = selected.get(id);
    return item ? [item] : [];
  });
  return { bookmarks, conflicts };
}

function validatePassphrase(passphrase: string) {
  if (passphrase.trim().length < 12 || passphrase.length > 256) throw new Error('书签加密口令需要 12 至 256 个字符');
}

function keyFor(passphrase: string, salt: Uint8Array) {
  return deriveSyncKey(passphrase, { algorithm: 'scrypt', salt: base64(salt), N: 1 << 15, r: 8, p: 1 });
}

export async function sealBookmarkProfile(account: string, vaultId: string, passphrase: string, bookmarks: Bookmark[]): Promise<string> {
  validatePassphrase(passphrase);
  if (parseBookmarkRecords(bookmarks).length !== bookmarks.length) throw new Error('书签数量或格式超出同步范围');
  const plain = encoder.encode(JSON.stringify({ version: 1, account, vaultId, bookmarks: bookmarks.map(portable) }));
  if (Math.ceil((headerEnd + plain.length) / 3) * 4 > BOOKMARKS_PAYLOAD_LIMIT) throw new Error('书签档案过大');
  const bytes = new Uint8Array(headerEnd + plain.length);
  const salt = systemRandom(16);
  bytes.set(fromBinary(magic));
  bytes.set(salt, 4);
  const key = await keyFor(passphrase, salt);
  try {
    await sealStream(key, oneChunk(plain), async (chunk, offset) => { bytes.set(chunk, envelope + offset); });
    return base64(bytes);
  } finally { key.fill(0); plain.fill(0); }
}

export async function openBookmarkProfile(account: string, vaultId: string, passphrase: string, payload: string): Promise<Bookmark[]> {
  validatePassphrase(passphrase);
  if (payload.length > BOOKMARKS_PAYLOAD_LIMIT || payload.length < 72 || payload.length % 4 !== 0) throw new Error('书签档案格式无效');
  const bytes = unbase64(payload);
  if (toBinary(bytes.subarray(0, 4)) !== magic || base64(bytes) !== payload) throw new Error('书签档案格式无效');
  const key = await keyFor(passphrase, bytes.subarray(4, envelope));
  let text = '';
  const stream = new TextDecoder('utf-8', { fatal: true });
  try {
    for await (const chunk of openEncryptedStream(key, bytes.subarray(envelope, headerEnd), oneChunk(bytes.subarray(headerEnd)))) {
      text += stream.decode(chunk, { stream: true });
    }
    text += stream.decode();
  } catch { throw new Error('书签档案解密失败，请检查加密口令'); }
  finally { key.fill(0); }
  const record = JSON.parse(text) as { version?: unknown; account?: unknown; vaultId?: unknown; bookmarks?: unknown } | null;
  if (record?.version !== 1 || record.account !== account || record.vaultId !== vaultId || !Array.isArray(record.bookmarks)) {
    throw new Error('书签档案与当前账号或知识库不匹配');
  }
  const bookmarks = parseBookmarkRecords(record.bookmarks);
  if (record.bookmarks.length !== bookmarks.length) throw new Error('书签档案格式无效');
  return bookmarks.map(portable);
}

function retainLocalIdentities(merged: Bookmark[], current: Bookmark[]): Bookmark[] {
  const identities = new Map(current.map(({ id, target }) => [id, target]));
  return merged.map((item) => {
    const target = identities.get(item.id);
    if ((item.target.kind === 'file' || item.target.kind === 'folder') && target?.kind === item.target.kind && target.value === item.target.value &&
        target.identity) return { ...item, target: { ...item.target, identity: target.identity } };
    return item;
  });
}

/** 用远端版本号提交；待网络返回期间本机有新操作时，不覆盖它的书签。 */
export async function synchronizeBookmarkShelf(scope: string, passphrase: string, transport: BookmarkTransport,
  choice?: BookmarkConflictChoice): Promise<BookmarkSyncResult> {
  validatePassphrase(passphrase);
  for (let attempt = 0; attempt < 3; attempt++) {
    const now = readBookmarks(scope).map(portable);
    const remote = await transport.read();
    const { account, endpoint, vaultId, profile } = remote;
    const baselineKey = 'code-reader:bookmark-sync:' + JSON.stringify([scope, endpoint, account, vaultId]);
    const saved = localStorage.getItem(baselineKey);
    let previous: Bookmark[];
    try {
      const raw: unknown = saved ? JSON.parse(saved) : [];
      previous = parseBookmarkRecords(raw);
      if (!Array.isArray(raw) || raw.length !== previous.length) throw new Error('书签记录无效');
    }
    catch { throw new Error('无法读取本机书签同步记录'); }
    const theirs = profile ? await openBookmarkProfile(account, vaultId, passphrase, profile.payload) : [];
    if (!same(readBookmarks(scope).map(portable), now)) continue;
    const { bookmarks, conflicts } = mergeBookmarkProfiles(now, theirs, previous, choice);
    if (conflicts.length) return { account, conflicts };
    if (!same(bookmarks, theirs)) {
      const ciphertext = await sealBookmarkProfile(account, vaultId, passphrase, bookmarks);
      if (!same(readBookmarks(scope).map(portable), now)) continue;
      const written = await transport.write({ endpoint, vaultId, account }, profile?.revision ?? null, ciphertext);
      if (!written) continue;
      if (written.account !== account) throw new Error('同步账号已切换，请重新打开书签');
      if (!same(readBookmarks(scope).map(portable), now)) {
        localStorage.setItem(baselineKey, JSON.stringify(now));
        continue;
      }
    }
    if (!same(now, bookmarks)) updateBookmarks(scope, (current) => retainLocalIdentities(bookmarks, current));
    localStorage.setItem(baselineKey, JSON.stringify(bookmarks));
    return { account, count: bookmarks.length, conflicts: [] };
  }
  throw new Error('书签在同步期间发生变化，请重试');
}
