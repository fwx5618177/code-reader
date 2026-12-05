import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { splitFrontmatter } from '@code-reader/vault-views/markdown-frontmatter';
import { launch, reloadWithData, waitFor } from './cdp.mjs';

const vault = realpathSync(mkdtempSync(join(tmpdir(), 'code-reader-daily-e2e-')));
const dialog = 'dialog[aria-label="日记设置"][open]';
let app;

async function calendar() {
  if (await app.exists('[role="grid"][aria-label="日历"]')) return;
  await app.click('header button', { text: '知识库' });
  await app.call(() => {
    if (document.querySelector('[role="grid"][aria-label="日历"]')) return;
    const trigger = [...document.querySelectorAll('button')].find((button) =>
      button.title === '日历' || button.getAttribute('aria-label') === '日历' || button.textContent.trim() === '日历');
    if (!trigger) throw new Error('找不到日历入口');
    trigger.click();
  });
  await waitFor(() => app.exists('[role="grid"][aria-label="日历"]'));
}

async function configure(directory, format) {
  await calendar();
  await waitFor(() => app.exists('button[aria-label="日记设置"]:enabled'), { message: '日历未提供日记设置' });
  await app.click('button[aria-label="日记设置"]');
  await waitFor(() => app.exists(dialog));
  for (const [field, value] of [['日记目录', directory], ['日期格式', format], ['模板笔记路径', '模板/手记.md']]) {
    const input = `${dialog} input[aria-label="${field}"]`;
    await app.click(input);
    await app.call((selector) => document.querySelector(selector).select(), input);
    await app.type(value);
  }
  await app.click(`${dialog} button[aria-label="保存日记设置"]`);
  await waitFor(async () => !(await app.exists(dialog)), { message: '日记设置未保存' });
}

try {
  mkdirSync(join(vault, '模板'));
  writeFileSync(join(vault, '模板', '手记.md'), '---\ntags: [工作]\nowner: workspace\n---\n\n# {{title}}\n\n日期 {{date:YYYY/MM/DD}}\n\n- [ ] 复盘\n');
  app = await launch({ debugPort: 0, prepareUserData(userData) {
    const now = new Date().toISOString();
    mkdirSync(join(userData, 'config'));
    writeFileSync(join(userData, 'config', 'workspaces.json'), JSON.stringify({
      version: 1, currentId: 'daily-e2e', workspaces: [{ id: 'daily-e2e', folderPath: vault,
        name: '日记验收', color: 'accent', createdAt: now, lastOpenedAt: now }],
    }));
  } });
  await reloadWithData(app);
  await configure('日志', 'YYYY/MM/YYYY-MM-DD');
  const day = await app.call(() => document.querySelector('[role="gridcell"][aria-selected="true"]').dataset.day);
  assert.match(day, /^\d{4}-\d{2}-\d{2}$/);
  const path = join(vault, '日志', day.slice(0, 4), day.slice(5, 7), `${day}.md`);
  await app.click('button[data-action="open-daily-note"]');
  await waitFor(() => existsSync(path));
  await waitFor(() => app.exists(`[role="tab"][title="${day}"][aria-selected="true"]`));
  const source = readFileSync(path, 'utf8');
  const { data } = splitFrontmatter(source);
  assert.deepEqual(data.tags, ['工作', '日记']);
  assert.equal(data.owner, 'workspace');
  assert(source.includes(`# ${day}`));
  assert(source.includes(`日期 ${day.replaceAll('-', '/')}`));
  assert(source.includes('- [ ] 复盘'));

  await configure('另一个目录', 'YYYY-MM-DD-[日记]');
  await waitFor(() => app.exists(`[role="gridcell"][data-day="${day}"][aria-label$="有日记"]`));
  await app.click('button[data-action="open-daily-note"]');
  await waitFor(() => app.exists('.ProseMirror'));
  await waitFor(() => app.exists(`[role="tab"][title="${day}"][aria-selected="true"]`));
  assert.equal(readFileSync(path, 'utf8'), source);
  assert(!existsSync(join(vault, '另一个目录')));

  await calendar();
  await app.click('button[aria-label="打开命令面板"]');
  await waitFor(() => app.exists('[aria-label="输入命令名称"]'));
  await app.click('[aria-label="输入命令名称"] [role=option] span', { text: '打开今日日记' });
  await waitFor(() => app.exists(`[role="tab"][title="${day}"][aria-selected="true"]`));
  assert.equal(readFileSync(path, 'utf8'), source);
  assert(!existsSync(join(vault, '另一个目录')));
  console.log('日记：日历、命令面板、模板与嵌套目录、切换规则后复用原日记均已验证。');
} finally {
  await app?.close();
  rmSync(vault, { recursive: true, force: true });
}
