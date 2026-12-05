import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CTRL, META, SHIFT, launch, reloadWithData, waitFor } from './cdp.mjs';

const vault = realpathSync(mkdtempSync(join(tmpdir(), 'code-reader-navigation-')));
const removed = mkdtempSync(join(tmpdir(), 'code-reader-navigation-removed-'));
const mod = process.platform === 'darwin' ? META : CTRL;
const back = 'button[aria-label="导航后退"]';
const forward = 'button[aria-label="导航前进"]';
const editor = '.ProseMirror';
const activeTab = (title) => `[role="tab"][aria-selected="true"][title="${title}"]`;
let app;

async function open(title) {
  await app.press('p', { modifiers: mod });
  const input = 'input[aria-label="搜索"]';
  await waitFor(() => app.exists(input));
  await app.call((selector) => document.querySelector(selector).select(), input);
  await app.type(title);
  await waitFor(() => app.call((name) => {
    const result = [...document.querySelectorAll('[role="option"]')].find((element) =>
      element.querySelector('[class*=resultTitle]')?.textContent.trim().replace(/\.md$/iu, '') === name);
    if (!result) return false;
    result.click();
    return true;
  }, title));
}

try {
  const filler = Array.from({ length: 45 }, (_, index) => `第 ${index + 1} 段档案内容。`).join('\n\n');
  writeFileSync(join(vault, '调研入口.md'), `# 调研入口\n\n${filler}\n\n[[论文材料#参考章节]]\n\n[[#复核记录]]\n\n${filler}\n\n## 复核记录\n\n复核来源。\n\n${filler}\n`);
  writeFileSync(join(vault, '论文材料.md'), `# 论文材料\n\n${filler}\n\n## 参考章节\n\n原始证据。\n\n${filler}\n`);
  writeFileSync(join(vault, '其他笔记.md'), '# 其他笔记\n\n新的导航分支。\n');
  app = await launch({ debugPort: 0, prepareUserData(userData) {
    const now = new Date().toISOString();
    mkdirSync(join(userData, 'config'));
    writeFileSync(join(userData, 'config', 'workspaces.json'), JSON.stringify({
      version: 1, currentId: 'navigation-e2e', workspaces: [{ id: 'navigation-e2e', folderPath: vault,
        name: '导航验收', color: 'accent', createdAt: now, lastOpenedAt: now }],
    }));
  } });
  await app.sql('INSERT INTO knowledge_items (id, title, type, content) VALUES (?, ?, ?, ?)', [
    'navigation-reading-example', '阅读来源', 'document', '可交叉阅读的原文。\n\n[[论文材料#参考章节]]',
  ]);
  await reloadWithData(app);
  await open('调研入口');
  await waitFor(() => app.exists(`${editor} [data-wiki-heading="参考章节"]`));
  const scrollArea = '[data-navigation-viewport="source"]';
  const initial = await app.call((selector) => {
    const link = document.querySelector(`${selector} [data-wiki-heading="参考章节"]`);
    const scroller = link.closest(selector);
    link.scrollIntoView({ block: 'center' });
    return scroller.scrollTop;
  }, scrollArea).catch(() => 0);
  await app.mouseClick(`${editor} [data-wiki-heading="参考章节"]`);
  await waitFor(() => app.exists(activeTab('论文材料')));
  await waitFor(() => app.exists(`${back}:enabled`), { message: '打开引用后没有可用的后退按钮' });
  assert(initial > 300, '来源笔记应处于滚动后的引用位置');
  await waitFor(() => app.call(() => document.querySelector('.ProseMirror h2')?.getBoundingClientRect().top < innerHeight));
  await app.call(() => {
    const element = document.querySelector('.ProseMirror p');
    const range = document.createRange();
    range.selectNodeContents(element);
    range.collapse(false);
    const selection = getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    element.closest('.ProseMirror').focus();
  });
  await app.type('切换前的草稿');
  await app.click(back);
  await waitFor(() => app.exists(activeTab('调研入口')));
  await waitFor(() => app.call((selector, position) => Math.abs((document.querySelector(selector)?.scrollTop ?? 0) - position) < 8,
    scrollArea, initial), { message: '后退没有回到来源笔记的滚动位置' });
  assert(readFileSync(join(vault, '论文材料.md'), 'utf8').includes('切换前的草稿'));

  await app.press('P', { modifiers: mod | SHIFT, code: 'KeyP' });
  await waitFor(() => app.exists('input[placeholder="输入命令名称"]'));
  await app.type('导航前进');
  await app.press('Enter');
  await waitFor(() => app.exists(activeTab('论文材料')));
  await app.click(back);
  await waitFor(() => app.exists(activeTab('调研入口')));
  const localLink = `${editor} [data-wiki-heading="复核记录"]`;
  await waitFor(() => app.exists(localLink), { message: '来源笔记正文还未恢复' });
  await app.call((selector) => {
    window.addEventListener('pointerdown', () => {
      window.localLinkScrollBeforeClick = document.querySelector(selector)?.scrollTop;
    }, { once: true, capture: true });
  }, scrollArea);
  await app.mouseClick(localLink);
  const beforeLocal = await app.call(() => window.localLinkScrollBeforeClick);
  assert(Number.isFinite(beforeLocal), '应读取点击同文档链接时的实际滚动位置');
  await waitFor(() => app.call((selector, before) => document.querySelector(selector).scrollTop > before + 400,
    scrollArea, beforeLocal), { message: '同一文件内的标题没有定位到下文' });
  await app.click(back);
  await waitFor(() => app.call((selector, before) => Math.abs(document.querySelector(selector)?.scrollTop - before) < 8,
    scrollArea, beforeLocal), { message: `同一文件的导航后退没有回到点击时的位置 ${beforeLocal}` });
  assert(await app.exists(activeTab('调研入口')));
  await open('阅读来源');
  await waitFor(() => app.exists('[data-page-preview-source="navigation-reading-example"]'));
  assert.equal(await app.exists(`${forward}:enabled`), false, '新跳转应该清除旧的前进分支');
  await app.click(back);
  await waitFor(() => app.exists(activeTab('调研入口')));
  await app.click(forward);
  await waitFor(() => app.exists('[data-page-preview-source="navigation-reading-example"]'));
  await app.click(back);
  await waitFor(() => app.exists(activeTab('调研入口')));
  await open('其他笔记');
  await waitFor(() => app.exists(activeTab('其他笔记')));
  await open('论文材料');
  await waitFor(() => app.exists(activeTab('论文材料')));
  await open('阅读来源');
  await waitFor(() => app.exists('[data-page-preview-source="navigation-reading-example"]'));
  renameSync(join(vault, '论文材料.md'), join(removed, '论文材料.md'));
  appendFileSync(join(vault, '其他笔记.md'), '\n外部刷新标记。\n');
  await waitFor(async () => !(await app.row('SELECT id FROM knowledge_items WHERE title = ? AND is_deleted = 0', ['论文材料.md'])),
    { message: '文件夹索引没有看到外部移除' });
  await waitFor(() => app.exists(`${back}[title="后退到 其他笔记"]`), { message: '导航没有跳过已删除的中间记录' });
  await app.click(back);
  await waitFor(() => app.exists(activeTab('其他笔记')));
  await app.click(back);
  await waitFor(() => app.exists(activeTab('调研入口')));
  await app.click(back);
  await waitFor(() => app.exists('.knowledge-content'), { message: '继续后退没有回到知识库首页' });
  assert.equal(await app.exists(`${back}:enabled`), false);
  console.log('导航历史：双链和同文档引用、恢复位置、保存草稿、键盘命令、跨三种模式、替换分支和跳过删除文件均已验证。');
} finally {
  await app?.close();
  rmSync(vault, { recursive: true, force: true });
  rmSync(removed, { recursive: true, force: true });
}
