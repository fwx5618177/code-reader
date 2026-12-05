import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createObsidianBookmarkPathResolver, mapObsidianBookmarkTargets,
  mergeObsidianBookmarks, parseObsidianBookmarks } from '../dist/obsidian-bookmarks.js';

const raw = (items) => JSON.stringify({ items });

test('保留 Obsidian 的分组、顺序、章节和块引用以及其他受支持的目标', () => {
  const plan = parseObsidianBookmarks(`\uFEFF${raw([{ type: 'group', title: '研究', items: [
    { type: 'file', title: '引用', path: '论文/实验.md', subpath: '#方法#数据' },
    { type: 'group', title: '结果', items: [{ type: 'file', path: '论文/结果.md', subpath: '#^样本' }] },
    { type: 'folder', path: '论文/' }, { type: 'folder', path: '/' },
    { type: 'search', query: '(content:"实验" OR tag:#研究)' },
    { type: 'url', url: 'https://example.test/paper#p2' }, { type: 'graph', title: '全局' },
  ]}])}`);
  assert.deepEqual(plan.issues, []);
  assert.deepEqual(plan.entries.map(({ target }) => [target.kind, target.value, target.anchor]), [
    ['file', '论文/实验.md', '方法#数据'], ['file', '论文/结果.md', '^样本'], ['folder', '论文', undefined],
    ['folder', '', undefined], ['search', '(content:"实验" OR tag:#研究)', undefined],
    ['web', 'https://example.test/paper#p2', undefined], ['graph', '', undefined],
  ]);
  assert.equal(plan.entries[0].label, '引用');
  assert.deepEqual(plan.entries.slice(0, 3).map((entry) => entry.group), ['研究', '研究 › 结果', '研究']);
});

test('保留可迁移的图谱筛选，并报告外部文件、无效网址和缺失目标', () => {
  const plan = parseObsidianBookmarks(raw([
    { type: 'file', path: '../外部.md' }, { type: 'file', path: '.obsidian/app.json' },
    { type: 'url', url: 'javascript:Math.random()' }, { type: 'url', url: 'file:///tmp/test' },
    { type: 'graph', options: { search: 'tag:#work' } }, { type: 'search', query: 'match-case:Mixed' },
    { type: 'file', path: '缺失.md' }, { type: 'search', query: '"包含 match-case: 的原文"' },
  ]));
  assert.equal(plan.entries.length, 3);
  assert.equal(plan.issues.length, 5);
  const result = mapObsidianBookmarkTargets(plan, { file: () => undefined, folder: (path) => path });
  assert.deepEqual(result.entries.map(({ target }) => target), [
    { kind: 'graph', value: 'tag:#work' },
    { kind: 'search', value: '"包含 match-case: 的原文"' },
  ]);
  assert.equal(result.issues.length, 6);
  assert.throws(() => parseObsidianBookmarks('{"bookmarks":[]}'), /Obsidian/u);
});

test('复制后的路径可重定向，重复导入只会追加新书签', () => {
  const plan = parseObsidianBookmarks(raw([
    { type: 'file', path: 'Café/记录.md', subpath: '#标题' }, { type: 'folder', path: '' },
    { type: 'search', query: 'tag:#项目' },
  ]));
  const resolve = createObsidianBookmarkPathResolver(['Cafe\u0301/记录.md']);
  assert.equal(resolve('Café/记录.md'), 'Cafe\u0301/记录.md');
  const mapped = mapObsidianBookmarkTargets(plan, {
    file: (path) => resolve(path) ? '迁移/Café/记录 (2).md' : undefined,
    folder: (path) => path || '迁移', search: (query) => `path:"迁移/" (${query})`,
  });
  const storage = new Map();
  const original = globalThis.localStorage;
  globalThis.localStorage = { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) };
  try {
    assert.deepEqual(mergeObsidianBookmarks('目标知识库', mapped.entries), { added: 3, duplicates: 0 });
    assert.deepEqual(mergeObsidianBookmarks('目标知识库', mapped.entries), { added: 0, duplicates: 3 });
    assert.equal(JSON.parse([...storage.values()][0]).find(({ target }) => target.kind === 'file').target.value, '迁移/Café/记录 (2).md');
  } finally {
    if (original === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = original;
  }
});
