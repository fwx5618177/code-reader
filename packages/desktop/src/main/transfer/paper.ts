import { BrowserWindow, dialog, ipcMain, type IpcMainInvokeEvent } from 'electron';
import { constants } from 'node:fs';
import { lstat, mkdtemp, open, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, posix } from 'node:path';
import { randomUUID } from 'node:crypto';
import { normalizeVaultPath } from '@code-reader/reading-formats/vault-path';
import type { BibliographySource, PaperPdfRequest } from '../../shared/paper';
import { getSQLiteService } from '../database/sqlite';
import { getWorkspaceManager } from '../workspace/workspace-manager';

const MAX_BIB_FILES = 12;
const MAX_BIB_BYTES = 2 * 1024 * 1024;
const MAX_PAPER_BYTES = 48 * 1024 * 1024;
const channels = ['paper:readBibliography', 'paper:chooseBibliography', 'paper:exportPdf'] as const;

async function readSource(path: string, name: string): Promise<BibliographySource> {
  try {
    if (!/\.bib$/iu.test(path)) throw new Error('只支持 .bib 文献库');
    if (await realpath(path) !== path) throw new Error('文献库位置已更改或经过符号链接');
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat({ bigint: true });
      if (!stat.isFile()) throw new Error('文献库不是普通文件');
      if (stat.size > BigInt(MAX_BIB_BYTES)) throw new Error('文献库超出 2 MB');
      const size = Number(stat.size);
      const buffer = Buffer.alloc(size + 1);
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      const after = await handle.stat({ bigint: true });
      const named = await lstat(path, { bigint: true });
      if (offset !== size || after.mtimeNs !== stat.mtimeNs || after.ctimeNs !== stat.ctimeNs ||
          named.dev !== stat.dev || named.ino !== stat.ino || await realpath(path) !== path) {
        throw new Error('文献库正在被修改，请重新读取');
      }
      return { name, text: new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, offset)) };
    } finally {
      await handle.close();
    }
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException)?.code === 'ENOENT';
    return { name, error: missing ? '找不到文献库' : error instanceof Error ? error.message : '无法读取文献库' };
  }
}

async function readVaultBibliography(id: unknown, sources: unknown): Promise<BibliographySource[]> {
  if (typeof id !== 'string' || !Array.isArray(sources) || sources.length > MAX_BIB_FILES ||
      !sources.every((source) => typeof source === 'string' && source.length <= 1024)) {
    throw new Error('无效的论文文献库请求');
  }
  const workspace = getWorkspaceManager();
  const vault = workspace.getActiveVault();
  const owner = workspace.getCurrent().id;
  const document = vault && getSQLiteService().get<{ path: string }>(
    `SELECT v.relative_path AS path FROM vault_documents v JOIN knowledge_items k ON k.id = v.item_id
     WHERE v.item_id = ? AND k.is_deleted = 0 AND k.type = 'note'`, [id]);
  if (!vault || !document || !/\.(?:tex|latex|ltx)$/iu.test(document.path)) {
    return sources.map((name: string) => ({ name, error: '请手动选择此论文使用的文献库' }));
  }
  const directory = posix.dirname(document.path);
  const files = await Promise.all(sources.map((source: string): Promise<BibliographySource> => {
    const name = /\.bib$/iu.test(source) ? source : source + '.bib';
    const path = !name.startsWith('/') && !/[\\:\u0000-\u001f]/u.test(name)
      ? normalizeVaultPath(directory === '.' ? name : directory + '/' + name) : null;
    if (!path || path.split('/').some((part) => part.startsWith('.'))) {
      return Promise.resolve({ name, error: '文献库须使用当前知识库内的相对路径' });
    }
    return readSource(join(vault.files.root, ...path.split('/')), source);
  }));
  if (workspace.getCurrent().id !== owner) throw new Error('知识库已切换，请重新打开论文');
  return files;
}

async function chooseBibliography(event: IpcMainInvokeEvent): Promise<BibliographySource[] | null> {
  const owner = BrowserWindow.fromWebContents(event.sender);
  const options = { title: '选择 BibTeX 文献库', properties: ['openFile', 'multiSelections'] as ('openFile' | 'multiSelections')[],
    filters: [{ name: 'BibTeX', extensions: ['bib'] }] };
  const selection = owner ? await dialog.showOpenDialog(owner, options) : await dialog.showOpenDialog(options);
  if (selection.canceled) return null;
  if (selection.filePaths.length > MAX_BIB_FILES) throw new Error(`请一次选择至多 ${MAX_BIB_FILES} 个文献库`);
  return Promise.all(selection.filePaths.map(async (path) => {
    const name = basename(path);
    if (!/\.bib$/iu.test(name)) return { name, error: '只支持 .bib 文献库' };
    try { return await readSource(await realpath(path), name); }
    catch { return { name, error: '无法读取所选文献库' }; }
  }));
}

function validatePdf(input: unknown): asserts input is PaperPdfRequest {
  const paper = input as Partial<PaperPdfRequest> | null;
  if (!paper || typeof paper.title !== 'string' || paper.title.length > 512 ||
      typeof paper.html !== 'string' || Buffer.byteLength(paper.html) > MAX_PAPER_BYTES ||
      typeof paper.css !== 'string' || Buffer.byteLength(paper.css) > 256 * 1024 ||
      (paper.pageSize !== 'A4' && paper.pageSize !== 'Letter')) throw new Error('论文导出的内容或纸张设置无效');
}

async function exportPdf(event: IpcMainInvokeEvent, input: unknown): Promise<string | null> {
  validatePdf(input);
  const owner = BrowserWindow.fromWebContents(event.sender);
  if (!owner) throw new Error('论文窗口已关闭');
  const name = input.title.replace(/\.(?:tex|latex|ltx)$/iu, '').replace(/[\\/:*?"<>|\u0000-\u001f]/gu, '-').trim() || '论文';
  const { canceled, filePath } = await dialog.showSaveDialog(owner, {
    title: '导出论文预览为 PDF', defaultPath: name + '.pdf', filters: [{ name: 'PDF', extensions: ['pdf'] }],
  });
  if (canceled || !filePath) return null;
  if (!/\.pdf$/iu.test(filePath)) throw new Error('请选择以 .pdf 结尾的文件名');

  const folder = await mkdtemp(join(tmpdir(), 'code-reader-paper-'));
  let printWindow: BrowserWindow | undefined;
  try {
    const htmlPath = join(folder, 'paper.html');
    const head = '<!doctype html><html lang="zh"><head><meta charset="utf-8">' +
      '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src data:; base-uri \'none\'; form-action \'none\'">' +
      '<style>' + input.css.replace(/<\/style/giu, '') + '</style></head>';
    await writeFile(htmlPath, head + '<body><article>' + input.html + '</article></body></html>', { mode: 0o600 });
    printWindow = new BrowserWindow({ show: false, webPreferences: { javascript: false, sandbox: true, nodeIntegration: false, contextIsolation: true } });
    printWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    printWindow.webContents.on('will-navigate', (navigation) => navigation.preventDefault());
    await printWindow.loadFile(htmlPath);
    const data = await printWindow.webContents.printToPDF({
      pageSize: input.pageSize, printBackground: true, margins: { top: 0.8, bottom: 0.8, left: 0.85, right: 0.85 },
    });
    const pending = join(dirname(filePath), '.code-reader-paper-' + randomUUID());
    try {
      await writeFile(pending, data, { flag: 'wx', mode: 0o600 });
      await rename(pending, filePath);
    } finally {
      await rm(pending, { force: true });
    }
    return filePath;
  } finally {
    if (printWindow && !printWindow.isDestroyed()) printWindow.destroy();
    await rm(folder, { recursive: true, force: true });
  }
}

export function registerPaperHandlers(): void {
  ipcMain.handle(channels[0], (_event, id: unknown, sources: unknown) => readVaultBibliography(id, sources));
  ipcMain.handle(channels[1], chooseBibliography);
  ipcMain.handle(channels[2], exportPdf);
}

export function cleanupPaperHandlers(): void {
  for (const channel of channels) ipcMain.removeHandler(channel);
}
