import type { VaultExchange } from './engine.js';
import {
  BLOB_HASH, DEVICE_ID, ENCRYPTION_HEADER_BYTES, SyncBlobUnavailable, SyncChangesetUnavailable, VAULT_SYNC_FORMAT, changesetName,
  isChangeset, isDeviceInfo, sequencesAfter, type Changeset, type DeviceInfo, type SyncFolderInfo, type VaultRecord,
} from './protocol.js';
import { makeSha256, oneChunk } from './bytes.js';
import { SyncFileMissing, writeChunks, type ExchangeIO } from './exchange-io.js';
import { createVaultEncryption, openEncryptedStream, sealStream, systemRandom, unlockVault, type SyncRandom } from './vault-crypto.js';

export type { ExchangeIO, ExchangeEntry, ExchangeReader, WriteAt } from './exchange-io.js';

const MANIFEST = 'sync.json';
const FIXED_METADATA_LIMIT = 64 * 1024;

function createUuid(random: SyncRandom): string {
  const bytes = random(16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

function deviceDir(id: string): string {
  if (!DEVICE_ID.test(id)) throw new Error('同步设备 ID 无效');
  return 'devices/' + id;
}

function blobPath(hash: string): string {
  if (!BLOB_HASH.test(hash)) throw new Error('同步文件哈希无效');
  return 'blobs/' + hash;
}

function requestPath(id: string, hash: string): string {
  if (!BLOB_HASH.test(hash)) throw new Error('同步文件哈希无效');
  return deviceDir(id) + '/missing-blobs/' + hash;
}

async function* verified(hash: string, input: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array> {
  const digest = makeSha256();
  for await (const bytes of input) {
    digest.update(bytes);
    yield bytes;
  }
  if (digest.hex() !== hash) throw new Error('同步文件内容校验失败');
}

export class VaultObjectExchange implements VaultExchange {
  private locked = false;

  constructor(private readonly io: ExchangeIO, private readonly key: Uint8Array | null,
    private readonly random: SyncRandom = systemRandom) {}

  static async inspect(io: ExchangeIO): Promise<SyncFolderInfo | null> {
    const plain = new VaultObjectExchange(io, null);
    const value = await plain.readOptionalJson(MANIFEST);
    if (value === undefined) return null;
    if (value === null || typeof value !== 'object') throw new Error('sync.json 无效');
    const info = value as Partial<SyncFolderInfo>;
    if (typeof info.format === 'number' && info.format > VAULT_SYNC_FORMAT) throw new Error('同步目录来自更新版本的应用');
    if (info.format !== VAULT_SYNC_FORMAT || info.kind !== 'vault') throw new Error('请选择文件夹知识库的同步目录');
    if (typeof info.id !== 'string' || !DEVICE_ID.test(info.id) || typeof info.createdAt !== 'string' ||
      (info.encryption !== null && (!info.encryption || typeof info.encryption !== 'object'))) throw new Error('sync.json 无效');
    return info as SyncFolderInfo;
  }

  static async connect(io: ExchangeIO, passphrase: string, expectedId?: string | null,
    { requireEncryption = false, random = systemRandom }: { requireEncryption?: boolean; random?: SyncRandom } = {}):
  Promise<{ info: SyncFolderInfo; folder: VaultObjectExchange }> {
    const existing = await VaultObjectExchange.inspect(io);
    if (expectedId !== undefined && (existing?.id ?? null) !== expectedId) {
      throw new Error('同步目录身份已变化，请重新选择');
    }
    if (requireEncryption && !passphrase.trim()) throw new Error('请输入用于端到端加密的同步口令');
    if (existing) {
      if (requireEncryption && !existing.encryption) throw new Error('此网络知识库未启用端到端加密');
      if (!existing.encryption && passphrase) throw new Error('此同步目录未加密，请重新确认同步目录');
      const key = existing.encryption ? await unlockVault(passphrase, existing.encryption) : null;
      return { info: existing, folder: new VaultObjectExchange(io, key, random) };
    }
    const encryption = passphrase ? await createVaultEncryption(passphrase, random) : null;
    const info: SyncFolderInfo = {
      id: createUuid(random), format: VAULT_SYNC_FORMAT, kind: 'vault', createdAt: new Date().toISOString(),
      encryption: encryption?.info ?? null,
    };
    try { await new VaultObjectExchange(io, null).writeJson(MANIFEST, info, false, null); }
    catch (error) { encryption?.key.fill(0); throw error; }
    return { info, folder: new VaultObjectExchange(io, encryption?.key ?? null, random) };
  }

  lock(): void {
    this.locked = true;
    this.key?.fill(0);
  }

  async readDevice(device: string): Promise<DeviceInfo | null> {
    const info = await this.readOptionalJson(deviceDir(device) + '/device.json');
    if (info === undefined) return null;
    if (!isDeviceInfo(info, device)) throw new Error('同步设备记录无效');
    return info;
  }

  writeDevice(info: DeviceInfo): Promise<void> {
    return this.writeJson(deviceDir(info.deviceId) + '/device.json', info, false);
  }

  async listDevices(): Promise<DeviceInfo[]> {
    const entries = await this.io.list('devices');
    const devices: DeviceInfo[] = [];
    for (const { name, kind } of entries) {
      if (kind !== 'directory' || !DEVICE_ID.test(name)) continue;
      try {
        const info = await this.readDevice(name);
        if (info) devices.push(info);
      } catch { /* 设备信息可能正由其他设备写入，下次同步继续读取。 */ }
    }
    return devices;
  }

  async listChangesets(device: string, after: number): Promise<number[]> {
    const entries = await this.io.list(deviceDir(device) + '/changes');
    return sequencesAfter(entries.filter(({ kind }) => kind === 'file').map(({ name }) => name), after);
  }

  async readChangeset(device: string, seq: number): Promise<Changeset<unknown>> {
    let batch: unknown;
    try { batch = await this.readJson(deviceDir(device) + '/changes/' + changesetName(seq), true); }
    catch (cause) { throw new SyncChangesetUnavailable('同步批次尚未完整到达', cause); }
    if (!isChangeset(batch, device, seq)) throw new Error('同步变更记录无效');
    return batch;
  }

  writeChangeset(batch: Changeset<VaultRecord>): Promise<void> {
    return this.writeJson(deviceDir(batch.deviceId) + '/changes/' + changesetName(batch.seq), batch, true, null);
  }

  async hasBlob(hash: string): Promise<boolean> {
    return (await this.io.stat(blobPath(hash)))?.kind === 'file';
  }

  async *readBlobStream(hash: string): AsyncGenerator<Uint8Array> {
    try { yield* verified(hash, this.readBytes(blobPath(hash), true)); }
    catch (error) { throw new SyncBlobUnavailable(hash, error); }
  }

  writeBlobStream(hash: string, bytes: AsyncIterable<Uint8Array>): Promise<void> {
    return this.writeBytes(blobPath(hash), verified(hash, bytes), true);
  }

  async requestBlob(device: string, hash: string): Promise<void> {
    this.requireUnlocked();
    const path = requestPath(device, hash);
    if (!await this.io.stat(path)) await this.io.write(path, async () => {});
  }

  clearBlobRequest(device: string, hash: string): Promise<void> {
    this.requireUnlocked();
    return this.io.remove(requestPath(device, hash));
  }

  async blobRequests(device: string): Promise<string[]> {
    const entries = await this.io.list(deviceDir(device) + '/missing-blobs');
    return entries.filter(({ kind, name }) => kind === 'file' && BLOB_HASH.test(name)).map(({ name }) => name);
  }

  private async readOptionalJson(path: string): Promise<unknown> {
    const entry = await this.io.stat(path);
    if (!entry) return undefined;
    if (entry.kind !== 'file') throw new Error('同步元数据位置不是文件');
    if (entry.size > FIXED_METADATA_LIMIT) throw new Error('同步元数据过大');
    try { return await this.readJson(path, false, { stamp: entry.stamp, limit: FIXED_METADATA_LIMIT }); }
    catch (error) {
      if (error instanceof SyncFileMissing) return undefined;
      throw error;
    }
  }

  private async readJson(path: string, sealed: boolean, expected?: { stamp: string; limit: number }): Promise<unknown> {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const parts: string[] = [];
    for await (const bytes of this.readBytes(path, sealed, expected)) parts.push(decoder.decode(bytes, { stream: true }));
    parts.push(decoder.decode());
    return JSON.parse(parts.join('')) as unknown;
  }

  private writeJson(path: string, value: unknown, sealed: boolean, expected?: null): Promise<void> {
    const bytes = new TextEncoder().encode(JSON.stringify(value));
    return this.writeBytes(path, oneChunk(bytes), sealed, expected);
  }

  private async *readBytes(path: string, sealed: boolean, expected?: { stamp: string; limit: number }): AsyncGenerator<Uint8Array> {
    this.requireUnlocked();
    const reader = await this.io.open(path, expected?.stamp);
    try {
      if (expected && reader.size > expected.limit) throw new Error('同步元数据过大');
      if (sealed && this.key) {
        if (reader.size < ENCRYPTION_HEADER_BYTES) throw new Error('加密文件头不完整');
        const header = await reader.read(0, ENCRYPTION_HEADER_BYTES);
        yield* openEncryptedStream(this.key, header, reader.stream(ENCRYPTION_HEADER_BYTES));
      } else yield* reader.stream();
    } finally {
      await reader.close();
    }
  }

  private writeBytes(path: string, source: AsyncIterable<Uint8Array>, sealed: boolean, expected?: null): Promise<void> {
    this.requireUnlocked();
    const key = sealed ? this.key : null;
    return this.io.write(path, async (write) => {
      if (key) await sealStream(key, source, write, this.random);
      else await writeChunks(source, write);
      this.requireUnlocked();
    }, expected);
  }

  private requireUnlocked(): void {
    if (this.locked) throw new Error('同步已暂停，请重新连接');
  }
}
