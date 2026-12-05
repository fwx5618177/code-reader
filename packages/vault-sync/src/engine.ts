import {
  BLOB_HASH, DEVICE_ID, SyncBlobUnavailable, SyncChangesetUnavailable, VAULT_SYNC_FORMAT, VaultFileChanged, VaultPathOccupied,
  isVaultSyncPath, type Changeset, type DeviceInfo, type VaultFileVersion, type VaultLocalFile, type VaultRecord, type VaultVersion,
} from './protocol.js';
import { commonMarkdownBase, mergeMarkdown } from './markdown-merge.js';
import { oneChunk } from './bytes.js';
import { vaultSyncFilter, type VaultSyncScope } from './scope.js';

type Awaitable<T> = T | Promise<T>;

export interface VaultSyncFiles {
  list(): Awaitable<readonly { path: string; stamp: string }[]>;
  byteStamp(path: string): Awaitable<string | null>;
  hasExactPath(path: string): Awaitable<boolean>;
  readBytes(path: string, expected: string): AsyncIterable<Uint8Array>;
  writeBytes(path: string, bytes: AsyncIterable<Uint8Array>, expected: string | null): Promise<void>;
  trashBytes(path: string, expected: string): Awaitable<void>;
}

export interface VaultSyncState {
  files(): Map<string, VaultLocalFile>;
  heads(): VaultVersion[];
  version(id: string): VaultVersion | undefined;
  hasContent(path: string, hash: string): boolean;
  lastClock(): number;
  cursor(device: string): number;
  applied(path: string, next: VaultFileVersion): Awaitable<void>;
  writeIntent(path: string, next: VaultFileVersion): Awaitable<void>;
  clearIntent(path: string): Awaitable<void>;
  accept(device: string, sequence: number, records: readonly VaultRecord[], fromHere: boolean): Awaitable<void>;
}

export interface VaultExchange {
  readDevice(device: string): Promise<DeviceInfo | null>;
  writeDevice(info: DeviceInfo): Promise<void>;
  listDevices(): Promise<DeviceInfo[]>;
  listChangesets(device: string, after: number): Promise<number[]>;
  readChangeset(device: string, sequence: number): Promise<Changeset<unknown>>;
  writeChangeset(changeset: Changeset<VaultRecord>): Promise<void>;
  hasBlob(hash: string): Awaitable<boolean>;
  readBlobStream(hash: string): AsyncIterable<Uint8Array>;
  writeBlobStream(hash: string, bytes: AsyncIterable<Uint8Array>): Promise<void>;
  requestBlob(device: string, hash: string): Promise<void>;
  clearBlobRequest(device: string, hash: string): Promise<void>;
  blobRequests(device: string): Promise<string[]>;
}

export interface VaultDigest {
  update(bytes: Uint8Array): void;
  hex(): string;
}

interface VaultSyncContext {
  files: VaultSyncFiles;
  store: VaultSyncState;
  folder: VaultExchange;
  deviceId: string;
  deviceName: string;
  prepareLocal?(): Awaitable<void>;
  sha256(): VaultDigest;
  uuid(): string;
  scope?: VaultSyncScope;
}

export interface VaultSyncResult {
  exported: number;
  applied: number;
  conflicts: number;
  merged: number;
  deferred: number;
  blockedPaths: string[];
  devices: DeviceInfo[];
}

interface ScannedFile {
  hash: string;
  stamp: string;
}

const digestCache = new WeakMap<VaultSyncFiles, Map<string, ScannedFile>>();

function isRecord(value: unknown, device: string): value is VaultRecord {
  if (!value || typeof value !== 'object') return false;
  const record = value as Partial<VaultRecord>;
  return record.deviceId === device && typeof record.id === 'string' && DEVICE_ID.test(record.id) &&
    typeof record.path === 'string' && isVaultSyncPath(record.path) &&
    (record.hash === null || (typeof record.hash === 'string' && BLOB_HASH.test(record.hash))) &&
    typeof record.clock === 'number' && Number.isSafeInteger(record.clock) && record.clock > 0 &&
    Array.isArray(record.parents) && record.parents.every((id) => typeof id === 'string' && DEVICE_ID.test(id) && id !== record.id) &&
    (record.merged === undefined || (record.merged === true && !!record.hash && new Set(record.parents).size >= 2));
}

async function scanFile(ctx: VaultSyncContext, path: string, stamp: string): Promise<ScannedFile> {
  const digest = ctx.sha256();
  for await (const chunk of ctx.files.readBytes(path, stamp)) digest.update(chunk);
  return { stamp, hash: digest.hex() };
}

async function scan(ctx: VaultSyncContext, includes: (path: string) => boolean): Promise<{ scanned: Map<string, ScannedFile>; changed: Set<string> }> {
  const { files } = ctx;
  const previous = digestCache.get(files);
  const scanned = new Map<string, ScannedFile>();
  const changed = new Set<string>();
  for (const { path, stamp } of await files.list()) {
    if (!includes(path)) continue;
    const known = previous?.get(path);
    try {
      scanned.set(path, known?.stamp === stamp ? known : await scanFile(ctx, path, stamp));
    } catch (error) {
      if (!(error instanceof VaultFileChanged || error instanceof VaultPathOccupied)) throw error;
      changed.add(path);
    }
  }
  digestCache.set(files, scanned);
  return { scanned, changed };
}

/** 网盘可能先传到设备清单、子版本或附件索引。等前序和附件齐全才接收对应批次。 */
async function receive(ctx: VaultSyncContext, devices: readonly DeviceInfo[], includes: (path: string) => boolean): Promise<number> {
  const { store, folder } = ctx;
  const queues = await Promise.all(devices.map(async (device) => {
    const cursor = store.cursor(device.deviceId);
    const sequences = await folder.listChangesets(device.deviceId, cursor);
    return { device, sequences, cursor, index: 0, unavailable: false };
  }));
  const waiting = new Map<string, VaultRecord[]>();
  let progressed: boolean;
  do {
    progressed = false;
    for (const queue of queues) {
      const id = queue.device.deviceId;
      while (!queue.unavailable && queue.sequences[queue.index] === queue.cursor + 1) {
        const seq = queue.cursor + 1;
        let records = waiting.get(id);
        if (!records) {
          let batch;
          try {
            batch = await folder.readChangeset(id, seq);
          } catch (error) {
            if (!(error instanceof SyncChangesetUnavailable)) throw error;
            queue.unavailable = true;
            break;
          }
          if (batch.format !== VAULT_SYNC_FORMAT || !batch.records.every((record): record is VaultRecord => isRecord(record, id)) ||
              new Set(batch.records.map((record) => record.id)).size !== batch.records.length ||
              new Set(batch.records.map((record) => record.path)).size !== batch.records.length) {
            throw new Error('文件夹同步变更格式无效');
          }
          records = batch.records;
        }
        let missing: string | undefined;
        // 版本链始终保留，重新纳入时可直接使用最新的版本；排除项不会探测或请求附件。
        for (const { hash, path } of records) {
          if (hash && includes(path) && !await folder.hasBlob(hash)) {
            missing = hash;
            break;
          }
        }
        if (missing) await folder.requestBlob(ctx.deviceId, missing);
        const ready = !missing && records.every((record) => record.parents.every((parentId) => {
            const parent = store.version(parentId);
            if (!parent) return false;
            if (parent.path !== record.path || parent.clock >= record.clock) throw new Error('文件夹同步版本链无效');
            return true;
          }));
        if (!ready) {
          waiting.set(id, records);
          break;
        }
        await store.accept(id, seq, records, id === ctx.deviceId);
        waiting.delete(id);
        queue.cursor = seq;
        queue.index += 1;
        progressed = true;
      }
    }
  } while (progressed && waiting.size > 0);
  return queues.reduce((total, queue) => total + Math.max(0,
    Math.max(queue.device.lastSeq, queue.sequences.at(-1) ?? 0) - queue.cursor), 0);
}

/** 当前设备仍持有请求的原始内容时，可修复共享目录中截断或损坏的副本。 */
async function repairBlobs(ctx: VaultSyncContext, devices: readonly DeviceInfo[], scanned: ReadonlyMap<string, ScannedFile>): Promise<void> {
  const { folder, files, deviceId } = ctx;
  const requests = await Promise.all(devices.map(async (device) => folder.blobRequests(device.deviceId)));
  const wanted = new Set(requests.flat());
  for (const [path, file] of scanned) {
    if (!wanted.delete(file.hash)) continue;
    try {
      try {
        for await (const _chunk of folder.readBlobStream(file.hash)) { /* 按完整字节流验证内容。 */ }
      } catch (error) {
        if (!(error instanceof SyncBlobUnavailable)) throw error;
        await folder.writeBlobStream(file.hash, files.readBytes(path, file.stamp));
      }
      await folder.clearBlobRequest(deviceId, file.hash);
    } catch (error) {
      if (!(error instanceof VaultFileChanged || error instanceof VaultPathOccupied)) throw error;
    }
  }
}

async function* readSharedBytes(ctx: VaultSyncContext, hash: string): AsyncGenerator<Uint8Array> {
  yield* ctx.folder.readBlobStream(hash);
  await ctx.folder.clearBlobRequest(ctx.deviceId, hash);
}

async function publish(ctx: VaultSyncContext, pending: ReadonlyMap<string, ScannedFile | null>): Promise<number> {
  const { folder, store, deviceId, files } = ctx;
  const clock = Math.max(Date.now(), store.lastClock() + 1);
  const parents = store.files();
  const records: VaultRecord[] = [];
  for (const [path, file] of pending) {
    try {
      const current = await files.byteStamp(path);
      if (file ? current !== file.stamp : current && await files.hasExactPath(path)) continue;
      if (file && !await folder.hasBlob(file.hash)) await folder.writeBlobStream(file.hash, files.readBytes(path, file.stamp));
    } catch (error) {
      if (error instanceof VaultFileChanged || error instanceof VaultPathOccupied) continue;
      throw error;
    }
    records.push({ id: ctx.uuid(), path, hash: file?.hash ?? null, clock, deviceId, parents: parents.get(path)?.parents ?? [] });
  }
  return publishRecords(ctx, records);
}

async function publishRecords(ctx: VaultSyncContext, records: VaultRecord[]): Promise<number> {
  const { folder, store, deviceId, deviceName } = ctx;
  const cursor = store.cursor(deviceId);
  const existing = await folder.readDevice(deviceId);
  const unseen = await folder.listChangesets(deviceId, cursor);
  if (unseen.length || (existing?.lastSeq ?? 0) > cursor) return 0;
  const device = { deviceId, name: deviceName, lastSeq: cursor, updatedAt: new Date().toISOString() };
  if (!existing || existing.name !== deviceName || existing.lastSeq !== cursor) await folder.writeDevice(device);
  if (!records.length) return 0;
  const seq = cursor + 1;
  await folder.writeChangeset({ format: VAULT_SYNC_FORMAT, deviceId, seq, createdAt: device.updatedAt, records });
  await store.accept(deviceId, seq, records, true);
  await folder.writeDevice({ ...device, lastSeq: seq });
  return records.length;
}

async function findLocalEdits(
  store: VaultSyncState, snapshot: ReadonlyMap<string, ScannedFile>, unstable: ReadonlySet<string>, includes: (path: string) => boolean
): Promise<Map<string, ScannedFile | null>> {
  const local = store.files();
  const changed = new Map<string, ScannedFile | null>();
  for (const path of new Set([...local.keys(), ...snapshot.keys()])) {
    if (!includes(path) || unstable.has(path)) continue;
    const previous = local.get(path);
    const file = snapshot.get(path) ?? null;
    const hash = file?.hash ?? null;
    if (previous?.pending) {
      if (previous.pending.hash === hash) {
        await store.applied(path, previous.pending);
        continue;
      }
      await store.clearIntent(path);
    }
    if ((previous?.hash ?? null) !== hash || (file && previous?.republish)) changed.set(path, file);
  }
  return changed;
}

function groupHeads(heads: readonly VaultVersion[]): Map<string, VaultVersion[]> {
  const groups = new Map<string, VaultVersion[]>();
  for (const version of heads) {
    const group = groups.get(version.path);
    if (group) group.push(version);
    else groups.set(version.path, [version]);
  }
  return groups;
}

const markdownMergeLimit = 2 * 1024 * 1024;

async function readMergeText(ctx: VaultSyncContext, hash: string): Promise<string | null> {
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const parts: string[] = [];
  let size = 0;
  for await (const bytes of readSharedBytes(ctx, hash)) {
    size += bytes.byteLength;
    if (size > markdownMergeLimit) return null;
    try {
      parts.push(decoder.decode(bytes, { stream: true }));
    } catch {
      return null;
    }
  }
  try {
    return parts.join('') + decoder.decode();
  } catch {
    return null;
  }
}

function sameParents(heads: readonly VaultVersion[], local: VaultLocalFile | undefined): boolean {
  return heads.length === local?.parents.length && heads.every(({ id }, index) => id === local.parents[index]);
}

/** 发布合并版后，仍由普通落盘链路校验当前文件和记录写入意图。 */
async function publishMarkdownMerges(ctx: VaultSyncContext, snapshot: ReadonlyMap<string, ScannedFile>, unstable: ReadonlySet<string>,
  includes: (path: string) => boolean, groups: ReadonlyMap<string, VaultVersion[]>,
  local: ReadonlyMap<string, VaultLocalFile>): Promise<number> {
  const { store, folder, deviceId } = ctx;
  const records: VaultRecord[] = [];
  for (const [path, heads] of groups) {
    if (heads.length < 2 || heads.length > 16 || !/\.(?:md|markdown)$/iu.test(path) || !includes(path) || unstable.has(path)) continue;
    const previous = local.get(path);
    if ((previous?.hash ?? null) !== (snapshot.get(path)?.hash ?? null) || previous?.republish || sameParents(heads, previous)) continue;
    const hashes = new Set(heads.flatMap(({ hash }) => hash ? [hash] : []));
    if (hashes.size < 2 || heads.some(({ hash }) => hash === null)) continue;
    const baseHash = commonMarkdownBase(heads, (id) => store.version(id));
    if (!baseHash) continue;
    try {
      const base = await readMergeText(ctx, baseHash);
      if (base === null) continue;
      const drafts: string[] = [];
      for (const hash of hashes) {
        const text = hash === baseHash ? base : await readMergeText(ctx, hash);
        if (text === null) break;
        drafts.push(text);
      }
      if (drafts.length !== hashes.size) continue;
      const merged = mergeMarkdown(base, drafts);
      if (merged === null) continue;
      const bytes = new TextEncoder().encode(merged);
      if (bytes.byteLength > markdownMergeLimit) continue;
      const digest = ctx.sha256();
      digest.update(bytes);
      const hash = digest.hex();
      if (!await folder.hasBlob(hash)) await folder.writeBlobStream(hash, oneChunk(bytes));
      records.push({ id: ctx.uuid(), deviceId, path, clock: Math.max(Date.now(), store.lastClock() + 1),
        hash, parents: heads.map(({ id }) => id), merged: true });
    } catch (error) {
      if (!(error instanceof SyncBlobUnavailable)) throw error;
      // 历史基线可能已不可用。应用阶段照常保留仍可读取的分支。
    }
  }
  return records.length ? publishRecords(ctx, records) : 0;
}

function conflictPath(path: string, suffix: string): string {
  const slash = path.lastIndexOf('/') + 1;
  const extension = path.lastIndexOf('.');
  const directory = path.slice(0, slash);
  const encoder = new TextEncoder();
  let stem = '';
  let length = 0;
  for (const character of path.slice(slash, extension)) {
    length += encoder.encode(character).length;
    if (length > 150) break;
    stem += character;
  }
  return directory + stem + '（冲突副本 ' + suffix + '）' + path.slice(extension);
}

/** 已经同步过的副本属于普通文件。用户改名或删除后，旧版本分支不会再次生成它。 */
async function preserveConflict(ctx: VaultSyncContext, hash: string, branches: readonly VaultVersion[],
  groups: ReadonlyMap<string, unknown>, copies: Map<string, ScannedFile | null>): Promise<boolean> {
  const { files, store } = ctx;
  const original = branches[0]!.path;
  const names = branches.map(({ id }) => {
    const version = id.replace(/-/g, '');
    return [conflictPath(original, version.slice(0, 16)), conflictPath(original, version)];
  });
  // 同一内容的其他设备可能稍后才到达。只查仍处于冲突中的分支，避免压掉将来独立发生的冲突。
  if (names.some((paths) => paths.some((path) => copies.has(path) || store.hasContent(path, hash)))) return false;
  for (const nominal of names[0]!) {
    if (groups.has(nominal)) continue;
    const stamp = await files.byteStamp(nominal);
    if (stamp) {
      const existing = await scanFile(ctx, nominal, stamp);
      if (existing.hash !== hash) continue;
      copies.set(nominal, existing);
      return false;
    }
    await files.writeBytes(nominal, readSharedBytes(ctx, hash), null);
    const installed = await files.byteStamp(nominal);
    if (installed) copies.set(nominal, await scanFile(ctx, nominal, installed));
    return true;
  }
  throw new Error(`无法为「${original}」创建冲突副本，同名文件已存在`);
}

/** 所有分支先保留落选字节，再尝试替换主文件。磁盘写入与状态之间有可恢复的写入意图。 */
async function applyFiles(ctx: VaultSyncContext, snapshot: ReadonlyMap<string, ScannedFile>, unstable: ReadonlySet<string>,
  includes: (path: string) => boolean, groups: ReadonlyMap<string, VaultVersion[]>, synced: ReadonlyMap<string, VaultLocalFile>) {
  const { files, folder, store, deviceId } = ctx;
  const copies = new Map<string, ScannedFile | null>();
  const blockedPaths: string[] = [];
  let applied = 0;
  let conflicts = 0;
  let deferred = 0;
  // 先落源路径的删除，大小写改名才能在不区分大小写的磁盘上创建新路径。
  const deletionsFirst = [...groups].sort(([, [a]], [, [b]]) => Number(a?.hash !== null) - Number(b?.hash !== null));
  for (const [path, heads] of deletionsFirst) {
    if (!includes(path)) continue;
    const winner = heads[0]!;
    const local = snapshot.get(path);
    const currentHash = local?.hash ?? null;
    const expected = local?.stamp ?? null;
    const previous = synced.get(path);
    if (unstable.has(path) || (previous?.hash ?? null) !== currentHash || (local && previous?.republish)) {
      deferred += 1;
      continue;
    }
    const parents = heads.map(({ id }) => id);
    if (currentHash === winner.hash && sameParents(heads, previous)) continue;
    try {
      const actual = await files.byteStamp(path);
      if (expected === null && actual && !await files.hasExactPath(path)) {
        blockedPaths.push(path);
        continue;
      }
      if (actual !== expected) throw new VaultFileChanged();
      const losing = new Map<string, VaultVersion[]>();
      for (const head of heads) {
        if (!head.hash || head.hash === winner.hash) continue;
        const matching = losing.get(head.hash);
        if (matching) matching.push(head);
        else losing.set(head.hash, [head]);
      }
      for (const [hash, branches] of losing) {
        if (await preserveConflict(ctx, hash, branches, groups, copies)) conflicts += 1;
      }
      const next: VaultFileVersion = { hash: winner.hash, parents };
      if (currentHash !== winner.hash) {
        await store.writeIntent(path, next);
        if (winner.hash) await files.writeBytes(path, readSharedBytes(ctx, winner.hash), expected);
        else if (expected) await files.trashBytes(path, expected);
        applied += 1;
      }
      await store.applied(path, next);
    } catch (error) {
      if (error instanceof VaultPathOccupied) blockedPaths.push(path);
      else {
        if (error instanceof SyncBlobUnavailable) await folder.requestBlob(deviceId, error.hash);
        else if (!(error instanceof VaultFileChanged)) throw error;
        deferred += 1;
      }
    }
  }
  return { applied, conflicts, deferred, copies, blockedPaths };
}

export async function runVaultSync(ctx: VaultSyncContext): Promise<VaultSyncResult> {
  const includes = vaultSyncFilter(ctx.scope);
  const devices = await ctx.folder.listDevices();
  // 第一份变更集已经写出但本机状态没来得及提交时，优先从本机日志恢复。
  if (!devices.some(({ deviceId }) => deviceId === ctx.deviceId)) {
    devices.push({ deviceId: ctx.deviceId, name: ctx.deviceName, lastSeq: 0, updatedAt: new Date().toISOString() });
  }
  const pending = await receive(ctx, devices, includes);
  await ctx.prepareLocal?.();
  const { scanned, changed } = await scan(ctx, includes);
  await repairBlobs(ctx, devices, scanned);
  const exported = await publish(ctx, await findLocalEdits(ctx.store, scanned, changed, includes));
  const groups = groupHeads(ctx.store.heads());
  const local = ctx.store.files();
  const merged = await publishMarkdownMerges(ctx, scanned, changed, includes, groups, local);
  const result = await applyFiles(ctx, scanned, changed, includes, merged ? groupHeads(ctx.store.heads()) : groups, local);
  const copies = result.copies.size ? await publish(ctx, result.copies) : 0;
  return { exported: exported + merged + copies, applied: result.applied, conflicts: result.conflicts, merged,
    deferred: pending + result.deferred, blockedPaths: result.blockedPaths,
    devices: await ctx.folder.listDevices() };
}
