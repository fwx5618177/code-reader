import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CTRL, META, launch, reloadWithData, sleep, waitFor } from './cdp.mjs';

const vault = realpathSync(mkdtempSync(join(tmpdir(), 'code-reader-page-preview-')));
const mod = process.platform === 'darwin' ? META : CTRL;
const editor = '.ProseMirror';
const noteLink = `${editor} [data-wiki-heading="重点"]`;
const card = '[role="region"][aria-label="链接预览"]';
let app;

async function hover(selector, modifiers = 0) {
  const { x, y } = await app.center(selector);
  await app.session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, modifiers });
}

async function search(title) {
  await waitFor(() => app.exists('button[aria-label="设置"]'), { message: '应用界面尚未就绪' });
  await app.press('p', { modifiers: mod });
  await waitFor(() => app.exists('input[aria-label="搜索"]'), { message: '快捷键没有打开搜索面板' });
  await app.call(() => document.querySelector('input[aria-label="搜索"]').select());
  await app.type(title);
  await waitFor(async () => (await app.text('[role="option"]'))?.includes(title));
}

try {
  mkdirSync(join(vault, '资料'));
  writeFileSync(join(vault, '入口.md'), [
    '# 入口', '[[资料/参考#重点|章节引用]]', '[[资料/参考#^takeaway|块引用]]',
    '[普通链接](资料/参考.md#重点)', '[[#本地标题]]', '[[没有这篇笔记]]', '## 本地标题', '同一笔记的章节内容',
  ].join('\n\n'));
  writeFileSync(join(vault, '资料', '参考.md'), '# 前文\n\n只属于前文。\n\n## 重点\n\n**原始资料**的结论。 ^takeaway\n\n附在本节。\n\n## 下一节\n\n只属于下一节。');
  app = await launch({ debugPort: 0, prepareUserData(userData) {
    const now = new Date().toISOString();
    mkdirSync(join(userData, 'config'));
    writeFileSync(join(userData, 'config', 'workspaces.json'), JSON.stringify({
      version: 1, currentId: 'page-preview-e2e', workspaces: [{ id: 'page-preview-e2e', folderPath: vault,
        name: '页面预览验收', color: 'accent', createdAt: now, lastOpenedAt: now }],
    }));
  } });
  await app.sql('INSERT INTO knowledge_items (id, title, type, content) VALUES (?, ?, ?, ?)', [
    'page-preview-reading-example', '阅读样例', 'document', '从阅读模式预览 [[资料/参考#重点]]。',
  ]);
  await reloadWithData(app);
  await search('入口');
  await app.click('[role="option"]');
  await waitFor(() => app.exists(noteLink));
  await hover(noteLink);
  await sleep(420);
  assert.equal(await app.exists(card), false, '编辑区无修饰键悬停时不打开预览');
  await app.session.send('Input.dispatchKeyEvent', {
    type: 'rawKeyDown', key: process.platform === 'darwin' ? 'Meta' : 'Control', modifiers: mod,
  });
  await waitFor(() => app.exists(`${card} strong`), { message: '编辑区按主修饰键悬停后没有显示章节预览' });
  assert(await app.call((selector) => {
    const bounds = document.querySelector(selector).getBoundingClientRect();
    return bounds.left >= 0 && bounds.top >= 0 && bounds.right <= innerWidth && bounds.bottom <= innerHeight;
  }, card), '链接预览应显示在窗口内');
  assert.match(await app.text(card), /原始资料的结论。.*附在本节。/s);
  assert.doesNotMatch(await app.text(card), /只属于前文|只属于下一节/);
  assert(await app.exists(noteLink), '预览期间仍停留在来源文档');
  await app.press('Escape');
  await waitFor(async () => !(await app.exists(card)));
  await app.click('.writing-footer button[title^="预览"]');
  const previewLink = '[class*=previewContent] [data-wiki-heading="^takeaway"]';
  await waitFor(() => app.exists(previewLink));
  await hover(previewLink);
  await waitFor(() => app.exists(`${card} strong`));
  assert.match(await app.text(card), /原始资料的结论/);
  assert.doesNotMatch(await app.text(card), /附在本节/);
  await hover('[class*=previewContent] a[href*=".md#"]');
  await waitFor(async () => (await app.text(card))?.includes('附在本节'));
  await hover('[class*=previewContent] [data-wiki-heading="本地标题"]');
  await waitFor(async () => (await app.text(card))?.includes('同一笔记的章节内容'));
  await hover('[class*=previewContent] [data-wiki-target="没有这篇笔记"]');
  await waitFor(async () => !(await app.exists(card)));
  await sleep(380);
  assert.equal(await app.exists(card), false);
  await search('参考');
  await hover('[role="option"]');
  await waitFor(async () => (await app.text(card))?.includes('只属于前文'));
  await app.press('Escape');
  await waitFor(async () => !(await app.exists(card)));
  assert(await app.exists('input[aria-label="搜索"]'), 'Escape 第一次只关闭链接预览');
  await app.press('Escape');
  await waitFor(async () => !(await app.exists('input[aria-label="搜索"]')));
  await hover('[class*=previewContent] [data-wiki-heading="^takeaway"]');
  await waitFor(() => app.exists(`${card} button`));
  await hover(`${card} button`);
  await sleep(250);
  await app.mouseClick(`${card} button`);
  await waitFor(() => app.exists('[role="tab"][title="参考"]'));
  await waitFor(async () => !(await app.exists(card)));

  const source = await app.row('SELECT id FROM knowledge_items WHERE title = ?', ['入口.md']);
  const backlink = `aside:has([role="tab"][title="反向链接"]) button[data-page-preview-item="${source.id}"]`;
  await waitFor(() => app.exists(backlink), { message: '没有找到指向来源笔记的反链预览入口' });
  await hover(backlink);
  await waitFor(async () => (await app.text(card))?.includes('同一笔记的章节内容'));
  await app.press('Escape');

  const fileRow = `[role="treeitem"][data-page-preview-item="${source.id}"]`;
  await waitFor(() => app.exists(fileRow));
  await hover(fileRow);
  await waitFor(async () => (await app.text(card))?.includes('同一笔记的章节内容'));
  await app.press('Escape');

  await search('阅读样例');
  await app.click('[role="option"]');
  const reader = '[data-page-preview-source="page-preview-reading-example"] [data-wiki-heading="重点"]';
  await waitFor(() => app.exists(reader), { message: '没有打开带双向链接的阅读正文' });
  await hover(reader);
  await waitFor(async () => (await app.text(card))?.includes('附在本节'));
  await app.press('Escape');
  await search('参考');
  await app.click('[role="option"]');
  await waitFor(() => app.exists(backlink));

  await app.click('button[aria-label="设置"]');
  await app.click('[class*=settingsSidebar] button', { text: '编辑器' });
  const previewSetting = 'select[aria-label="链接预览"]';
  await waitFor(() => app.exists(previewSetting));
  await app.call((selector) => {
    const setting = document.querySelector(selector);
    setting.value = 'off';
    setting.dispatchEvent(new Event('change', { bubbles: true }));
  }, previewSetting);
  await app.click('[class*=settingsHeader] button');
  await hover('[role="tab"][title="参考"]');
  await hover(backlink, mod);
  await sleep(420);
  assert.equal(await app.exists(card), false, '关闭设置后从反向链接也不再打开预览');
  app = await app.restart();
  await search('参考');
  await hover('[role="option"]', mod);
  await sleep(420);
  assert.equal(await app.exists(card), false, '退出并重新启动后仍应用关闭设置');
  console.log('链接预览：编辑组合键、章节与块、相对和同文档链接、阅读正文、文件列表、搜索和反链、打开原文及重启后的设置均已验证。');
} finally {
  await app?.close();
  rmSync(vault, { recursive: true, force: true });
}
