import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SyncFolder } from '../../../desktop/src/main/sync/sync-folder';
import { createEncryptionInfo } from '../../../desktop/src/main/sync/crypto';
import { VaultObjectExchange, type ExchangeIO } from '@code-reader/vault-sync/exchange';
import { runVaultSync, type VaultSyncFiles, type VaultSyncState } from '@code-reader/vault-sync/engine';
import type { VaultLocalFile, VaultVersion } from '@code-reader/vault-sync/protocol';

let root: string;
const deviceId = '0e8aa9e6-c680-4f44-8d47-2bcbe7befc5c';
const path = '附件/手册.pdf';
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

async function* chunks(bytes: Uint8Array): AsyncGenerator<Uint8Array> {
  for (let offset = 0; offset < bytes.length; offset += 73_821) yield bytes.subarray(offset, offset + 73_821);
}

function diskTree(): ExchangeIO {
  const fileStat: ExchangeIO['stat'] = async (path) => {
    const info = await stat(join(root, path)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    return info && { kind: info.isDirectory() ? 'directory' : 'file', size: info.size, name: basename(path), stamp: String(info.mtimeMs) };
  };
  return {
    stat: fileStat,
    async list(path) {
      if (!await fileStat(path)) return [];
      const names = await readdir(join(root, path));
      return (await Promise.all(names.map((name) => fileStat(join(path, name))))).filter((entry) => entry !== null);
    },
    async open(path) {
      const file = await open(join(root, path), 'r');
      const size = (await file.stat()).size;
      async function read(offset: number, length: number) {
        const bytes = Buffer.alloc(length);
        const result = await file.read(bytes, 0, length, offset);
        return bytes.subarray(0, result.bytesRead);
      }
      return {
        size, read, close: () => file.close(),
        async *stream(start = 0) {
          for (let offset = start; offset < size; offset += 65_539) yield await read(offset, Math.min(size - offset, 65_539));
        },
      };
    },
    async write(path, input, expected) {
      const destination = join(root, path);
      await mkdir(dirname(destination), { recursive: true });
      const staged = join(dirname(destination), '.' + randomUUID() + '.tmp');
      try {
        const file = await open(staged, 'wx');
        try { await input(async (bytes, offset) => { await file.write(bytes, 0, bytes.length, offset); }); }
        finally { await file.close(); }
        if (expected === null && await fileStat(path)) throw new Error('文件已存在');
        await rename(staged, destination);
      } finally {
        await rm(staged, { force: true });
      }
    },
    remove: async (path) => { await rm(join(root, path), { force: true }); },
  };
}

beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'code-reader-sync-wire-test-')); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

it.each([false, true])('已恢复的正文继续参与同步，从本机变更集恢复进度 %s', async (recoverOwnBatch) => {
  await SyncFolder.create(root, null, 'vault');
  const folder = new SyncFolder(root, null);
  const name = '原稿.md';
  const content = Buffer.from('草稿正文\r\n');
  const hash = digest(content);
  const localDevice = randomUUID();
  const otherDevice = randomUUID();
  const priorHash = recoverOwnBatch ? digest(Buffer.from('较早的正文')) : hash;
  const original = { id: randomUUID(), path: name, hash: priorHash, clock: 1, deviceId: localDevice, parents: [] };
  const removed = { id: randomUUID(), path: name, hash: null, clock: 3, deviceId: otherDevice, parents: [original.id] };
  const local = new Map<string, VaultLocalFile>([[name, { hash: priorHash, parents: [original.id], pending: null }]]);
  const active = new Map<string, VaultVersion>([[original.id, original]]);
  const history = new Map(active);
  const cursors = new Map<string, number>([[localDevice, 1]]);
  const stamp = 'original-bytes';
  const files: VaultSyncFiles = {
    list: () => [{ path: name, stamp }], byteStamp: () => stamp, hasExactPath: () => true,
    readBytes: () => chunks(content), writeBytes: async () => undefined, trashBytes: vi.fn(),
  };
  const store: VaultSyncState = {
    files: () => new Map(local), heads: () => [...active.values()].sort((a, b) => b.clock - a.clock), version: (id) => history.get(id),
    hasContent: () => false, lastClock: () => Math.max(...[...history.values()].map(({ clock }) => clock)), cursor: (id) => cursors.get(id) ?? 0,
    applied: (path, value) => { local.set(path, { ...value, pending: null }); },
    writeIntent: (path, pending) => { local.set(path, { ...local.get(path)!, pending }); },
    clearIntent: (path) => { local.set(path, { ...local.get(path)!, pending: null }); },
    accept(id, sequence, records, fromHere) {
      cursors.set(id, sequence);
      for (const record of records) {
        for (const parent of record.parents) active.delete(parent);
        history.set(record.id, record);
        active.set(record.id, record);
        if (fromHere) local.set(record.path, { hash: record.hash, parents: [record.id], pending: null });
      }
    },
  };
  const sequence = recoverOwnBatch ? 2 : 1;
  await folder.writeDevice({ deviceId: localDevice, name: 'phone', lastSeq: sequence, updatedAt: new Date().toISOString() });
  await folder.writeDevice({ deviceId: otherDevice, name: 'desktop', lastSeq: 1, updatedAt: new Date().toISOString() });
  await folder.writeChangeset({ format: 2, deviceId: otherDevice, seq: 1, createdAt: new Date().toISOString(), records: [removed] });
  if (recoverOwnBatch) {
    const uploaded = { id: randomUUID(), path: name, hash, clock: 2, deviceId: localDevice, parents: [original.id] };
    await folder.writeChangeset({ format: 2, deviceId: localDevice, seq: 2, createdAt: new Date().toISOString(), records: [uploaded] });
  }
  await folder.writeBlobStream(hash, chunks(content));

  const result = await runVaultSync({ files, store, folder, deviceId: localDevice, deviceName: 'phone', uuid: randomUUID,
    prepareLocal: () => { local.set(name, { ...local.get(name)!, republish: true }); },
    sha256: () => { const digest = createHash('sha256'); return { update: (bytes) => { digest.update(bytes); }, hex: () => digest.digest('hex') }; } });
  expect(result.exported).toBe(1);
  expect(files.trashBytes).not.toHaveBeenCalled();
  const { records } = await folder.readChangeset<{ path: string; hash: string }>(localDevice, sequence + 1);
  expect(records[0]).toMatchObject({ path: name, hash });
});

describe('手机与桌面读写同一个同步目录', () => {
  it('加入桌面创建的加密库并交换变更集和二进制附件', async () => {
    const code = '可互通的口令';
    const encryption = createEncryptionInfo(code);
    await SyncFolder.create(root, encryption.info, 'vault');
    const desktop = new SyncFolder(root, encryption.key);
    const tree = diskTree();
    const mobile = await VaultObjectExchange.connect(tree, code);
    const input = randomBytes(768 * 1024 + 3);
    const hash = digest(input);
    const batch = { format: 2, deviceId, seq: 1, createdAt: new Date().toISOString(),
      records: [{ id: randomUUID(), path, hash, clock: 1, deviceId, parents: [] }] };

    await desktop.writeBlobStream(hash, chunks(input));
    await desktop.writeChangeset(batch);
    expect(await mobile.folder.listChangesets(deviceId, 0)).toEqual([1]);
    expect(await mobile.folder.readChangeset(deviceId, 1)).toEqual(batch);
    const parts: Uint8Array[] = [];
    for await (const part of mobile.folder.readBlobStream(hash)) parts.push(part);
    expect(digest(Buffer.concat(parts))).toBe(hash);

    const next = randomBytes(513 * 1024 + 7);
    const nextHash = digest(next);
    await mobile.folder.writeBlobStream(nextHash, chunks(next));
    await mobile.folder.writeChangeset({ ...batch, seq: 2, records: [{ ...batch.records[0]!, hash: nextHash }] });
    expect(await desktop.listChangesets(deviceId, 1)).toEqual([2]);
    expect(digest(await desktop.readBlob(nextHash))).toBe(nextHash);
    expect((await desktop.readChangeset<{ hash: string }>(deviceId, 2)).records[0]?.hash).toBe(nextHash);
  });

  it('手机初始化未加密目录且读写失败不会发布截断附件', async () => {
    const { folder } = await VaultObjectExchange.connect(diskTree(), '');
    const info = await SyncFolder.readInfo(root);
    expect(info?.kind).toBe('vault');
    expect(info?.encryption).toBeNull();
    const hash = digest(Buffer.from('完整附件'));
    await expect(folder.writeBlobStream(hash, chunks(Buffer.from('错误内容')))).rejects.toThrow('同步文件内容校验失败');
    expect(await folder.hasBlob(hash)).toBe(false);
    await folder.writeBlobStream(hash, chunks(Buffer.from('完整附件')));
    const file = join(root, 'blobs', hash);
    expect((await readFile(file)).toString()).toBe('完整附件');
    await writeFile(file, '截断');
    await expect(async () => { for await (const _bytes of folder.readBlobStream(hash)) { /* 读完整流。 */ } })
      .rejects.toThrow('无法通过内容校验');
    await folder.requestBlob(deviceId, hash);
    expect(await folder.blobRequests(deviceId)).toEqual([hash]);
    await folder.clearBlobRequest(deviceId, hash);
    expect(await folder.blobRequests(deviceId)).toEqual([]);
  });

  it('共享清单在确认后被替换或从加密切换时，拒绝连接到明文目录', async () => {
    const tree = diskTree();
    const plain = await SyncFolder.create(root, null, 'vault');
    await expect(VaultObjectExchange.connect(tree, '已输入的口令', plain.id)).rejects.toThrow('未加密');
    await expect(VaultObjectExchange.connect(tree, '', null)).rejects.toThrow('同步目录身份已变化');
    const { folder } = await VaultObjectExchange.connect(tree, '', plain.id);
    folder.lock();
    await expect(async () => folder.writeBlobStream(digest(Buffer.from('新文件')), chunks(Buffer.from('新文件'))))
      .rejects.toThrow('同步已暂停');
    expect(await readdir(root)).toEqual(['sync.json']);
  });
});
