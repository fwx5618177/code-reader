import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dailyNoteCandidatePaths, dailyNotePath, findDailyNotePath, readDailyNoteSettings,
  saveDailyNoteSettings } from '../dist/daily-notes.js';
import { createObsidianDailyNoteDateLookup, parseObsidianDailyNoteSettings } from '../dist/obsidian-daily-notes.js';

test('Obsidian 的默认日记文件和常用数字格式保留原路径', () => {
  const defaults = parseObsidianDailyNoteSettings('{}', []);
  assert.deepEqual(defaults, { directory: '', format: 'YYYY-MM-DD', template: '' });
  assert.equal(dailyNotePath('2026-12-06', defaults), '2026-12-06.md');
  const options = parseObsidianDailyNoteSettings('\ufeff{"folder":"日志/","format":"YYYY/MM/[记录]-YYYYMMDD","template":"模板/Café"}',
    ['归档/Café.md', '模板/Cafe\u0301.md']);
  assert.deepEqual(options, { directory: '日志', format: 'YYYY/MM/[记录]-YYYYMMDD', template: '模板/Cafe\u0301.md' });
  assert.equal(dailyNotePath('2026-12-06', options), '日志/2026/12/记录-20261206.md');
  for (const [format, path] of [
    ['YYYY/MMMM/DD', '2026/December/06.md'],
    ['YYYY-MM-DD dddd', '2026-12-06 Sunday.md'],
    ['YYYY/DDDo', '2026/340th.md'],
  ]) {
    assert.equal(dailyNotePath('2026-12-06', parseObsidianDailyNoteSettings(JSON.stringify({ format }), [])), path);
  }
});

test('没有扩展名的模板沿用实际的 Markdown 扩展名，缺失时保留待确认的路径', () => {
  assert.equal(parseObsidianDailyNoteSettings('{"template":"模板/每日"}', ['模板/每日.markdown']).template, '模板/每日.markdown');
  assert.equal(parseObsidianDailyNoteSettings('{"template":"模板/每日"}', ['归档/每日.md']).template, '模板/每日.md');
  assert.throws(() => parseObsidianDailyNoteSettings('{"template":"模板/每日"}', ['模板/每日.markdown', '模板/每日.mkd']), /多个/u);
});

test('配置无效、超出库目录或使用未兼容日期格式时明确提示', () => {
  for (const source of ['[1]', '{破损', '{"template":12}', '{"template":"../外部"}', '{"folder":"/外部"}', '{"format":"YYYY-MM"}']) {
    assert.throws(() => parseObsidianDailyNoteSettings(source, []));
  }
  for (const format of ['YYYY/MM/DD HH-mm', 'YYYYYYYY-MM-DD']) {
    assert.throws(() => parseObsidianDailyNoteSettings(JSON.stringify({ format }), []), /日期格式/u);
  }
});

test('仅识别同一配置生成的真实日期，有重复日期令牌时必须一致', () => {
  const options = parseObsidianDailyNoteSettings('{"folder":"日志/旧","format":"YYYY/MM/[备忘.]-YYYYMMDD"}', []);
  const dateOf = createObsidianDailyNoteDateLookup(options);
  assert.equal(dateOf('日志/旧/2026/03/备忘.-20260304.md'), '2026-03-04');
  assert.equal(dateOf('日志/旧/2026/03/备忘.-20260404.md'), undefined);
  assert.equal(dateOf('日志/旧/2026/02/备忘.-20260230.md'), undefined);
  assert.equal(dateOf('日志/新/2026/03/备忘.-20260304.md'), undefined);
});

test('复制导入的日记改名后仍先查找原件，改规则后保留索引，并拒绝越过目标目录', () => {
  const data = new Map();
  const storage = { getItem: (key) => data.get(key) ?? null, setItem: (key, value) => data.set(key, value) };
  const original = { directory: '导入 · Obsidian · Café/日记', format: 'YYYY-MM-DD', template: '' };
  const canonical = `${original.directory}/2026-12-06.md`;
  const renamed = `${original.directory.normalize('NFD')}/2026-12-06 (2).md`;
  saveDailyNoteSettings('copy', original, storage, { [canonical]: renamed,
    [`${original.directory}/2026-12-07.md`]: '其他目录/2026-12-07 (2).md' });
  const stored = readDailyNoteSettings('copy', storage);
  assert.deepEqual(dailyNoteCandidatePaths('2026-12-06', stored).slice(0, 2), [canonical, renamed]);
  assert.equal(findDailyNotePath('2026-12-06', stored, [renamed]), renamed);
  assert.equal(findDailyNotePath('2026-12-06', stored, [renamed, canonical]), canonical);
  assert.equal(findDailyNotePath('2026-12-07', stored, ['其他目录/2026-12-07 (2).md']), undefined);
  saveDailyNoteSettings('copy', { ...original, directory: '后续日记' }, storage);
  assert.equal(findDailyNotePath('2026-12-06', readDailyNoteSettings('copy', storage), [renamed]), renamed);
  assert.equal(findDailyNotePath('2026-12-06', readDailyNoteSettings('other', storage), [renamed]), undefined);
});
