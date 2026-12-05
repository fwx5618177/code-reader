import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bookmarkTarget, readBookmarks, updateBookmarks } from '@code-reader/vault-views/bookmarks';
import { mergeBookmarkProfiles, openBookmarkProfile, sealBookmarkProfile, synchronizeBookmarkShelf } from '../dist/bookmark-sync.js';

const bookmark = (id, label = id) => ({ id, label, group: '项目', target: bookmarkTarget('file', id + '.md') });
const a = bookmark('a');
const b = bookmark('b');
const c = bookmark('c');
const secret = 'isolated bookmark encryption phrase';
const binding = { endpoint: 'http://127.0.0.1:8080', vaultId: 'vault-for-bookmarks', account: 'bookmark-qa' };

test('保留双方新增的书签、传播删除和单侧顺序调整', () => {
  assert.deepEqual(mergeBookmarkProfiles([b, c], [a, b, bookmark('d')], [a, b]).bookmarks, [b, bookmark('d'), c]);
  assert.deepEqual(mergeBookmarkProfiles([c, b, a], [a, b, c], [a, b, c]).bookmarks, [c, b, a]);
  const { conflicts } = mergeBookmarkProfiles([b, a, c], [a, c, b], [a, b, c]);
  assert.deepEqual(conflicts, ['书签顺序']);
});

test('同一条目发生相反改动时暂停，按确认的选项合并其余无冲突的记录', () => {
  const local = [bookmark('a', '本机标题'), b];
  const remote = [bookmark('a', '手机标题'), c];
  assert.deepEqual(mergeBookmarkProfiles(local, remote, [a]).conflicts, ['本机标题']);
  assert.deepEqual(mergeBookmarkProfiles(local, remote, [a], 'remote').bookmarks, [remote[0], c, b]);
  assert.deepEqual(mergeBookmarkProfiles([], remote, [a], 'local').bookmarks, [c]);
});

test('加密书签绑定同一账号和远程库，移除不可跨设备复用的本机文件 ID', async () => {
  const own = { ...a, target: { ...a.target, identity: 'internal-desktop-id' } };
  const encrypted = await sealBookmarkProfile(binding.account, binding.vaultId, secret, [own]);
  assert.equal(Buffer.from(encrypted, 'base64').includes('internal-desktop-id'), false);
  assert.deepEqual(await openBookmarkProfile(binding.account, binding.vaultId, secret, encrypted),
    [{ ...a, target: { kind: 'file', value: 'a.md', anchor: undefined } }]);
  await assert.rejects(openBookmarkProfile('different-account', binding.vaultId, secret, encrypted), /不匹配/u);
  await assert.rejects(openBookmarkProfile(binding.account, 'different-vault', secret, encrypted), /不匹配/u);
  await assert.rejects(openBookmarkProfile(binding.account, binding.vaultId, 'a different encryption phrase', encrypted), /解密失败/u);
});

test('共享快照合并两台设备，远端提交期间的本机新改动继续参加下次合并', async () => {
  const memory = new Map();
  Object.defineProperty(globalThis, 'localStorage', { value: {
    getItem: (key) => memory.get(key) ?? null, setItem: (key, value) => memory.set(key, value),
  }, configurable: true });
  let profile = null;
  let sequence = 0;
  let edit = false;
  const transport = {
    read: async () => ({ ...binding, profile }),
    write: async (_binding, revision, payload) => {
      if (revision !== (profile?.revision ?? null)) return null;
      profile = { payload, revision: String(++sequence) };
      if (edit) {
        edit = false;
        updateBookmarks('first', (items) => [...items, c]);
      }
      return { account: binding.account, profile };
    },
  };
  try {
    updateBookmarks('first', () => [a]);
    updateBookmarks('second', () => [b]);
    edit = true;
    await synchronizeBookmarkShelf('first', secret, transport);
    await synchronizeBookmarkShelf('second', secret, transport);
    await synchronizeBookmarkShelf('first', secret, transport);
    assert.deepEqual(readBookmarks('first').map(({ id }) => id), ['a', 'c', 'b']);
    assert.deepEqual(readBookmarks('second').map(({ id }) => id), ['a', 'c', 'b']);
    updateBookmarks('second', (items) => items.filter(({ id }) => id !== 'a'));
    await synchronizeBookmarkShelf('second', secret, transport);
    await synchronizeBookmarkShelf('first', secret, transport);
    assert.deepEqual(readBookmarks('first').map(({ id }) => id), ['c', 'b']);
  } finally { delete globalThis.localStorage; }
});
