import assert from 'node:assert/strict';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { waitFor } from './cdp.mjs';

export const canvasName = '项目画布.canvas';
const editor = '[aria-label="画布编辑器"]';
const inspector = '[aria-label="画布属性"]';
const fixture = {
  nodes: [
    { id: 'group', type: 'group', x: -32, y: -36, width: 732, height: 305, label: '项目资料', color: '6' },
    { id: 'plan', type: 'text', x: 16, y: 20, width: 284, height: 172, text: '## 画布原文', importedProperty: true },
    { id: 'reference', type: 'file', x: 332, y: 20, width: 312, height: 198, file: '本地资料.md', subpath: '#从文件打开' },
    { id: 'cover', type: 'file', x: 16, y: 220, width: 280, height: 110, file: '附件路径/封面.png' },
  ],
  edges: [
    { id: 'existing', fromNode: 'plan', fromSide: 'right', toNode: 'reference', toSide: 'left', label: '资料来源' },
  ],
  extension: { origin: '互通测试' },
};

export function seedCanvas(root) {
  writeFileSync(join(root, canvasName), JSON.stringify({ ...fixture, preciseValue: 'number marker' }, null, 2)
    .replace('"number marker"', '9007199254740993'));
}

export async function checkCanvas(app, root, openByTitle) {
  const filePath = join(root, canvasName);
  const load = () => JSON.parse(readFileSync(filePath, 'utf8'));
  const card = (id) => `[data-canvas-node="${id}"]`;
  const header = (id) => `${card(id)} button[aria-label^="选择"]`;
  const save = () => app.click(`${editor} button[aria-label="保存画布"]`);
  await openByTitle(app, '项目画布');
  await waitFor(async () => (await app.text(card('plan')))?.includes('画布原文'), { message: '原目录画布未打开' });
  await waitFor(async () => (await app.text(card('reference')))?.includes('原文件中的正文。'), { message: '文件卡片未呈现笔记' });
  assert.doesNotMatch(await app.text(card('reference')), /tags:/);
  await waitFor(() => app.call(() => document.querySelector('[data-canvas-node="cover"] img')?.naturalWidth === 2),
    { message: '画布未加载原目录图片' });
  await app.click('[role="tab"][title="出链"]');
  await waitFor(() => app.call(() => {
    const panel = document.querySelector('[role="tab"][title="出链"]')?.closest('aside');
    return panel?.textContent.includes('本地资料') && panel.textContent.includes('封面.png');
  }), { message: '出链面板未显示画布引用' });
  await app.click('aside:has([role="tab"][title="出链"]) button[title="关闭面板"]');
  await app.click(`${editor} button[aria-label="适应画布"]`);
  await app.mouseDrag(header('plan'), 71);
  await save();
  const moved = await waitFor(() => load().nodes.find((node) => node.id === 'plan' && node.x > 50),
    { message: '拖动卡片没有保存到源文件' }).catch(async (error) => {
    const rendered = await app.call((selector) => {
      const node = document.querySelector(selector);
      return { x: node?.style.left, selected: node?.getAttribute('data-selected') };
    }, card('plan'));
    const diskX = load().nodes.find((node) => node.id === 'plan')?.x;
    const saveError = await app.text(`${editor} [role="alert"]`);
    throw new Error(`画布卡片状态 ${JSON.stringify({ rendered, diskX, saveError })}`, { cause: error });
  });
  assert.equal(moved.y, fixture.nodes[1].y);
  assert.equal(moved.importedProperty, true);
  assert.deepEqual(load().extension, fixture.extension);
  assert.match(readFileSync(filePath, 'utf8'), /"preciseValue": 9007199254740993/);

  await app.click(header('plan'));
  await app.call((selector) => {
    const input = document.querySelector(selector);
    input.focus();
    input.select();
  }, `${inspector} textarea`);
  await app.type('## 应用内编辑');
  await save();
  await waitFor(() => load().nodes.find((node) => node.id === 'plan').text === '## 应用内编辑',
    { message: '保存画布时属性面板中的文字没有写回源文件' });
  await app.click(`${editor} button`, { text: '连线' });
  await app.mouseClick(header('cover'));
  await save();
  const connected = await waitFor(() => {
    const board = load();
    return board.edges.length === 2 && board.nodes.find((node) => node.id === 'plan').text === '## 应用内编辑' && board;
  }, { message: '卡片内容或新增连线没有保存到源文件' });
  assert.equal(connected.edges[1].fromNode, 'plan');
  assert.equal(connected.edges[1].toNode, 'cover');
  await app.click(`${editor} button[aria-label="撤销"]`);
  await save();
  await waitFor(() => load().edges.length === 1, { message: '撤销后连线仍存在' });
  await app.click(`${editor} button[aria-label="重做"]`);
  await save();
  await waitFor(() => load().edges.length === 2, { message: '重做后连线没有恢复' });

  const external = readFileSync(filePath, 'utf8').replace('## 应用内编辑', '## 外部更新');
  writeFileSync(filePath, external);
  await waitFor(async () => (await app.text(card('plan')))?.includes('外部更新'), { message: '已打开的画布没有应用外部更新' });
  const cover = '附件路径/封面.png';
  const renamedCover = '附件路径/展板封面.png';
  renameSync(join(root, cover), join(root, renamedCover));
  await waitFor(() => load().nodes.find((node) => node.id === 'cover').file === renamedCover,
    { message: '附件外部重命名后，画布仍引用旧路径' });
  assert.match(readFileSync(filePath, 'utf8'), /"preciseValue": 9007199254740993/);
  renameSync(join(root, renamedCover), join(root, cover));
  await waitFor(() => load().nodes.find((node) => node.id === 'cover').file === cover,
    { message: '画布文件卡片没有跟随原文件恢复名称' });
  await app.click(`${card('reference')} button`, { text: '本地资料.md#从文件打开' });
  await waitFor(async () => (await app.text('[class*=splitEditor] .ProseMirror'))?.includes('原文件中的正文。'),
    { message: '画布文件卡片没有打开关联笔记' });

  await app.click('button[title^="新建文档"], button[title^="在当前文件夹中新建文档"]');
  await waitFor(() => app.exists('[class*=fileTypeOption]'));
  await app.call(() => [...document.querySelectorAll('button')].find((button) =>
    button.querySelector('[class*=fileTypeName]')?.textContent === '画布').click());
  const created = await waitFor(() => app.row('SELECT id, content FROM knowledge_items WHERE title = ?', ['无标题.canvas']),
    { message: '界面没有创建新的画布' });
  assert.deepEqual(JSON.parse(created.content), { nodes: [], edges: [] });
  assert.deepEqual(JSON.parse(readFileSync(join(root, '无标题.canvas'), 'utf8')), { nodes: [], edges: [] });
  await app.invoke('db:run', 'UPDATE knowledge_items SET title = ? WHERE id = ?', ['计划.v2', created.id], { itemId: created.id });
  assert.deepEqual(JSON.parse(readFileSync(join(root, '计划.v2.canvas'), 'utf8')), { nodes: [], edges: [] });
  console.log('文件夹知识库：打开原目录画布，编辑卡片、移动、连线、撤销重做、打开引用、接收外部更新与新建画布。');
}
