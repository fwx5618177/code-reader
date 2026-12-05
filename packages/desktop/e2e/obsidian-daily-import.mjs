import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dailyNoteSettingsKey, localDayKey } from '@code-reader/vault-views/daily-notes';
import { CTRL, META, launch, reloadWithData, waitFor } from './cdp.mjs';

const sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'code-reader-obsidian-import-')));
const destination = join(sandbox, '目的知识库');
const source = join(sandbox, '原 Obsidian 库');
const scope = 'obsidian-copy-e2e';
const settings = '[class*=settingsPanelOverlay]';
let app;

try {
  const day = localDayKey(new Date());
  const title = `${day}.md`;
  const config = '{"folder":"Daily","format":"YYYY-MM-DD","template":"Templates/每日"}';
  const body = '# 从 Obsidian 保存的日记\n\n这是导入的正文。\n';
  const existing = '# 目的知识库中已有的笔记\n';
  mkdirSync(destination);
  for (const folder of ['.obsidian', 'Daily', 'Templates']) mkdirSync(join(source, folder), { recursive: true });
  writeFileSync(join(source, '.obsidian', 'daily-notes.json'), config);
  writeFileSync(join(source, 'Daily', title), body);
  writeFileSync(join(source, 'Templates', '每日.md'), '# {{title}}\n\n这里使用导入的模板。\n');
  writeFileSync(join(destination, title), existing);

  // 只在临时测试进程中替代系统选择器的路径回传，应用从磁盘读取来源并正常写入目的知识库。
  const appEntry = join(sandbox, 'test-app');
  mkdirSync(appEntry);
  writeFileSync(join(appEntry, 'package.json'), JSON.stringify({ name: 'code-reader', main: 'main.mjs', type: 'module' }));
  writeFileSync(join(appEntry, 'main.mjs'), `
    import { app, dialog } from 'electron';
    app.setAppPath(${JSON.stringify(fileURLToPath(new URL('..', import.meta.url)))});
    const open = dialog.showOpenDialog.bind(dialog);
    dialog.showOpenDialog = (...args) => args.at(-1)?.title === '选择 Obsidian 库（文件夹）'
      ? Promise.resolve({ canceled: false, filePaths: [${JSON.stringify(source)}] }) : open(...args);
    await import(${JSON.stringify(new URL('../dist/main/index.mjs', import.meta.url).href)});
  `);
  app = await launch({ debugPort: 0, appEntry, prepareUserData(userData) {
    const now = new Date().toISOString();
    mkdirSync(join(userData, 'config'));
    writeFileSync(join(userData, 'config', 'workspaces.json'), JSON.stringify({
      version: 1, currentId: scope, workspaces: [{ id: scope, folderPath: destination,
        name: '复制验收', color: 'accent', createdAt: now, lastOpenedAt: now }],
    }));
  } });
  await reloadWithData(app);
  await app.press(',', { modifiers: process.platform === 'darwin' ? META : CTRL });
  await waitFor(() => app.exists(settings));
  await app.click(`${settings} button`, { text: '导入导出与备份' });
  await app.click(`${settings} button span`, { text: 'Obsidian' });
  const preview = '[aria-label="导入预览"]';
  await waitFor(async () => (await app.text(preview))?.includes('已识别 Obsidian 日记设置'));
  await app.click(`${preview} button`, { text: '开始导入' });
  const result = '[aria-label="导入结果"]';
  await waitFor(async () => (await app.text(result))?.includes('已导入 2 个条目'));
  const imported = '导入 · Obsidian · 原 Obsidian 库';
  const copied = join(destination, imported, 'Daily', `${day} (2).md`);
  assert.equal(readFileSync(copied, 'utf8'), body);
  const storageKey = dailyNoteSettingsKey(scope);
  assert.equal(await app.call((key) => localStorage.getItem(key), storageKey), null, '批量复制本身不修改本机日记设置');
  await app.click(`${result} button`, { text: '应用日记设置' });
  await waitFor(() => app.call((key) => !!localStorage.getItem(key), storageKey));
  const saved = JSON.parse(await app.call((key) => localStorage.getItem(key), storageKey));
  assert.equal(saved.template, `${imported}/Templates/每日.md`);
  assert.equal(saved.savedPaths[`${imported}/Daily/${title}`], `${imported}/Daily/${day} (2).md`);
  await app.click(`${settings} [class*=closeBtn]`);
  await app.click('button[aria-label="日历"]');
  await waitFor(() => app.exists(`[data-day="${day}"][aria-label$="有日记"]`));
  await app.click('button[data-action="open-daily-note"]');
  await waitFor(async () => (await app.text('.ProseMirror'))?.includes('这是导入的正文。'));
  assert.equal(readFileSync(join(destination, title), 'utf8'), existing);
  assert.equal(readFileSync(join(source, '.obsidian', 'daily-notes.json'), 'utf8'), config);
  console.log('批量导入 Obsidian：真实原库与目标目录、模板路径映射、显式采用设置、日历打开因重名改名的原稿均已验证。');
} finally {
  await app?.close();
  rmSync(sandbox, { recursive: true, force: true });
}
