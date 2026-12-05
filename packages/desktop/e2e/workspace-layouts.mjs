import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CTRL, META, SHIFT, launch, reloadWithData, waitFor } from './cdp.mjs';

const vault = realpathSync(mkdtempSync(join(tmpdir(), 'code-reader-layouts-')));
const toggle = 'button[aria-label="工作区布局"]';
const dialog = 'dialog[aria-label="工作区布局"]';
const ratio = '[role="separator"][aria-label="调整分栏宽度"]';
const sidebar = '[role="separator"][aria-label="调整侧栏宽度"]';
const mod = process.platform === 'darwin' ? META : CTRL;
let app;

async function openDocument(title) {
  await app.press('p', { modifiers: mod });
  await waitFor(() => app.exists('input[aria-label="搜索"]'));
  await app.call(() => {
    const input = document.querySelector('input[aria-label="搜索"]');
    input.focus();
    input.select();
  });
  await app.type(title);
  await waitFor(() => app.call((name) => {
    const item = [...document.querySelectorAll('[role="option"]')].find((option) => option.textContent.includes(name));
    if (!item) return false;
    item.click();
    return true;
  }, title));
}

async function showLayouts() {
  await waitFor(() => app.exists(toggle), { message: '工作区布局入口没有出现' });
  await app.click(toggle);
  await waitFor(() => app.exists(`${dialog}[open]`));
}

async function nameLayout(name, action = '保存当前布局') {
  await waitFor(() => app.exists(`${dialog} button[type="submit"]:enabled`));
  await app.call((selector, value) => {
    const input = document.querySelector(`${selector} input[aria-label="布局名称"]`);
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }, dialog, name);
  await app.click(`${dialog} button`, { text: action });
}

async function loadLayout(name) {
  await app.click(`${dialog} button[aria-label="加载 ${name}"]`);
  await waitFor(async () => !await app.exists(dialog));
}

async function adjust(handle, key) {
  await app.call((selector) => document.querySelector(selector).focus(), handle);
  await app.press(key, { code: key });
  return app.call((selector) => document.querySelector(selector).getAttribute('aria-valuenow'), handle);
}

try {
  const left = '调研材料';
  const right = '论文草稿';
  writeFileSync(join(vault, left + '.md'), '# 调研资料\n\n甲栏正文\n');
  writeFileSync(join(vault, right + '.md'), '# 论文正文\n\n待保存的段落\n');
  app = await launch({ debugPort: 0, prepareUserData(userData) {
    const now = new Date().toISOString();
    mkdirSync(join(userData, 'config'));
    writeFileSync(join(userData, 'config', 'workspaces.json'), JSON.stringify({
      version: 1, currentId: 'layout-e2e', workspaces: [{ id: 'layout-e2e', folderPath: vault,
        name: '布局验收', color: 'accent', createdAt: now, lastOpenedAt: now }],
    }));
  } });
  await reloadWithData(app);
  await showLayouts();
  await nameLayout('知识库资料');
  await app.click(`${dialog} button`, { text: '关闭' });
  await openDocument(left);
  await waitFor(() => app.exists('button[title^="向右分栏"]'));
  await app.click('button[title^="向右分栏"]');
  await openDocument(right);
  await waitFor(() => app.exists(ratio));
  const ratioSize = await adjust(ratio, 'ArrowRight');
  const sidebarSize = await adjust(sidebar, 'ArrowRight');
  await app.click('.writing-footer button[title^="预览"]');
  await showLayouts();
  await nameLayout('双栏论文');
  await app.click(`${dialog} button`, { text: '关闭' });
  assert.notEqual(await adjust(ratio, 'ArrowLeft'), ratioSize);
  assert.notEqual(await adjust(sidebar, 'ArrowLeft'), sidebarSize);
  await showLayouts();
  await loadLayout('知识库资料');
  await waitFor(async () => !await app.exists(ratio));
  const initialProcess = app.child.pid;
  app = await app.restart();
  assert.notEqual(app.child.pid, initialProcess);
  await waitFor(() => app.exists(toggle));
  await app.press('P', { modifiers: mod | SHIFT, code: 'KeyP' });
  const palette = '[role="dialog"][aria-label="输入命令名称"]';
  await waitFor(() => app.exists(palette));
  await app.type('管理工作区布局');
  await waitFor(() => app.exists(`${palette} [role="option"]`));
  await app.press('Enter');
  await waitFor(() => app.exists(`${dialog}[open]`));
  await app.click(`${dialog} button[aria-label="改名 双栏论文"]`);
  await nameLayout('论文校对', '保存新名称');
  await loadLayout('论文校对');
  await waitFor(() => app.exists(ratio));
  assert.equal(await app.call((selector) => document.querySelector(selector).getAttribute('aria-valuenow'), ratio), ratioSize);
  assert.equal(await app.call((selector) => document.querySelector(selector).getAttribute('aria-valuenow'), sidebar), sidebarSize);
  assert(await app.call(() => document.querySelector('.writing-footer button[title^="预览"]')?.getAttribute('aria-pressed') === 'true'));
  assert(await app.exists('[role="tab"][title="调研材料"]'));
  assert(await app.exists('[role="tab"][title="论文草稿"]'));

  await app.click('.writing-footer button[title="编辑"]');
  const rightEditor = '[class*=splitEditor] section[class*=pane] .ProseMirror';
  await app.call((selector) => {
    const editor = [...document.querySelectorAll(selector)].at(-1);
    editor.focus();
    const range = document.createRange();
    range.selectNodeContents(editor.lastElementChild);
    range.collapse(false);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  }, rightEditor);
  await app.type('切换前的编辑');
  await showLayouts();
  await loadLayout('知识库资料');
  assert(readFileSync(join(vault, right + '.md'), 'utf8').includes('切换前的编辑'));

  rmSync(join(vault, right + '.md'));
  await waitFor(async () => !(await app.row('SELECT id FROM knowledge_items WHERE title = ? AND is_deleted = 0', [right + '.md'])));
  await showLayouts();
  await loadLayout('论文校对');
  await waitFor(() => app.exists('[role="tab"][title="调研材料"]'));
  assert.equal(await app.exists('[role="tab"][title="论文草稿"]'), false);
  await showLayouts();
  await nameLayout('论文校对', '更新同名布局');
  assert(await app.exists(`${dialog} button[aria-label="加载 论文校对"]`));
  await app.click(`${dialog} button[aria-label="删除 论文校对"]`);
  await waitFor(async () => !await app.exists(`${dialog} button[aria-label="加载 论文校对"]`));
  console.log('工作区布局：命令入口、模式切换、双栏标签与视图、宽度、重启保持、保存编辑、文件删除后的恢复和布局管理均已验证。');
} finally {
  await app?.close();
  rmSync(vault, { recursive: true, force: true });
}
