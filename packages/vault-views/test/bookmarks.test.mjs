import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bookmarkKey, bookmarkLabel, bookmarkTarget, moveBookmark, readBookmarks, relocateBookmarks, updateBookmarks } from '../dist/bookmarks.js';

test('书签保留标题、分组和搜索原文，并拒绝路径穿越和非网页网址', () => {
  const anchor = bookmarkTarget('file', '研究/原稿.md', '^要点', 'item-id');
  assert.equal(bookmarkLabel(anchor), '原稿.md # ^要点');
  assert.equal(bookmarkTarget('search', 'tag:#工作 [状态:完成]').value, 'tag:#工作 [状态:完成]');
  assert.throws(() => bookmarkTarget('file', '../原稿.md'), /相对路径/u);
  assert.throws(() => bookmarkTarget('web', 'javascript:alert(1)'), /HTTP/u);
  assert.throws(() => bookmarkTarget('web', 'https://x:y@example.test'), /凭据/u);
});

test('同一设备的书签按知识库存储，移动目录只更新明确关联的路径', () => {
  const memory = new Map();
  Object.defineProperty(globalThis, 'localStorage', { value: {
    getItem: (key) => memory.get(key) ?? null,
    setItem: (key, value) => memory.set(key, value),
  }, configurable: true });
  try {
    const file = { id: 'file', label: '', group: '项目', target: bookmarkTarget('file', '目录/原稿.md', '^开头') };
    const search = { id: 'search', label: '我的检索', group: '项目', target: bookmarkTarget('search', 'path:"目录"') };
    const link = { id: 'web', label: '', group: '其他', target: bookmarkTarget('web', 'https://example.test') };
    updateBookmarks('工作', () => [file, link, search]);
    updateBookmarks('工作', (items) => moveBookmark(items, 'search', -1));
    relocateBookmarks('工作', (path) => path.replace(/^目录\//u, '归档/'));
    assert.deepEqual(readBookmarks('工作').map(({ id }) => id), ['search', 'web', 'file']);
    assert.equal(readBookmarks('工作')[2].target.value, '归档/原稿.md');
    assert.equal(readBookmarks('工作')[2].target.anchor, '^开头');
    assert.deepEqual(readBookmarks('个人'), []);
    memory.set(bookmarkKey('个人'), '[null,{"id":"broken","label":"","group":"","target":{"kind":"文件"}}]');
    assert.deepEqual(readBookmarks('个人'), []);
  } finally {
    delete globalThis.localStorage;
  }
});
