import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { waitFor } from './cdp.mjs';

const baseTitle = '评审清单.base';
const activeNote = '林间阅读.md';
const secondNote = '沿河阅读.md';
const folder = '书目';
const note = (score, title) =>
  `\uFEFF---\r\nstatus: 在读\r\nscore: ${score}   # 用户的行尾备注\r\ntags: [书目]\r\n---\r\n\r\n# ${title}\r\n\r\n原始正文与属性独立。\r\n`;

export function seedBase(root) {
  mkdirSync(join(root, folder));
  writeFileSync(join(root, folder, activeNote), note(5, '林间阅读'));
  writeFileSync(join(root, folder, secondNote), note(2, '沿河阅读'));
  writeFileSync(join(root, folder, '已归档.md'), note(12, '已归档').replace('status: 在读', 'status: 归档'));
  writeFileSync(join(root, folder, '读书看板.md'), '# 读书看板\n\n![[评审清单.base#跟踪]]\n');
  writeFileSync(join(root, folder, baseTitle), [
    'filters:',
    '  and:',
    '    - file.inFolder(this.file.folder)',
    "    - 'file.hasTag(\"书目\")'",
    'formulas:',
    "  rank: 'score * 2'",
    'properties:',
    '  score: {displayName: 评分}',
    '  formula.rank: {displayName: 加权}',
    'views:',
    '  - type: table',
    '    name: 跟踪',
    "    filters: 'status != \"归档\"'",
    '    order: [file.name, note.score, formula.rank]',
    '    groupBy: {property: note.status, direction: ASC}',
    '    sort: [{property: formula.rank, direction: DESC}]',
    '    summaries: {formula.rank: Sum}',
    '  - type: cards',
    '    name: 速览',
    '    order: [file.name, note.status, formula.rank]',
    '',
  ].join('\n'));
}

export async function checkBase(app, root, openByTitle) {
  const filename = join(root, folder, baseTitle);
  const target = join(root, folder, activeNote);
  const other = join(root, folder, secondNote);
  const base = '[aria-label="Base 属性视图"]';
  const table = `${base} table[aria-label="跟踪"]`;
  const getRows = () => app.call((selector) =>
    [...document.querySelectorAll(`${selector} tbody tr`)].map((row) => row.textContent), table);
  await openByTitle(app, '读书看板');
  const embedded = '[data-base-embed="table"]';
  await waitFor(async () => (await app.text(embedded))?.includes(`${activeNote}510`), { message: 'Markdown 内嵌 Base 未应用宿主上下文' });
  await app.mouseClick('.wiki-embed-title[data-wiki-target="评审清单.base"]');
  await waitFor(() => app.exists(table), { message: '没有在写作区打开原目录 Base' });
  const initial = await getRows();
  assert.deepEqual(initial, ['在读', `${activeNote}510`, `${secondNote}24`, '14']);

  await app.click(`${table} button[aria-label="编辑评分 · ${activeNote}"]`);
  await waitFor(() => app.exists('[aria-label="编辑笔记属性"] textarea'));
  await app.call(() => {
    const field = document.querySelector('[aria-label="编辑笔记属性"] textarea');
    field.focus();
    field.select();
  });
  await app.type('1');
  await app.click('button', { text: '保存属性' });
  await waitFor(() => readFileSync(target, 'utf8').includes('score: 1   # 用户的行尾备注'), { message: '修改属性没有写回原笔记' });
  assert.equal(readFileSync(target, 'utf8'), note(1, '林间阅读'));
  await waitFor(async () => (await getRows())[1] === `${secondNote}24`,
    { message: '属性更新后公式或排序没有刷新' });
  writeFileSync(other, note(9, '沿河阅读'));
  await waitFor(async () => (await getRows())[1] === `${secondNote}918`, { message: '外部笔记属性更新未进入 Base' });

  await app.click(`${table} button[aria-label="编辑评分 · ${activeNote}"]`);
  const propertyEditor = '[aria-label="编辑笔记属性"]';
  await waitFor(() => app.exists(`${propertyEditor} textarea`));
  await app.type('7');
  writeFileSync(target, note(4, '林间阅读'));
  await waitFor(async () => (await getRows())[2] === `${activeNote}48`, { message: '编辑期间没有载入外部属性改动' });
  await app.click(`${propertyEditor} button`, { text: '保存属性' });
  await waitFor(async () => (await app.text(`${propertyEditor} [role="alert"]`))?.includes('属性已在其他位置修改'),
    { message: '过期属性没有提示冲突' });
  assert.equal(readFileSync(target, 'utf8'), note(4, '林间阅读'));
  await app.click(`${propertyEditor} button[aria-label="关闭属性编辑"]`);

  await app.click(`${table} th button`, { text: '评分' });
  await app.click(`${base} button[aria-label="保存 Base"]`);
  await waitFor(() => /property:\s*note.score/.test(readFileSync(filename, 'utf8')), { message: '排序设置未写回 .base' });
  await waitFor(async () => (await getRows())[1] === `${activeNote}48`, { message: '排序没有按评分切换' });

  await app.call(() => {
    const view = document.querySelector('select[aria-label="切换 Base 视图"]');
    view.value = '1';
    view.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await waitFor(() => app.exists(`${base} [data-type="cards"]`), { message: '已有卡片视图未打开' });
  await app.click(`${base} button`, { text: '源码' });
  await waitFor(() => app.exists('[aria-label="Base YAML 源码"]'));
  await app.click(`${base} button`, { text: '视图' });
  await app.click(`${base} article button`, { text: '林间阅读' });
  await waitFor(async () => (await app.text('[class*=splitEditor] .ProseMirror'))?.includes('原始正文与属性独立。'),
    { message: 'Base 行没有打开实际原笔记' });
  await app.click('button[title^="新建文档"], button[title^="在当前文件夹中新建文档"]');
  await waitFor(() => app.exists('[class*=fileTypeOption]'));
  await app.call(() => [...document.querySelectorAll('button')].find((button) =>
    button.querySelector('[class*=fileTypeName]')?.textContent === 'Base 属性视图').click());
  await waitFor(() => app.row('SELECT id FROM knowledge_items WHERE title = ?', ['无标题.base']),
    { message: '界面未创建新的 .base 文件' });
  assert.match(readFileSync(join(root, '无标题.base'), 'utf8'), /^views:\n {2}- type: table/);
  console.log('文件夹知识库：Base 的筛选、分组、公式、汇总、排序、卡片、源码、内嵌、属性回写、冲突保护与新建。');
}
