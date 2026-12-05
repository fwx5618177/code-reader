import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { runVaultSync } from '../dist/engine.js';
import { SyncBlobUnavailable, VAULT_SYNC_FORMAT } from '../dist/protocol.js';
import { parseVaultSyncScope, vaultSyncFilter } from '../dist/scope.js';

test('排除目录按相对路径边界和统一大小写匹配，附件使用知识库实际支持的类型', () => {
  const scope = parseVaultSyncScope({
    excludedFolders: ['原件\\Archive/', '原件/archive', 'cafe\u0301'], excludedAttachments: ['epub', 'image', 'image'],
  });
  assert.deepEqual(scope, { excludedFolders: ['原件/Archive', 'café'], excludedAttachments: ['image', 'epub'] });
  const includes = vaultSyncFilter(scope);
  for (const path of ['原件/ARCHIVE/子目录/待整理.md', 'café/说明.md', '媒体/图片.AVIF', '根文件.EPUB']) assert.equal(includes(path), false);
  for (const path of ['原件/Archive2/说明.md', '工程/原件/Archive/说明.md', '媒体/图片说明.md', 'Notes/base.base', '录音.WAV']) {
    assert.equal(includes(path), true);
  }
  for (const directory of ['/', '/root', '../不允许', '原件/../不允许', 'C:\\数据', '原件//旁支']) {
    assert.throws(() => parseVaultSyncScope({ excludedFolders: [directory], excludedAttachments: [] }), /相对目录/u);
  }
  assert.throws(() => parseVaultSyncScope({ excludedFolders: [], excludedAttachments: ['unknown'] }), /未支持/u);
});

test('排除的附件缺失时仍接收版本链和其他文件，重新纳入后从已接收的版本补齐', async () => {
  const local = randomUUID();
  const remote = randomUUID();
  const time = new Date(0).toISOString();
  const pdf = Buffer.from('PDF fixture');
  const note = Buffer.from('Allowed note');
  const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
  const excludedHash = hash(pdf);
  const noteHash = hash(note);
  const volumes = new Map([[noteHash, note]]);
  const originals = new Map();
  const versions = new Map();
  const applied = new Map();
  const cursors = new Map();
  const probes = [];
  const requests = new Set();
  const record = { path: '资料.pdf', hash: excludedHash, clock: 1, id: randomUUID(), deviceId: remote, parents: [] };
  const second = { path: '资料.pdf', hash: excludedHash, clock: 2, id: randomUUID(), deviceId: remote, parents: [record.id] };
  const allowed = { path: '说明.md', hash: noteHash, clock: 2, id: randomUUID(), deviceId: remote, parents: [] };
  const devices = [{ deviceId: remote, name: '来源', lastSeq: 2, updatedAt: time }];
  const folder = {
    listDevices: async () => [...devices],
    readDevice: async (device) => devices.find(({ deviceId }) => deviceId === device),
    writeDevice: async (value) => devices.push(value),
    listChangesets: async (device, after) => device === remote ? [1, 2].filter((seq) => seq > after) : [],
    readChangeset: async (deviceId, seq) => ({ deviceId, seq, format: VAULT_SYNC_FORMAT, createdAt: time, records: seq === 1 ? [record] : [second, allowed] }),
    async hasBlob(key) { probes.push(key); return volumes.has(key); },
    async *readBlobStream(key) {
      if (!volumes.has(key)) throw new SyncBlobUnavailable(key);
      yield volumes.get(key);
    },
    async blobRequests() { return []; },
    async requestBlob(_device, key) { requests.add(key); },
    async clearBlobRequest(_device, key) { requests.delete(key); },
  };
  const files = {
    list: () => [...originals].map(([path, bytes]) => ({ path, stamp: hash(bytes) })),
    byteStamp: (path) => originals.has(path) ? hash(originals.get(path)) : null,
    async *readBytes(path) { yield originals.get(path); },
    async writeBytes(path, stream) {
      const parts = [];
      for await (const bytes of stream) parts.push(bytes);
      originals.set(path, Buffer.concat(parts));
    },
  };
  const store = {
    files: () => applied,
    heads: () => [...versions.values()].filter(({ head }) => head),
    version: (id) => versions.get(id),
    lastClock: () => 2,
    cursor: (device) => cursors.get(device) ?? 0,
    applied: (path, version) => applied.set(path, { ...version, pending: null }),
    writeIntent(path, pending) { applied.set(path, { hash: null, parents: [], ...applied.get(path), pending }); },
    clearIntent(path) { applied.get(path).pending = null; },
    accept(device, seq, records) {
      for (const item of records) {
        versions.set(item.id, { ...item, head: true });
        for (const parent of item.parents) versions.get(parent).head = false;
      }
      cursors.set(device, seq);
    },
  };
  const context = { files, store, folder, deviceId: local, deviceName: '本机', uuid: randomUUID, sha256: () => {
    const digest = createHash('sha256');
    return { update: (buffer) => digest.update(buffer), hex: () => digest.digest('hex') };
  } };
  const limited = await runVaultSync({ ...context, scope: { excludedFolders: [], excludedAttachments: ['pdf'] } });
  assert.equal(limited.deferred, 0);
  assert.equal(cursors.get(remote), 2);
  assert.deepEqual(originals.get(allowed.path), note);
  assert.equal(originals.has(record.path), false);
  assert.ok(!probes.includes(excludedHash));
  assert.equal(requests.size, 0);

  const missing = await runVaultSync(context);
  assert.equal(missing.deferred, 1);
  assert.ok(requests.has(excludedHash));
  volumes.set(excludedHash, pdf);
  const restored = await runVaultSync(context);
  assert.equal(restored.deferred, 0);
  assert.equal(restored.exported, 0);
  assert.deepEqual(originals.get(record.path), pdf);
  assert.equal(requests.size, 0);
});
