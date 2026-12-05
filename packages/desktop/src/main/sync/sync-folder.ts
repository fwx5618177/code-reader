// ================================
// 同步文件夹的布局与读写（每台设备只写自己的目录，避免网盘同步时的写冲突）
//   <同步文件夹>/
//     sync.json                       { format, id, createdAt, encryption: null | { kdf, check } }
//     devices/<设备 ID>/device.json   { deviceId, name, lastSeq, updatedAt }（明文，便于列出设备）
//     devices/<设备 ID>/changes/<序号>.json   变更集（启用加密时为密文）
//     blobs/<SHA-256>                 附件内容（按哈希去重；启用加密时为密文）
// 文件先写临时文件再改名，网盘客户端不会同步到写了一半的文件
// ================================

import { constants, existsSync } from 'fs';
import { link, mkdir, open, readdir, readFile, rename, rm, type FileHandle } from 'fs/promises';
import { dirname, join } from 'path';
import { createHash, randomUUID } from 'crypto';
import {
  AUTH_TAG_OFFSET, BLOB_HASH, DEVICE_ID, ENCRYPTION_HEADER_BYTES, SyncBlobUnavailable, SyncChangesetUnavailable, VAULT_SYNC_FORMAT, changesetName,
  isChangeset, isDeviceInfo, sequencesAfter, type Changeset, type DeviceInfo, type EncryptionInfo, type SyncFolderInfo,
} from '@code-reader/vault-sync/protocol';
import { decrypt, encrypt, startDecryption, startEncryption } from './crypto';
import type { SyncRecord } from './records';

const SYNC_FORMAT = 1;
const SYNC_FILE = 'sync.json';

export type SyncKind = 'items' | 'vault';

async function publishFile(path: string, write: (file: FileHandle) => Promise<void>, exclusive = false): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.${randomUUID()}.tmp`;
  const file = await open(temp, 'wx', 0o600);
  try {
    try {
      await write(file);
      if (exclusive) await file.sync();
    } finally {
      await file.close();
    }
    if (exclusive) await link(temp, path);
    else await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}

const writeAtomic = (path: string, data: Buffer | string) => publishFile(path, (file) => file.writeFile(data));

export class SyncFolder {
  constructor(
    readonly root: string,
    private readonly key: Buffer | null
  ) {}

  static async readInfo(root: string): Promise<SyncFolderInfo | null> {
    const path = join(root, SYNC_FILE);
    if (!existsSync(path)) return null;
    const info = JSON.parse(await readFile(path, 'utf-8')) as SyncFolderInfo;
    if (typeof info.format !== 'number' || typeof info.id !== 'string') throw new Error('sync.json 无效');
    if (info.format > VAULT_SYNC_FORMAT) throw new Error('同步文件夹来自更新版本的应用，请先升级');
    if ((info.format === VAULT_SYNC_FORMAT && info.kind !== 'vault') || (info.kind && info.format !== VAULT_SYNC_FORMAT)) {
      throw new Error('同步文件夹类型无效');
    }
    return info;
  }

  static async create(root: string, encryption: EncryptionInfo | null, kind: SyncKind = 'items'): Promise<SyncFolderInfo> {
    const info: SyncFolderInfo = {
      format: kind === 'vault' ? VAULT_SYNC_FORMAT : SYNC_FORMAT,
      id: randomUUID(), createdAt: new Date().toISOString(), encryption,
      ...(kind === 'vault' ? { kind } : {}),
    };
    try {
      await publishFile(join(root, SYNC_FILE), (file) => file.writeFile(JSON.stringify(info, null, 2)), true);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') throw new Error('同步文件夹刚被其他设备创建，请重新连接');
      throw error;
    }
    return info;
  }

  private seal(data: Buffer): Buffer {
    return this.key ? encrypt(data, this.key) : data;
  }

  private open(data: Buffer): Buffer {
    return this.key ? decrypt(data, this.key) : data;
  }

  private deviceDir(deviceId: string): string {
    if (!DEVICE_ID.test(deviceId)) throw new Error(`无效的设备 ID：${deviceId}`);
    return join(this.root, 'devices', deviceId);
  }

  async readDevice(deviceId: string): Promise<DeviceInfo | null> {
    const path = join(this.deviceDir(deviceId), 'device.json');
    if (!existsSync(path)) return null;
    const info: unknown = JSON.parse(await readFile(path, 'utf-8'));
    if (!isDeviceInfo(info, deviceId)) throw new Error('同步设备记录无效');
    return info;
  }

  async writeDevice(info: DeviceInfo): Promise<void> {
    await writeAtomic(join(this.deviceDir(info.deviceId), 'device.json'), JSON.stringify(info, null, 2));
  }

  /** 同步文件夹中的全部设备（device.json 损坏的设备跳过） */
  async listDevices(): Promise<DeviceInfo[]> {
    const dir = join(this.root, 'devices');
    if (!existsSync(dir)) return [];
    const devices: DeviceInfo[] = [];
    for (const name of await readdir(dir)) {
      if (!DEVICE_ID.test(name)) continue;
      try {
        const info = await this.readDevice(name);
        if (info) devices.push(info);
      } catch {
        // 设备信息正在被网盘写入或已损坏，下次再读
      }
    }
    return devices;
  }

  async writeChangeset<RecordType>(changeset: Changeset<RecordType>): Promise<void> {
    const path = join(this.deviceDir(changeset.deviceId), 'changes', changesetName(changeset.seq));
    const content = this.seal(Buffer.from(JSON.stringify(changeset)));
    if (changeset.format === VAULT_SYNC_FORMAT) await publishFile(path, (file) => file.writeFile(content), true);
    else await writeAtomic(path, content);
  }

  /** 某设备序号大于 after 的变更集序号（升序） */
  async listChangesets(deviceId: string, after: number): Promise<number[]> {
    const dir = join(this.deviceDir(deviceId), 'changes');
    if (!existsSync(dir)) return [];
    return sequencesAfter(await readdir(dir), after);
  }

  async readChangeset<RecordType = SyncRecord>(deviceId: string, seq: number): Promise<Changeset<RecordType>> {
    const path = join(this.deviceDir(deviceId), 'changes', changesetName(seq));
    let changeset: Changeset<RecordType>;
    try {
      changeset = JSON.parse(this.open(await readFile(path)).toString('utf-8')) as Changeset<RecordType>;
    } catch (cause) {
      const detail = cause instanceof Error && !(cause instanceof SyntaxError) ? `：${cause.message}` : '';
      throw new SyncChangesetUnavailable(`无法读取设备 ${deviceId} 的第 ${seq} 批同步记录${detail}`, cause);
    }
    if (!isChangeset(changeset, deviceId, seq)) {
      throw new Error(`变更集 ${deviceId}/${seq} 内容无效`);
    }
    return changeset;
  }

  private blobPath(hash: string): string {
    if (!BLOB_HASH.test(hash)) throw new Error('无效的附件哈希');
    return join(this.root, 'blobs', hash);
  }

  hasBlob(hash: string): boolean {
    return existsSync(this.blobPath(hash));
  }

  async writeBlob(hash: string, data: Buffer): Promise<void> {
    await writeAtomic(this.blobPath(hash), this.seal(data));
  }

  async readBlob(hash: string): Promise<Buffer> {
    return this.open(await readFile(this.blobPath(hash)));
  }

  async writeBlobStream(hash: string, input: AsyncIterable<Uint8Array>): Promise<void> {
    const key = this.key;
    await publishFile(this.blobPath(hash), async (file) => {
      const encrypted = key ? startEncryption(key) : null;
      if (encrypted) await file.writeFile(encrypted.header);
      const digest = createHash('sha256');
      async function* verified() {
        for await (const chunk of input) {
          digest.update(chunk);
          yield encrypted ? encrypted.cipher.update(chunk) : chunk;
        }
        if (digest.digest('hex') !== hash) throw new Error('同步文件内容校验失败');
        if (encrypted) yield encrypted.cipher.final();
      }
      for await (const chunk of verified()) await file.writeFile(chunk);
      if (encrypted) {
        const tag = encrypted.cipher.getAuthTag();
        const { bytesWritten } = await file.write(tag, 0, tag.length, AUTH_TAG_OFFSET);
        if (bytesWritten !== tag.length) throw new Error('无法写入同步文件认证标签');
      }
    });
  }

  async *readBlobStream(hash: string): AsyncGenerator<Buffer> {
    try {
      yield* this.verifiedBlob(hash);
    } catch (error) {
      throw new SyncBlobUnavailable(hash, error);
    }
  }

  private async *verifiedBlob(hash: string): AsyncGenerator<Buffer> {
    const file = await open(this.blobPath(hash), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!(await file.stat()).isFile()) throw new Error('同步附件不是普通文件');
      let decipher;
      if (this.key) {
        const { buffer, bytesRead } = await file.read(Buffer.alloc(ENCRYPTION_HEADER_BYTES), 0, ENCRYPTION_HEADER_BYTES, 0);
        decipher = startDecryption(buffer.subarray(0, bytesRead), this.key);
      }
      const stream = file.createReadStream({ start: decipher ? ENCRYPTION_HEADER_BYTES : 0, autoClose: false });
      const digest = createHash('sha256');
      try {
        for await (const chunk of stream) {
          const bytes = decipher ? decipher.update(chunk as Buffer) : chunk as Buffer;
          digest.update(bytes);
          yield bytes;
        }
        if (decipher) {
          let last: Buffer;
          try { last = decipher.final(); } catch { throw new Error('同步文件解密校验失败'); }
          digest.update(last);
          if (last.length) yield last;
        }
        if (digest.digest('hex') !== hash) throw new Error('同步文件内容校验失败');
      } finally {
        stream.destroy();
      }
    } finally {
      await file.close();
    }
  }

  private requestPath(device: string, hash: string): string {
    if (!BLOB_HASH.test(hash)) throw new Error('无效的附件哈希');
    return join(this.deviceDir(device), 'missing-blobs', hash);
  }

  async requestBlob(device: string, hash: string): Promise<void> {
    const path = this.requestPath(device, hash);
    if (!existsSync(path)) await writeAtomic(path, '');
  }

  async clearBlobRequest(device: string, hash: string): Promise<void> {
    await rm(this.requestPath(device, hash), { force: true });
  }

  async blobRequests(device: string): Promise<string[]> {
    try {
      return (await readdir(join(this.deviceDir(device), 'missing-blobs'))).filter((filename) => BLOB_HASH.test(filename));
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return [];
      throw error;
    }
  }
}
