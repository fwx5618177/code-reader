import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launch, reloadWithData, waitFor } from './cdp.mjs';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'code-reader-vault-bookmarks-')));
const source = join(root, '资料');
const file = '资料/书签原稿.md';
const renamed = '资料/旧稿已重命名.md';
const panel = 'dialog[aria-label="知识库书签"]';
const toggle = 'button[aria-label="知识库书签"]';
const note = '[class*=splitEditor] .ProseMirror';
let app;

async function openPanel() {
  await waitFor(() => app.exists(toggle));
  await app.click(toggle);
  await waitFor(() => app.exists(`${panel}[open]`));
}

function field(label, value, tag = 'input') {
  return app.call((kind, name, text, selector) => {
    const field = document.querySelector(`${selector} ${kind}[aria-label="${name}"]`);
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value').set.call(field, text);
    field.dispatchEvent(new Event(kind === 'select' ? 'change' : 'input', { bubbles: true }));
  }, tag, label, value, panel);
}

function click(title) {
  return app.click(`${panel} button`, { text: title });
}

try {
  mkdirSync(source);
  writeFileSync(join(root, file), '# 研究摘要\n\n保留原目录内容。\n');
  app = await launch({ debugPort: 0, prepareUserData(userData) {
    const createdAt = new Date().toISOString();
    mkdirSync(join(userData, 'config'));
    writeFileSync(join(userData, 'config', 'workspaces.json'), JSON.stringify({
      version: 1, currentId: 'bookmarks-e2e', workspaces: [{ id: 'bookmarks-e2e', folderPath: root, name: '书签验收',
        color: 'accent', createdAt, lastOpenedAt: createdAt }],
    }));
  } });
  await reloadWithData(app);
  const entry = await waitFor(() => app.row('SELECT id FROM knowledge_items WHERE title = ?', ['书签原稿.md']));
  await openPanel();
  await field('书签目标', file);
  await field('标题或块 ID', '研究摘要');
  await field('书签显示名称', '原始笔记');
  await field('书签分组', '研究');
  await click('添加书签');
  await click('原始笔记');
  await waitFor(async () => (await app.text(note))?.includes('保留原目录内容。'));

  renameSync(join(root, file), join(root, renamed));
  await waitFor(async () => (await app.row('SELECT title FROM knowledge_items WHERE id = ?', [entry.id]))?.title === '旧稿已重命名.md');
  await reloadWithData(app);
  await openPanel();
  assert.match(await app.text(panel), /研究/);
  await waitFor(() => app.call((selector, path) => [...document.querySelectorAll(`${selector} li > button`)]
    .some((button) => button.textContent === '原始笔记' && button.title === path), panel, renamed), { message: '书签应保存重命名后的可移植路径' });
  await click('原始笔记');
  await waitFor(async () => (await app.text(note))?.includes('保留原目录内容。'));
  assert.equal(await app.exists(panel), false);

  await openPanel();
  const query = 'content:"保留原目录内容"';
  await field('书签类型', 'search', 'select');
  await field('书签目标', query);
  await click('添加书签');
  await click(query);
  await waitFor(() => app.call((query) => document.querySelector('input[aria-label="搜索"]')?.value === query &&
    document.querySelector('[aria-label="搜索模式"] [role="tab"][aria-selected="true"]')?.textContent === '知识库查询', query));
  await waitFor(() => app.call(() => [...document.querySelectorAll('[role="option"]')]
    .some((result) => result.textContent.includes('旧稿已重命名'))));
  await app.press('Escape');

  await openPanel();
  await field('书签类型', 'folder', 'select');
  await field('书签目标', '资料');
  await field('书签显示名称', '研究目录');
  await click('添加书签');
  await click('研究目录');
  await waitFor(async () => (await app.text('.main-content'))?.includes('旧稿已重命名'));
  console.log('知识库书签：标题跳转、重命名与重启后打开、按原语法重新查询、跳至目录均已验证。');
} finally {
  await app?.close();
  rmSync(root, { recursive: true, force: true });
}
