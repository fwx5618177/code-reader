import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commonMarkdownBase, mergeMarkdown } from '../dist/markdown-merge.js';

test('按基线行合并三个分支，保留 BOM、CRLF、相同操作和末行字节', () => {
  const base = '\uFEFF# 阅读\r\n\r\n出处待核查\r\n\r\n结束';
  const first = base.replace('出处待核查', '出处已核查');
  const second = base.replace('结束', '结论');
  const third = first.replace('# 阅读', '# 阅读记录');
  const merged = '\uFEFF# 阅读记录\r\n\r\n出处已核查\r\n\r\n结论';
  assert.equal(mergeMarkdown(base, [first, second, third]), merged);
  assert.equal(mergeMarkdown(base, [third, second, first]), merged);
});

test('不同分支改同一行或在同一位置插入不同内容时，保留冲突', () => {
  assert.equal(mergeMarkdown('标题\n结论\n', ['标题\n左侧结论\n', '标题\n右侧结论\n']), null);
  assert.equal(mergeMarkdown('标题\n结论\n', ['标题\n左侧\n结论\n', '标题\n右侧\n结论\n']), null);
});

test('分别删除正文和添加文末内容时，两项改动同时保留', () => {
  assert.equal(mergeMarkdown('甲\n乙\n丙\n', ['甲\n丙\n', '甲\n乙\n丙\n丁\n']), '甲\n丙\n丁\n');
});

test('跨多个已提交版本查找基线，未知父链和多条母线交给冲突副本处理', () => {
  const base = { id: 'base', clock: 1, hash: 'base-hash' };
  const left = { id: 'left', clock: 2, hash: 'left-hash', parents: ['base'] };
  const next = { id: 'next', clock: 3, hash: 'next-hash', parents: ['left'] };
  const right = { id: 'right', clock: 4, hash: 'right-hash', parents: ['base'] };
  const stored = new Map([base, left, next, right].map((entry) => [entry.id, entry]));
  assert.equal(commonMarkdownBase([right, next], (id) => stored.get(id)), base.hash);
  stored.set(next.id, { ...next, parents: [base.id, left.id] });
  assert.equal(commonMarkdownBase([right, next], (id) => stored.get(id)), null);
  stored.set(right.id, { ...right, parents: undefined });
  assert.equal(commonMarkdownBase([right, left], (id) => stored.get(id)), null);
});
