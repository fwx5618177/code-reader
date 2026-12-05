import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readBaseProperties } from '../dist/base-properties.js';
import { dailyNoteContent } from '../dist/daily-note-template.js';
import {
  dailyNoteCandidatePaths, dailyNotePath, findDailyNotePath, localDayKey,
  readDailyNoteSettings, saveDailyNoteSettings,
} from '../dist/daily-notes.js';

const day = '2027-03-06';
const settings = { directory: '日志', format: 'YYYY/MM/YYYY-MM-DD', template: '模板/日记.md', previous: [] };

test('按选定的本地日期生成目录和文件名，拒绝不能唯一定位日记或跨目录的格式', () => {
  assert.equal(localDayKey(new Date(2027, 2, 6, 23)), day);
  assert.equal(dailyNotePath(day, settings), '日志/2027/03/2027-03-06.md');
  assert.equal(dailyNotePath(day, { directory: '', format: 'YYYY/MM/[日记] DD.md' }), '2027/03/日记 06.md');
  for (const format of ['YYYY-MM', 'YYYY/MM/../DD', 'YYYY/MM/.内务/DD', '/YYYY/MM/DD', '[YYYY] MM-DD']) {
    assert.throws(() => dailyNotePath(day, { directory: '', format }));
  }
  assert.throws(() => dailyNotePath('2027-02-29', settings), /日期无效/);
});

test('同一知识库换命名规则后保留日记线索，原目录不存在时查找早期日记', () => {
  const map = new Map();
  const storage = { getItem: (key) => map.get(key) ?? null, setItem: (key, value) => map.set(key, value) };
  saveDailyNoteSettings('a', settings, storage);
  saveDailyNoteSettings('a', { directory: '日记', format: 'YYYY-MM-DD', template: '' }, storage);
  const saved = readDailyNoteSettings('a', storage);
  assert.deepEqual(dailyNoteCandidatePaths(day, saved), ['日记/2027-03-06.md', '日志/2027/03/2027-03-06.md', '日记 2027-03-06.md']);
  assert.equal(findDailyNotePath(day, saved, ['日志/2027/03/2027-03-06.md']), '日志/2027/03/2027-03-06.md');
  assert.equal(findDailyNotePath(day, saved, ['旧目录/日记 2027-03-06.md']), '旧目录/日记 2027-03-06.md');
  assert.equal(readDailyNoteSettings('b', storage).directory, '');
  assert.throws(() => findDailyNotePath(day, readDailyNoteSettings('b', storage), ['日记 2027-03-06.md', '旧目录/日记 2027-03-06.md'], { strictLegacy: true }), /多篇/);
});

test('日记模板使用所选日期，保留原有属性和任务，并补齐日记标签', () => {
  const template = '---\ntags: [工作]\nref: 原始\n---\n\n# {{title}}\n\n填写日期 {{date:YYYY/MM/DD}}，时间 {{time}}\n\n- [ ] 回顾\n';
  const result = dailyNoteContent(day, '日志/2027-03-06.md', template, new Date(2027, 10, 2, 8, 49));
  const properties = readBaseProperties(result);
  assert.deepEqual(properties.get('tags'), ['工作', '日记']);
  assert.equal(properties.get('ref'), '原始');
  assert.match(result, /# 2027-03-06\n\n填写日期 2027\/03\/06，时间 08:49\n\n- \[ \] 回顾/u);
  assert.match(dailyNoteContent(day, '日记 2027-03-06.md'), /tags: \[日记\]/u);
});
