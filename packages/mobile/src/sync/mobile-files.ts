import type { VaultSyncFiles } from '@code-reader/vault-sync/engine';
import { isVaultSyncPath, VaultFileChanged, VaultPathOccupied } from '@code-reader/vault-sync/protocol';
import { base64, unbase64 } from '@code-reader/vault-sync/bytes';
import { SyncFileMissing, writeChunks, type ExchangeIO } from '@code-reader/vault-sync/exchange-io';
import { mobileVault, type SyncFileRole } from '../native-vault';

const CHUNK_BYTES = 128 * 1024;

function translate(failure: unknown): never {
  const { code, message } = failure as { code?: string; message?: string };
  if (code === 'SYNC_CHANGED') throw new VaultFileChanged();
  if (code === 'SYNC_OCCUPIED') throw new VaultPathOccupied(message);
  if (code === 'SYNC_MISSING') throw new SyncFileMissing(message);
  throw failure;
}

export function mobileSyncFiles(folderId: string, role: SyncFileRole): ExchangeIO {
  const entry = (path: string) => ({ folderId, role, path });
  const release = (token: string) => mobileVault.syncRelease({ token });
  return {
    list: (path) => mobileVault.syncList(entry(path)).then(({ entries }) => entries, translate),
    stat: (path) => mobileVault.syncStat(entry(path)).then(({ entry }) => entry, translate),
    async open(path, expected) {
      const { token, size } = await mobileVault.syncOpenRead({ ...entry(path), expected }).catch(translate);
      const read = async (offset: number, length: number) => {
        const result = await mobileVault.syncReadChunk({ token, offset, length }).catch(translate);
        const bytes = unbase64(result.base64);
        if (bytes.length !== length) throw new VaultFileChanged();
        return bytes;
      };
      return {
        size, read, close: () => release(token),
        async *stream(start = 0) {
          for (let offset = start; offset < size; offset += CHUNK_BYTES) {
            yield await read(offset, Math.min(CHUNK_BYTES, size - offset));
          }
        },
      };
    },
    async write(path, fill, expected) {
      const { token } = await mobileVault.syncOpenWrite({ ...entry(path), expected }).catch(translate);
      try {
        await fill(async (bytes, offset) => {
          for (let start = 0; start < bytes.length; start += CHUNK_BYTES) {
            const encoded = base64(bytes.subarray(start, start + CHUNK_BYTES));
            await mobileVault.syncWriteChunk({ token, offset: offset + start, base64: encoded }).catch(translate);
          }
        });
        await mobileVault.syncCommitWrite({ token }).catch(translate);
      } finally {
        await release(token);
      }
    },
    remove: (path, expected) => mobileVault.syncRemove({ ...entry(path), expected }).catch(translate),
  };
}

export class MobileOriginalFiles implements VaultSyncFiles {
  constructor(private readonly io: ExchangeIO) {}

  async list() {
    const directories = [''];
    const files: { path: string; stamp: string }[] = [];
    while (directories.length) {
      const parent = directories.pop()!;
      for (const info of await this.io.list(parent)) {
        if (!info.name || info.name.startsWith('.') || info.name.includes('/') || info.name.includes('\\')) continue;
        const path = parent ? parent + '/' + info.name : info.name;
        if (info.kind === 'directory') directories.push(path);
        else if (isVaultSyncPath(path)) files.push({ path, stamp: info.stamp });
      }
    }
    return files;
  }

  async byteStamp(path: string): Promise<string | null> {
    const info = await this.io.stat(path);
    if (!info) return null;
    if (info.kind !== 'file') throw new VaultPathOccupied('知识库路径被同名目录占用');
    return info.stamp;
  }

  async hasExactPath(path: string): Promise<boolean> {
    const info = await this.io.stat(path);
    return info?.kind === 'file' && info.name === path.slice(path.lastIndexOf('/') + 1);
  }

  async *readBytes(path: string, expected: string): AsyncGenerator<Uint8Array> {
    try {
      const reader = await this.io.open(path, expected);
      try { yield* reader.stream(); }
      finally { await reader.close(); }
    } catch (error) {
      if (error instanceof SyncFileMissing) throw new VaultFileChanged();
      throw error;
    }
  }

  writeBytes(path: string, bytes: AsyncIterable<Uint8Array>, expected: string | null): Promise<void> {
    return this.io.write(path, (write) => writeChunks(bytes, write), expected);
  }

  trashBytes(path: string, expected: string): Promise<void> {
    return this.io.remove(path, expected);
  }
}
