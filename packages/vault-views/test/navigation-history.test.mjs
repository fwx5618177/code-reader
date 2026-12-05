import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createNavigationHistory, findNavigationStep, goToNavigationStep, recordNavigation, replaceCurrentNavigation,
} from '../dist/navigation-history.js';

const equals = (a, b) => a.path === b.path && a.anchor === b.anchor;
const record = (history, path, anchor) => recordNavigation(history, { path, anchor }, equals);

test('回退后前进保留原分支，打开新条目后改走新分支', () => {
  let history = record(record(record(createNavigationHistory(), 'a'), 'b'), 'c');
  const previous = findNavigationStep(history, -1);
  assert.equal(previous?.entry.path, 'b');
  history = goToNavigationStep(history, previous.index);
  assert.equal(findNavigationStep(history, 1)?.entry.path, 'c');
  assert.equal(record(history, 'b'), history);
  history = record(history, 'd');
  assert.deepEqual(history.entries.map((entry) => entry.path), ['a', 'b', 'd']);
  assert.equal(findNavigationStep(history, 1), undefined);
});

test('跳过不可访问的记录，同文件的不同引用位置独立保留', () => {
  let history = record(record(record(record(createNavigationHistory(), 'a', '起点'), 'a', '下文'), 'b'), 'c');
  const previous = findNavigationStep(history, -1, (entry) => entry.path !== 'b');
  assert.equal(previous?.entry.anchor, '下文');
  history = goToNavigationStep(history, previous.index);
  const updated = replaceCurrentNavigation(history, { ...previous.entry, scroll: 230 });
  assert.equal(history.entries[history.index].scroll, undefined);
  assert.equal(updated.entries[updated.index].scroll, 230);
  assert.equal(findNavigationStep(updated, -1)?.entry.anchor, '起点');
  assert.equal(findNavigationStep(updated, 1, (entry) => entry.path !== 'b')?.entry.path, 'c');
});

test('限制历史长度，越界移动保留当前记录', () => {
  let history = createNavigationHistory();
  for (let index = 0; index < 120; index += 1) history = record(history, `note-${index}`);
  assert.equal(history.entries.length, 80);
  assert.equal(history.entries[0].path, 'note-40');
  assert.equal(history.entries[history.index].path, 'note-119');
  assert.equal(goToNavigationStep(history, -1), history);
  assert.equal(goToNavigationStep(history, Infinity), history);
});
