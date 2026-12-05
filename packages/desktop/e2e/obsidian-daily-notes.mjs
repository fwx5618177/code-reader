import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { localDayKey } from '@code-reader/vault-views/daily-notes';
import { launch, reloadWithData, waitFor } from './cdp.mjs';

const vault = realpathSync(mkdtempSync(join(tmpdir(), 'code-reader-obsidian-daily-')));
const dialog = 'dialog[aria-label="日记设置"][open]';
const scope = 'obsidian-daily-e2e';
let app;

try {
  const today = localDayKey(new Date());
  const month = today.slice(0, 7).replace('-', '/');
  const original = join(vault, '历史日记', month, `${today}.md`);
  const source = '# Obsidian 原日记\n\n这里是从旧库继续写的正文。\n';
  const config = '{"folder":"历史日记","format":"YYYY/MM/YYYY-MM-DD","template":"模板/每日日记"}';
  mkdirSync(join(vault, '.obsidian'));
  mkdirSync(join(vault, '模板'));
  mkdirSync(join(vault, '历史日记', month), { recursive: true });
  writeFileSync(join(vault, '.obsidian', 'daily-notes.json'), config);
  writeFileSync(join(vault, '模板', '每日日记.md'), '# {{title}}\n\n这是从原模板创建的内容。\n');
  writeFileSync(original, source);
  app = await launch({ debugPort: 0, prepareUserData(userData) {
    const now = new Date().toISOString();
    mkdirSync(join(userData, 'config'));
    writeFileSync(join(userData, 'config', 'workspaces.json'), JSON.stringify({
      version: 1, currentId: scope, workspaces: [{ id: scope, folderPath: vault,
        name: 'Obsidian 日记验收', color: 'accent', createdAt: now, lastOpenedAt: now }],
    }));
  } });
  await reloadWithData(app);
  await assert.rejects(app.invoke('workspace:readObsidianDailyNotes', 'other-scope'), /知识库已切换/u);
  await app.click('button[aria-label="日历"]');
  await waitFor(() => app.exists('button[aria-label="日记设置"]:enabled'));
  await app.click('button[aria-label="日记设置"]');
  const read = `${dialog} button[aria-label="读取 Obsidian 日记设置"]`;
  await waitFor(() => app.exists(read), { message: '日记设置未提供读取 Obsidian 配置的入口' });
  await app.click(read);
  await waitFor(() => app.call((selector) => document.querySelector(selector)?.value === '模板/每日日记.md',
    `${dialog} input[aria-label="模板笔记路径"]`));
  assert.equal(await app.call((selector) => document.querySelector(selector).value, `${dialog} input[aria-label="日记目录"]`), '历史日记');
  await app.press('Escape');
  await waitFor(async () => !(await app.exists(dialog)));
  assert(!(await app.exists(`[data-day="${today}"][aria-label$="有日记"]`)));

  await waitFor(() => app.exists('button[aria-label="日记设置"]:enabled'), { message: '取消后日历设置按钮没有恢复' });
  await app.click('button[aria-label="日记设置"]');
  await waitFor(() => app.exists(read));
  await app.click(read);
  await waitFor(() => app.call((selector) => document.querySelector(selector)?.value === '历史日记',
    `${dialog} input[aria-label="日记目录"]`));
  await app.click(`${dialog} button[aria-label="保存日记设置"]`);
  await waitFor(() => app.exists(`[data-day="${today}"][aria-label$="有日记"]`));
  await app.click('button[data-action="open-daily-note"]');
  await waitFor(async () => (await app.text('.ProseMirror'))?.includes('这里是从旧库继续写的正文。'));
  assert.equal(readFileSync(original, 'utf8'), source);
  assert.equal(readFileSync(join(vault, '.obsidian', 'daily-notes.json'), 'utf8'), config);
  assert(!existsSync(join(vault, `日记 ${today}.md`)));

  await app.click('header button', { text: '知识库' });
  await waitFor(() => app.exists('[role="grid"][aria-label="日历"]'));
  const other = await app.call((day) => {
    const grid = document.querySelector('[role="grid"][aria-label="日历"]');
    const cell = [...grid.querySelectorAll('[data-day]')].find((element) => element.dataset.day > day);
    cell.click();
    return cell.dataset.day;
  }, today);
  await app.click('button[data-action="open-daily-note"]');
  const next = join(vault, '历史日记', other.slice(0, 7).replace('-', '/'), `${other}.md`);
  await waitFor(() => existsSync(next));
  assert(readFileSync(next, 'utf8').includes('这是从原模板创建的内容。'));
  console.log('Obsidian 日记：读取原库设置、取消预览、复用当天原文件、按原模板创建其他日期均已验证。');
} finally {
  await app?.close();
  rmSync(vault, { recursive: true, force: true });
}
