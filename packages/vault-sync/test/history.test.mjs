import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { historyFromVersions, parseHistoryQuery, previewVaultHistory, restoreVaultHistory } from '../dist/history.js';

test('同步历史按时间与 ID 稳定分页，并可过滤同一文件和删除记录', () => {
  const deviceId = randomUUID();
  const records = Array.from({ length: 31 }, (_, index) => ({
    path: '日记/今日.md', id: randomUUID(), clock: index < 30 ? 1 : 2, deviceId, hash: index === 30 ? null : '正文摘要',
  }));
  const first = historyFromVersions(records, parseHistoryQuery({ path: '日记/今日.md' }));
  assert.equal(first.entries.length, 25);
  assert(first.next);
  const last = historyFromVersions(records, parseHistoryQuery({ before: first.next }));
  assert.equal(last.entries.length, 6);
  assert.equal(last.next, null);
  assert.equal(new Set([...first.entries, ...last.entries].map(({ id }) => id)).size, records.length);
  assert.equal(historyFromVersions(records, parseHistoryQuery({ deleted: true, search: '今' })).entries.length, 1);
  assert.equal(historyFromVersions(records, parseHistoryQuery({ deleted: true, search: '别的文件' })).entries.length, 0);
  assert.throws(() => parseHistoryQuery({ path: '../外部.md' }), /路径/u);
});

test('预览保留原文件的 BOM 和换行，恢复拒绝未同步的本机稿和过期连接', async () => {
  const old = Buffer.from('\uFEFF# 开头\r\n结尾');
  const now = Buffer.from('本机新稿');
  const hash = (data) => createHash('sha256').update(data).digest('hex');
  const path = '笔记.md';
  const id = randomUUID();
  let written = false;
  let localHash = '尚未同步';
  const source = {
    context: '当前连接', version: (key) => key === id ? { id, path, hash: hash(old) } : undefined,
    localFile: () => ({ hash: localHash, parents: [], pending: null }),
    files: {
      byteStamp: () => '当前修订号',
      hasExactPath: () => true,
      async *readBytes() { yield now; },
      async writeBytes(target, stream, expected) {
        assert.equal(target, path);
        assert.equal(expected, '当前修订号');
        const parts = [];
        for await (const part of stream) parts.push(part);
        assert.deepEqual(Buffer.concat(parts), old);
        written = true;
      },
    },
    folder: { async *readBlobStream(digest) { assert.equal(digest, hash(old)); yield old; } },
  };
  const preview = await previewVaultHistory(source, id);
  assert.equal(preview.content.text, old.toString());
  await assert.rejects(restoreVaultHistory(source, preview.ticket), /先同步当前改动/u);
  await assert.rejects(restoreVaultHistory({ ...source, context: '新的连接' }, preview.ticket), /连接已变化/u);
  assert.equal(written, false);
  localHash = hash(now);
  assert.equal(await restoreVaultHistory(source, preview.ticket), true);
  assert.equal(written, true);
});
