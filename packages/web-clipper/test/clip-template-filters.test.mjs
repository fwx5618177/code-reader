import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compileClipFilter } from '../src/clip-template-filters.js';

const apply = (name, value, ...args) => compileClipFilter(name, args)(value);

test('筛选器验证已知名称、参数数量和实际字面量类型', () => {
  for (const [name, args] of [
    ['eval', []], ['constructor', []], ['trim', [1]], ['capitalize', [true]], ['safe_name', ['win']],
    ['truncate', []], ['truncate', ['5']], ['truncate', [1.5]], ['truncate', [-1]], ['truncate', [5, true]],
    ['truncatewords', [Infinity]], ['replace', ['']], ['replace', ['', 'x']], ['replace', ['x', 1]],
    ['date', []], ['date', ['YYYY-MM-DD', 'YYYY']], ['date', ['MMMM']], ['date', ['YYYY [']],
    ['default', [false]], ['indent', [-1]], ['indent', [65]], ['indent', ['4']],
  ]) assert.throws(() => compileClipFilter(name, args), /筛选器/u);
  assert.throws(() => compileClipFilter('trim', 'invalid'), /筛选器/u);
});

test('大小写、首字大写、去除首尾空白以及仅空白时使用默认值', () => {
  assert.equal(apply('trim', ' \t网页初稿\r\n '), '网页初稿');
  assert.equal(apply('lower', 'İΟΣ'), 'i\u0307ος');
  assert.equal(apply('upper', 'Straße'), 'STRASSE');
  assert.equal(apply('capitalize', 'hELLO WORLD'), 'Hello world');
  assert.equal(apply('capitalize', 'e\u0301COLE'), 'E\u0301cole');
  assert.equal(apply('default', '\u3000\n', '未命名'), '未命名');
  assert.equal(apply('default', ' 内容 ', '无内容'), ' 内容 ');
});

test('字符计数保留整组 Unicode 字形，后缀计入上限', () => {
  assert.equal(apply('truncate', 'A concise introduction', 10), 'A concise…');
  assert.equal(apply('truncate', 'A concise introduction', 12, '...'), 'A concise...');
  assert.equal(apply('truncate', 'e\u0301👩‍🔬🇨🇳更多', 3), 'e\u0301👩‍🔬…');
  assert.equal(apply('truncate', '🇨🇳超出', 1, '🇨🇳🙂'), '🇨🇳');
  assert.equal(apply('truncate', '👨‍👩‍👧‍👦❤️', 2), '👨‍👩‍👧‍👦❤️');
  assert.equal(apply('truncate', '文档', 0), '');
  assert.equal(apply('truncate', '注释', 1, ''), '注');
});

test('单词截断保留原始单词边界和内部换行', () => {
  assert.equal(apply('truncatewords', 'A concise introduction to notes', 3), 'A concise introduction…');
  assert.equal(apply('truncatewords', 'One\t two\r\nthree four', 3, '...'), 'One\t two\r\nthree...');
  assert.equal(apply('truncatewords', 'One\t two  ', 2), 'One\t two  ');
  assert.equal(apply('truncatewords', '第一 第二', 1, ''), '第一');
  assert.equal(apply('truncatewords', '第一 第二', 0), '…');
  assert.equal(apply('truncatewords', ' \n ', 0), ' \n ');
});

test('替换两端均按字面处理，缩进保留原有换行并跳过空行', () => {
  assert.equal(apply('replace', 'a.b /./g a.b', 'a.b', '$&$1'), '$&$1 /./g $&$1');
  assert.equal(apply('replace', 'one /./g two', '/./g', ''), 'one  two');
  assert.equal(apply('indent', '\n开头\r\n\r\n中间\r结尾\n'), '\n  开头\r\n\r\n  中间\r  结尾\n');
  assert.equal(apply('indent', '一\n二', 0), '一\n二');
});

test('日期只接受有效 ISO 日历时间，按 UTC 渲染关联日期及格式字面量', () => {
  assert.equal(apply('date', '2024-02-29', 'YYYY年M月D日 [UTC] HH:mm:ss'), '2024年2月29日 UTC 00:00:00');
  assert.equal(apply('date', '2024-03-01T00:05:02.123456+08:00', 'YY/MM/DD HH:mm:ss'), '24/02/29 16:05:02');
  assert.equal(apply('date', '2024-05-08T01:22', 'YYYY-MM-DD[T]HH:mm:ss[Z]'), '2024-05-08T01:22:00Z');
  assert.equal(apply('date', '0001-06-01', 'YYYY-MM-DD'), '0001-06-01');
  for (const input of ['2023-02-29', '2024-03-32', '2024-05', '05/08/2024', '2024-05-08T24:00Z',
    '2024-05-08T11:00:60Z', '2024-05-08T11:00:00+33:00', '2024-05-08T11:00-12:99']) {
    assert.equal(apply('date', input, 'YYYY-MM-DD'), '', input);
  }
});

test('URI 组件转换及不含路径语义的跨平台文件名', () => {
  assert.equal(apply('encode_uri', '你好/一段 & 70%?'), '%E4%BD%A0%E5%A5%BD%2F%E4%B8%80%E6%AE%B5%20%26%2070%25%3F');
  assert.equal(apply('decode_uri', '%E4%BD%A0%E5%A5%BD%2F%E4%B8%80%E6%AE%B5%26'), '你好/一段&');
  assert.equal(apply('decode_uri', '%E4%ZZ'), '%E4%ZZ');
  assert.throws(() => apply('encode_uri', '\ud800'), /Unicode/u);
  assert.equal(apply('safe_name', ' .CON.txt. '), '_CON.txt');
  assert.equal(apply('safe_name', 'A:记录/副本<>?  '), 'A-记录-副本-');
  assert.equal(apply('safe_name', 'Cafe\u0301'), 'Café');
  assert.equal(apply('safe_name', ' ... '), '');
  assert.equal(apply('safe_name', 'A' + ' '.repeat(80_000) + 'B'), 'A');
  const filename = apply('safe_name', '🧪'.repeat(80));
  assert.equal(new TextEncoder().encode(filename).length, 252);
  assert.equal(filename, '🧪'.repeat(63));
});

test('扩张型筛选器在替换、缩进、编码或大小写扩张越界时拒绝', () => {
  const limit = 4_194_304;
  assert.equal(apply('replace', 'x'.repeat(limit / 2), 'x', 'xx').length, limit);
  assert.throws(() => apply('replace', 'xx', 'x', '字'.repeat(limit / 2 + 1)), /过大/u);
  assert.throws(() => apply('indent', 'x\n'.repeat(70_000), 64), /过大/u);
  assert.throws(() => apply('encode_uri', '🧪'.repeat(350_000)), /过大/u);
  assert.throws(() => apply('upper', 'ß'.repeat(limit / 2 + 1)), /过大/u);
});
