import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CTRL, META, launch, reloadWithData, waitFor } from './cdp.mjs';
import { makeEpub, makePdf, makeWav } from './vault-assets.mjs';
import { checkCanvas, seedCanvas } from './vault-canvas.mjs';
import { checkBase, seedBase } from './vault-bases.mjs';
import { checkQueries, seedQueries } from './vault-query.mjs';

const source = realpathSync(mkdtempSync(join(tmpdir(), 'code-reader-e2e-vault-')));
const mod = process.platform === 'darwin' ? META : CTRL;
const filename = '本地资料.md';
const path = join(source, filename);
const displayTitle = '本地资料';
const initial = '\uFEFF---\r\ntags: [本地资料]\r\n---\r\n\r\n# 从文件打开\r\n\r\n原文件中的正文。\r\n';
const editor = '[class*=splitEditor] .ProseMirror';
let app;

function focusEditorEnd(window) {
  return window.call((selector) => {
    const element = document.querySelector(selector);
    element.focus();
    const range = document.createRange();
    range.selectNodeContents(element.lastElementChild);
    range.collapse(false);
    const selection = document.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  }, editor);
}

async function openByTitle(window, name) {
  await window.press('p', { modifiers: mod });
  await waitFor(() => window.exists('input[aria-label="搜索"]'));
  await window.call(() => document.querySelector('input[aria-label="搜索"]').select());
  await window.type(name);
  await waitFor(() => window.call((title) => {
    const option = [...document.querySelectorAll('[role=option]')].find((entry) => entry.textContent.includes(title));
    if (!option) return false;
    option.click();
    return true;
  }, name), { message: `全局搜索未找到「${name}」` });
}

try {
  writeFileSync(path, initial);
  seedCanvas(source);
  seedBase(source);
  seedQueries(source);
  writeFileSync(join(source, '重命名之前.md'), '验证移动前后的记录 ID。');
  mkdirSync(join(source, '附件路径'), { recursive: true });
  const coverPath = join(source, '附件路径', '封面.png');
  const documentPath = join(source, '附件路径', '资料.pdf');
  const soundPath = join(source, '附件路径', '录音.wav');
  const smallCover = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+y3soAAAAASUVORK5CYII=', 'base64');
  const wideCover = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAAD0lEQVR4nGNUCtjHwMAAAAViATLdfhh6AAAAAElFTkSuQmCC', 'base64');
  writeFileSync(coverPath, wideCover);
  writeFileSync(join(source, '封面.png'), smallCover);
  const previousPdf = makePdf('Original vault PDF searchable content');
  writeFileSync(documentPath, previousPdf);
  writeFileSync(soundPath, makeWav());
  writeFileSync(join(source, '附件路径', '片段.webm'), readFileSync(new URL('./fixtures/vault-video.webm', import.meta.url)));
  writeFileSync(join(source, '附件路径', '电子书.epub'), await makeEpub());
  writeFileSync(join(source, '目录索引.md'), [
    '# 目录索引',
    '![封面](附件路径/封面.png)',
    '![[附件路径/录音.wav]]',
    '![片段](附件路径/片段.webm)',
    '[分享笔记里的附件](./附件路径/资料.pdf)',
    '![[附件路径/资料.pdf|打开原目录 PDF]]',
    '![[附件路径/电子书.epub|打开原目录 EPUB]]',
  ].join('\n\n') + '\n');
  app = await launch({ prepareUserData(userData) {
    const now = new Date().toISOString();
    mkdirSync(join(userData, 'config'));
    writeFileSync(join(userData, 'config', 'workspaces.json'), JSON.stringify({
      version: 1,
      currentId: 'vault-e2e',
      workspaces: [{ id: 'vault-e2e', name: '文件夹测试', color: 'accent', folderPath: source, createdAt: now, lastOpenedAt: now }],
    }));
  } });
  await reloadWithData(app);
  const imported = await app.row('SELECT id, content FROM knowledge_items WHERE title = ?', [filename]);
  assert.equal(imported?.content, initial, '新工作区应该直接读取磁盘笔记');
  await waitFor(() => app.row('SELECT id FROM tags WHERE name = ?', ['本地资料']), { message: '外部文件的 YAML 标签未入库' });
  const old = await app.row('SELECT id FROM knowledge_items WHERE title = ?', ['重命名之前.md']);
  mkdirSync(join(source, '新目录'));
  renameSync(join(source, '重命名之前.md'), join(source, '新目录', '重命名之后.md'));
  writeFileSync(join(source, '新目录', '重命名之后.md'), '目录移动与正文修改同时发生。');
  const moved = await waitFor(() => app.row('SELECT id, folder_id FROM knowledge_items WHERE title = ? AND is_deleted = 0', ['重命名之后.md']));
  assert.equal(moved.id, old.id, '外部移动应保留文档 ID、版本与工作台记录');
  await app.invoke('db:run', 'UPDATE folders SET name = ? WHERE id = ?', ['应用内改名', moved.folder_id], { folderId: moved.folder_id });
  assert.equal(readFileSync(join(source, '应用内改名', '重命名之后.md'), 'utf8'), '目录移动与正文修改同时发生。');
  for (const id of ['new-note-1', 'new-note-2']) {
    await app.invoke('db:run', 'INSERT INTO knowledge_items (id, title, type, content, folder_id) VALUES (?, ?, ?, ?, ?)',
      [id, '无标题.md', 'note', id, moved.folder_id], { itemId: id });
  }
  assert.equal(readFileSync(join(source, '应用内改名', '无标题.md'), 'utf8'), 'new-note-1');
  assert.equal(readFileSync(join(source, '应用内改名', '无标题 (2).md'), 'utf8'), 'new-note-2');
  assert.equal(existsSync(join(source, '新目录')), false);

  const documentRow = await app.row('SELECT id, file_path, mime_type FROM knowledge_items WHERE title = ?', ['资料.pdf']);
  assert.equal(documentRow.file_path, documentPath);
  assert.equal(documentRow.mime_type, 'application/pdf');
  const searchBody = (title, term) => app.row('SELECT id FROM items_fts WHERE title = ? AND items_fts MATCH ?', [title, term]);
  await waitFor(() => searchBody('资料.pdf', 'searchable'), { message: 'PDF 全文未进入全文索引' });
  await waitFor(() => searchBody('电子书.epub', '全文检索词'), { message: 'EPUB 全文未进入全文索引' });
  await app.click('button', { text: '写作' });
  await checkBase(app, source, openByTitle);
  await checkCanvas(app, source, openByTitle);
  await checkQueries(app, source, openByTitle);
  await openByTitle(app, '目录索引');
  const imageWidth = () => app.call((selector) => document.querySelector(`${selector} img[alt="封面"]`)?.naturalWidth, editor);
  await waitFor(async () => await imageWidth() === 2, { message: 'Markdown 相对路径未加载源目录的同名图片' });
  await waitFor(() => app.call((selector) => {
    const player = document.querySelector(`${selector} audio`);
    return player?.readyState > 0 && player.duration === 1 && player.src.startsWith('kb-media://');
  }, editor), { message: '原目录音频未通过流式协议加载' });
  await waitFor(() => app.call((selector) => {
    const player = document.querySelector(`${selector} video`);
    return player?.readyState > 0 && player.videoWidth === 16 && player.src.startsWith('kb-media://');
  }, editor), { message: '原目录视频未通过流式协议加载' });
  writeFileSync(coverPath, smallCover);
  await waitFor(async () => await imageWidth() === 1, { message: '图片外部替换后未重新加载' });

  const relativeHref = await waitFor(() => app.call((selector) => {
    const anchor = [...document.querySelectorAll(`${selector} a`)].find((element) => element.textContent === '分享笔记里的附件');
    return anchor?.getAttribute('href');
  }, editor), { message: '未渲染分享笔记里的 Markdown 附件链接' });
  await app.mouseClick(`${editor} a[href=${JSON.stringify(relativeHref)}]`, { modifiers: mod });
  await waitFor(async () => (await app.text('[data-text-layer]'))?.includes('Original vault PDF searchable content'),
    { message: '编辑器中的相对 Markdown 链接未打开原目录 PDF' });
  await app.click('button', { text: '写作' });
  await openByTitle(app, '目录索引');
  await app.mouseClick(`${editor} .wiki-embed-title[data-wiki-target="附件路径/资料.pdf"]`);
  await waitFor(async () => (await app.text('[data-text-layer]'))?.includes('Original vault PDF searchable content'),
    { message: '阅读视图未显示原目录 PDF' });
  const pdfSource = await app.row('SELECT revision FROM vault_documents WHERE item_id = ?', [documentRow.id]);
  const pdfHash = (data) => createHash('sha256').update(data).digest('hex');
  await app.invoke('ocr:writeIndexedText', documentRow.id, 'Old OCR data', pdfHash(previousPdf));
  const replacementPdf = makePdf('Updated vault PDF regenerated content');
  writeFileSync(documentPath, replacementPdf);
  assert.equal(await app.invoke('workspace:indexAttachment', documentRow.id, pdfSource.revision, 'stale text', true), false);
  assert.equal((await app.invoke('ocr:readResults', documentRow.id, pdfHash(replacementPdf))).indexedText, null);
  await waitFor(() => searchBody('资料.pdf', 'regenerated'), { message: 'PDF 替换后未更新索引' });
  assert.equal(await searchBody('资料.pdf', 'searchable'), undefined);
  await waitFor(async () => (await app.text('[data-text-layer]'))?.includes('Updated vault PDF regenerated content'),
    { message: '已打开的 PDF 未刷新' });
  await app.call(() => {
    const span = [...document.querySelectorAll('[data-text-layer] span')].find((el) => el.textContent.includes('regenerated'));
    const range = document.createRange();
    range.selectNodeContents(span);
    getSelection().removeAllRanges();
    getSelection().addRange(range);
    span.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  });
  await waitFor(() => app.call(() => [...document.querySelectorAll('button')].some((button) => button.textContent.trim() === '摘录到知识库')));
  await app.click('button', { text: '摘录到知识库' });
  await app.click('button', { text: '保存摘录' });
  const excerpt = await waitFor(() => readdirSync(source).find((name) =>
    name.endsWith('.md') && readFileSync(join(source, name), 'utf8').includes('> Updated vault PDF regenerated content')),
    { message: 'PDF 摘录未写入目录中的笔记' });
  assert.match(readFileSync(join(source, excerpt), 'utf8'), /\[\[\/附件路径\/资料\.pdf\|资料\.pdf\]\] · 第 1 页/);

  await app.click('button', { text: '写作' });
  await openByTitle(app, '目录索引');
  await app.mouseClick(`${editor} .wiki-embed-title[data-wiki-target="附件路径/电子书.epub"]`);
  await waitFor(() => app.call(() => [...document.querySelectorAll('p')].some((p) => p.textContent === '电子书里的全文检索词。')),
    { message: '阅读视图未显示原目录 EPUB 章节' });
  console.log('文件夹知识库：原目录图片、音频和视频嵌入，PDF 和 EPUB 阅读与全文索引，PDF 摘录写回目录。');

  await app.click('button', { text: '写作' });
  await openByTitle(app, displayTitle);
  await waitFor(async () => (await app.text(editor))?.includes('原文件中的正文'));

  await focusEditorEnd(app);
  await app.type('应用内更新');
  await waitFor(() => readFileSync(path, 'utf8').includes('应用内更新'), { message: '自动保存没有写回原文件' });
  assert.match(readFileSync(path, 'utf8'), /^\uFEFF---\r\n/);
  const updated = '# 外部编辑器更新\n\n用来验证实时刷新。\n';
  writeFileSync(path, updated);
  await waitFor(async () => (await app.text(editor))?.includes('外部编辑器更新'), { message: '外部修改未重载正文' });
  assert.equal((await app.row('SELECT content FROM knowledge_items WHERE id = ?', [imported.id])).content, updated);
  console.log('文件夹知识库：原文件可搜索、应用内保存写回原文件、外部变更实时重载。');

  await focusEditorEnd(app);
  await app.type('尚未保存的本地草稿');
  const external = '# 原文件由外部更新\n';
  writeFileSync(path, external);
  await waitFor(async () => (await app.row('SELECT content FROM knowledge_items WHERE id = ?', [imported.id]))?.content === external);
  await app.press('s', { modifiers: mod });
  const draftName = await waitFor(() => readdirSync(source).find((name) => name.includes('冲突副本')), { message: '并发编辑没有保存本地草稿副本' });
  assert.equal(readFileSync(path, 'utf8'), external, '并发保存不得覆盖外部修改过的源文件');
  assert.match(readFileSync(join(source, draftName), 'utf8'), /尚未保存的本地草稿/);
  console.log('文件夹知识库：并发修改时保留原文件和本地草稿副本。');

  const version = await app.invoke('version:create', { itemId: imported.id, title: filename, content: initial });
  await app.invoke('version:restore', imported.id, version.id);
  assert.equal(readFileSync(path, 'utf8'), initial, '版本恢复应写回源文件');
  console.log('文件夹知识库：恢复应用内版本会更新源文件。');

  await openByTitle(app, '重命名之后');
  await waitFor(async () => (await app.text(editor))?.includes('目录移动与正文修改'));
  await focusEditorEnd(app);
  await app.type('改名前还在写的草稿');
  const directory = join(source, '应用内改名');
  renameSync(join(directory, '重命名之后.md'), join(directory, '外部改名.md'));
  await waitFor(async () => (await app.row('SELECT title FROM knowledge_items WHERE id = ?', [moved.id]))?.title === '外部改名.md');
  await app.press('s', { modifiers: mod });
  const renamedDraft = await waitFor(() => readdirSync(directory).find((name) => name.includes('冲突副本')));
  assert.equal(existsSync(join(directory, '重命名之后.md')), false, '保存不得恢复文件的旧名字');
  assert.match(readFileSync(join(directory, renamedDraft), 'utf8'), /改名前还在写的草稿/);
  console.log('文件夹知识库：外部重命名期间的草稿另存副本，保留新文件名。');

  const detached = `${source}-detached`;
  await focusEditorEnd(app);
  await app.type('磁盘断开时的改稿');
  renameSync(source, detached);
  try {
    await assert.rejects(app.invoke('workspace:switch', 'default'), /文档保存失败/);
    assert.equal((await app.invoke('workspace:getCurrent')).id, 'vault-e2e');
    assert.match(await app.text(editor), /磁盘断开时的改稿/);
  } finally {
    renameSync(detached, source);
  }
  console.log('文件夹知识库：磁盘断开时保留草稿并取消工作区切换。');
} catch (error) {
  if (app) {
    mkdirSync(join('test-results', 'e2e'), { recursive: true });
    await app.screenshot(join('test-results', 'e2e', 'vault.png')).catch(() => undefined);
  }
  throw error;
} finally {
  await app?.close();
  rmSync(source, { recursive: true, force: true });
}
