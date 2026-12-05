import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findQuickNote, quickNoteFileName, rankQuickNotes } from '../dist/quick-notes.js';

const notes = [
  { id: 'nw', path: '项目/Network Design.md', aliases: ['网络架构'], modifiedAt: 20 },
  { id: 'old', path: '历史/Network Design.md', aliases: ['归档方案'], modifiedAt: 10 },
  { id: 'title', path: '网络架构.md', modifiedAt: 50 },
  { id: 'unicode', path: '书摘/Cafe\u0301.markdown', modifiedAt: 40 },
];

test('正文不参与匹配，实际文件名先于别名，支持按不连续字母查找', () => {
  const ranked = rankQuickNotes(notes, '网络架构', []);
  assert.deepEqual(ranked.map(({ note }) => note.id), ['title', 'nw']);
  assert.equal(ranked[1].matchedAlias, '网络架构');
  assert.equal(rankQuickNotes(notes, 'ntds', ['nw'])[0].note.id, 'nw');
  assert.deepEqual(rankQuickNotes(notes, '与文件名无关的段落', []), []);
});

test('路径区分同名笔记，空查询把最近打开的笔记放到最近修改之前', () => {
  assert.deepEqual(rankQuickNotes(notes, '历史/Network Design', []).map(({ note }) => note.id), ['old']);
  assert.deepEqual(rankQuickNotes(notes, '', ['gone', 'old', 'nw']).map(({ note }) => note.id), ['old', 'nw', 'title', 'unicode']);
  assert.equal(rankQuickNotes(notes, 'Café', [])[0].note.id, 'unicode');
});

test('新建候选检测同目录同名文件，拒绝路径和跨平台无效名称', () => {
  assert.equal(quickNoteFileName('  新资料  '), '新资料.md');
  assert.equal(quickNoteFileName('CAFÉ.MARKDOWN'), 'CAFÉ.MARKDOWN');
  assert.equal(quickNoteFileName('旧笔记.mkd'), '旧笔记.mkd');
  assert.equal(findQuickNote(notes, '历史', 'Network Design.md')?.id, 'old');
  assert.equal(findQuickNote(notes, '项目', 'network design.md')?.id, 'nw');
  assert.equal(findQuickNote(notes, '书摘', 'Café.md')?.id, 'unicode');
  assert.equal(findQuickNote(notes, '', 'Network Design.md'), undefined);
  for (const name of ['../外部', '项目/规划', '.隐私', '..', 'CON', 'NUL.md', '名称?.md', '结束.', '过'.repeat(100)]) {
    assert.equal(quickNoteFileName(name), undefined, name);
  }
});

test('区分仅大小写不同的目录，在多个匹配中优先选择路径字面相同的文件', () => {
  const paths = [
    { id: 'earlier', path: 'work/Notes.md', modifiedAt: 30 },
    { id: 'case-folded', path: 'Work/notes.md', modifiedAt: 20 },
    { id: 'exact', path: 'Work/Notes.md', modifiedAt: 10 },
  ];
  assert.equal(findQuickNote(paths.slice(0, 1), 'Work', 'Notes.md'), undefined);
  assert.equal(findQuickNote(paths, 'Work', 'Notes.md')?.id, 'exact');
  assert.equal(rankQuickNotes(paths, 'Work/Notes.md', [])[0].note.id, 'exact');
});
