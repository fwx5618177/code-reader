import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CTRL, META, SHIFT, launch, reloadWithData, waitFor } from './cdp.mjs';

const mod = process.platform === 'darwin' ? META : CTRL;
const vault = realpathSync(mkdtempSync(join(tmpdir(), 'code-reader-quick-switcher-')));
const modal = 'dialog[aria-label="快速切换笔记"]';
const field = `${modal} [role="combobox"]`;
const option = `${modal} [role="option"]`;
const trigger = 'button[aria-label="快速切换笔记"]:enabled';
let app;

async function show(byKeyboard = true) {
  await waitFor(() => app.exists(trigger), { message: '快速切换等待知识库就绪' });
  if (byKeyboard) await app.press('o', { modifiers: mod });
  else await app.click(trigger);
  await waitFor(() => app.exists(`${modal}[open]`), { message: '快速切换入口没有打开对话框' });
  await waitFor(() => app.call((selector) => document.activeElement?.matches(selector), field));
}

async function query(value) {
  await app.call((selector) => document.querySelector(selector).select(), field);
  await app.type(value);
  await waitFor(() => app.exists(`${modal} [role="listbox"][aria-busy="false"]`));
}

async function currentNote(name) {
  await waitFor(() => app.exists(`[role="tab"][title="${name}"][aria-selected="true"]`), { message: `没有打开「${name}」` });
  await waitFor(() => app.exists('.ProseMirror'));
}

try {
  for (const folder of ['研究', '归档']) mkdirSync(join(vault, folder));
  const research = join(vault, '研究', 'Telescope Design.md');
  writeFileSync(research, '---\naliases: [天文架构]\n---\n\n研究正文里有星云校准密语。\n');
  writeFileSync(join(vault, '归档', 'Telescope Design.md'), '归档版本，不是本次实验的来源。\n');
  writeFileSync(join(vault, '研究', '实验记录草稿.md'), '保留的旧草稿。\n');
  app = await launch({ debugPort: 0, prepareUserData(userData) {
    const now = new Date().toISOString();
    mkdirSync(join(userData, 'config'));
    writeFileSync(join(userData, 'config', 'workspaces.json'), JSON.stringify({
      version: 1, currentId: 'quick-switcher-e2e', workspaces: [{ id: 'quick-switcher-e2e', folderPath: vault,
        name: '快速切换验收', color: 'accent', createdAt: now, lastOpenedAt: now }],
    }));
  } });
  await reloadWithData(app);
  await show();
  await query('归档/Telescope Design');
  assert.match(await app.text(option), /归档\/Telescope Design\.md/);
  await app.press('Enter');
  await currentNote('Telescope Design');
  await waitFor(async () => (await app.text('.ProseMirror'))?.includes('归档版本'));

  await show(false);
  await query('天文架构');
  assert.match(await app.text(option), /研究\/Telescope Design\.md.*天文架构/u);
  await app.press('Enter');
  await waitFor(async () => (await app.text('.ProseMirror'))?.includes('星云校准密语'));
  await app.call(() => {
    const editor = document.querySelector('.ProseMirror');
    const range = document.createRange();
    range.selectNodeContents(editor.querySelector('p'));
    range.collapse(false);
    editor.focus();
    getSelection().removeAllRanges();
    getSelection().addRange(range);
  });
  await app.type('离开前要保存的文字');
  await show();
  assert.match(await app.text(option), /研究\/Telescope Design\.md/);
  await query('实验记录');
  assert.match(await app.text(option), /实验记录草稿/);
  await app.press('Enter', { modifiers: SHIFT });
  await currentNote('实验记录');
  assert(existsSync(join(vault, '研究', '实验记录.md')));
  assert(!existsSync(join(vault, '实验记录.md')));
  assert(readFileSync(research, 'utf8').includes('离开前要保存的文字'));

  await show();
  await query('实验记录');
  assert.equal(await app.exists(`${modal} button[aria-label="新建 实验记录.md"]`), false);
  await app.press('Enter', { modifiers: SHIFT });
  await currentNote('实验记录');
  assert(!existsSync(join(vault, '研究', '实验记录 2.md')));

  await show();
  await query('观测清单');
  await waitFor(() => app.exists(`${modal} button[aria-label="新建 观测清单.md"]`));
  assert.equal(await app.exists(option), false);
  await app.press('Enter');
  await currentNote('观测清单');
  assert(existsSync(join(vault, '研究', '观测清单.md')));
  await show();
  await query('星云校准密语');
  assert.equal(await app.exists(option), false, '快速切换不把正文当成笔记标题');
  await app.press('Escape');
  await app.press('p', { modifiers: mod });
  await waitFor(() => app.exists('input[aria-label="搜索"]'));
  await app.type('星云校准密语');
  await waitFor(async () => (await app.text('[role="option"]'))?.includes('Telescope Design'));

  app = await app.restart();
  await show(false);
  assert.match(await app.text(option), /研究\/观测清单\.md/, '完整重启后保留最近打开的笔记');
  console.log('快速切换：快捷键、路径和别名、同目录新建、草稿保存、同名保护、全文搜索回归和重启后的最近记录已验证。');
} finally {
  await app?.close();
  rmSync(vault, { recursive: true, force: true });
}
