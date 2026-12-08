// ================================
// 批量导入导出的文件访问（主进程）
// 渲染进程负责解析格式与写入知识库（复用知识库仓储、标签与文件夹逻辑），主进程只负责：
// - 导入：选择来源（Obsidian 库目录 / Notion 导出 zip / 印象笔记 .enex / 本应用的 JSON 导出），
//   zip 解压到当前知识库的 import-staging/ 下，列出文件并读出文本文件内容；
//   附件按来源内的相对路径复制到当前知识库的附件目录（路径必须位于所选来源之内）
// - 导出：选择目标目录后在其下新建导出文件夹，按相对路径写入文本文件、复制附件（只允许复制当前知识库附件目录内的文件）
// ================================

import { app, BrowserWindow, dialog, ipcMain, type IpcMainInvokeEvent, type OpenDialogOptions, type WebContents } from 'electron';
import { randomUUID } from 'crypto';
import { constants, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'fs';
import { copyFile, rm, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'path';
import { pathToFileURL } from 'node:url';
import JSZip from 'jszip';
import { DOCUMENT_EXTENSIONS } from '@code-reader/reading-formats/document-extensions';
import {
  parseSiteAccessPassword, parseSiteHostCredentials, parseSiteHostTarget, WEBSITE_NOTE_SOURCE_CHANGED, type SiteHostTarget, type WebsiteNoteSource,
} from '../../shared/site-host-target';
import { getSQLiteService } from '../database/sqlite';
import { listObsidianProfiles, OBSIDIAN_PROFILES_AMBIGUOUS, readObsidianImportSettings } from '../workspace/obsidian-daily-notes';
import { getWorkspaceManager } from '../workspace/workspace-manager';
import {
  addHostedWebsitePassword, addHostedWebsitePublisher, changeHostedWebsiteAccount, getHostedWebsiteAccess,
  getHostedWebsiteAccounts, getHostedWebsiteAccountSites, getHostedWebsitePublishers,
  getHostedWebsiteRevision, makeHostedWebsitePublic, parseExpectedWebsiteRevision, parseWebsiteRouteMode, publishHostedWebsite,
  removeHostedWebsitePassword, removeHostedWebsitePublisher, unpublishHostedWebsite,
} from './hosted-website';
import { WebsitePublications, type WebsiteExportSourceScope } from './site-publication';

export type ImportSourceKind = 'obsidian' | 'notion' | 'evernote' | 'json';

export interface ImportFileEntry {
  /** 相对来源根目录的路径（统一用 / 分隔） */
  path: string;
  size: number;
  /** 文本文件的内容；二进制文件为 undefined */
  text?: string;
}

export interface ImportSource {
  id: string;
  kind: ImportSourceKind;
  /** 来源名称（目录名或文件名），用作导入文件夹名 */
  name: string;
  files: ImportFileEntry[];
  obsidianDailyNotes?: string;
  obsidianDailyNotesError?: string;
  obsidianBookmarks?: string;
  obsidianBookmarksError?: string;
  obsidianFolders?: string[];
  obsidianProfiles?: string[];
  obsidianProfile?: string;
}

type ObsidianImportConfiguration = Pick<ImportSource, 'obsidianDailyNotes' | 'obsidianDailyNotesError' |
  'obsidianBookmarks' | 'obsidianBookmarksError' | 'obsidianProfile'>;

/** 读出内容的文本文件扩展名 */
const TEXT_EXTENSIONS = new Set([
  ...Object.values(DOCUMENT_EXTENSIONS).flat().map((extension) => extension.slice(1)),
  'csv', 'enex', 'json', 'html', 'htm',
]);
/** 遍历时跳过的目录（Obsidian 配置、回收站、版本库等） */
const SKIPPED_DIRECTORY = /^(\.|node_modules$|__MACOSX$)/;
/** 解压嵌套 zip 的最大层数（Notion 大型导出会把分卷 zip 再打包一层） */
const MAX_ZIP_DEPTH = 2;

function extensionOf(path: string): string {
  const name = basename(path);
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

/** target 是否位于 root 之内（不含 root 本身） */
export function isInside(root: string, target: string): boolean {
  const rel = relative(resolve(root), resolve(target));
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** 文件名中不允许的字符替换为下划线 */
export function safeFileName(name: string): string {
  return name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim() || 'untitled';
}

/** 列出目录下的全部文件（跳过隐藏目录），文本文件读出内容 */
export function walkDirectory(root: string, directories?: string[]): ImportFileEntry[] {
  const files: ImportFileEntry[] = [];
  const visit = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const absolute = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRECTORY.test(entry.name)) {
          directories?.push(relative(root, absolute).split(sep).join('/'));
          visit(absolute);
        }
        continue;
      }
      if (!entry.isFile() || entry.name.startsWith('.')) continue;
      const path = relative(root, absolute).split(sep).join('/');
      const size = statSync(absolute).size;
      const text = TEXT_EXTENSIONS.has(extensionOf(entry.name)) ? readFileSync(absolute, 'utf-8') : undefined;
      files.push({ path, size, ...(text !== undefined ? { text } : {}) });
    }
  };
  visit(root);
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

/** 解压 zip 到目标目录；条目路径越出目标目录时报错；嵌套 zip 解压到同名目录 */
export async function extractZip(data: Buffer, target: string, depth = 0): Promise<void> {
  const zip = await JSZip.loadAsync(data);
  for (const entry of Object.values(zip.files)) {
    if (entry.dir) continue;
    const destination = resolve(target, entry.name);
    if (!isInside(target, destination)) throw new Error(`压缩包中的路径无效：${entry.name}`);
    const content = await entry.async('nodebuffer');
    if (extensionOf(entry.name) === 'zip' && depth < MAX_ZIP_DEPTH) {
      await extractZip(content, destination.replace(/\.zip$/i, ''), depth + 1);
      continue;
    }
    mkdirSync(dirname(destination), { recursive: true });
    writeFileSync(destination, content);
  }
}

// ================================
// 导入来源与导出目录登记：后续文件操作只能发生在登记过的目录内
// ================================

const importRoots = new Map<string, { root: string; staging: boolean; obsidianOwner?: number }>();
const exportRoots = new Map<string, string>();

function importRoot(id: string): string {
  const entry = importRoots.get(id);
  if (!entry) throw new Error('导入来源已失效，请重新选择');
  return entry.root;
}

function exportRoot(id: string): string {
  const root = exportRoots.get(id);
  if (!root) throw new Error('导出目录已失效，请重新导出');
  return root;
}

function stagingRoot(id: string): string {
  return join(getWorkspaceManager().getCurrent().rootPath, 'import-staging', id);
}

/** 附件写入当前知识库附件目录的唯一文件名 */
function attachmentDestination(fileName: string): string {
  const { attachmentsPath } = getWorkspaceManager().getCurrent();
  mkdirSync(attachmentsPath, { recursive: true });
  return join(attachmentsPath, `${Date.now().toString(36)}-${randomUUID().slice(0, 8)}-${safeFileName(fileName)}`);
}

/** 系统文件选择或拖放里的文件由主进程直接复制，避免把整个文件传过 IPC。 */
export async function copyPickedAttachment(source: unknown, workspaceId: unknown): Promise<{ filePath: string; size: number }> {
  const manager = getWorkspaceManager();
  const checkWorkspace = () => {
    if (typeof workspaceId !== 'string' || workspaceId !== manager.getCurrent().id) {
      throw new Error('知识库已切换，请回到原知识库重新导入。');
    }
  };
  checkWorkspace();
  if (typeof source !== 'string' || !isAbsolute(source)) throw new Error('文件路径无效。');
  if (!(await stat(source)).isFile()) throw new Error('请选择文件，文件夹请从「打开文件夹知识库」打开。');
  checkWorkspace();
  const filePath = attachmentDestination(basename(source));
  try {
    await copyFile(source, filePath, constants.COPYFILE_EXCL);
    const { size } = await stat(filePath);
    checkWorkspace();
    return { filePath, size };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') await rm(filePath, { force: true }).catch(console.warn);
    throw error;
  }
}

async function pick(owner: BrowserWindow | null, options: OpenDialogOptions): Promise<string[]> {
  const result = owner ? await dialog.showOpenDialog(owner, options) : await dialog.showOpenDialog(options);
  return result.canceled ? [] : result.filePaths;
}

const PICK_OPTIONS: Record<ImportSourceKind, OpenDialogOptions> = {
  obsidian: { title: '选择 Obsidian 库（文件夹）', properties: ['openDirectory'] },
  notion: {
    title: '选择 Notion 导出的压缩包（Markdown & CSV）',
    properties: ['openFile'],
    filters: [{ name: 'Notion 导出', extensions: ['zip'] }],
  },
  evernote: {
    title: '选择印象笔记 / Evernote 导出的 .enex 文件（可多选）',
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: 'Evernote 导出', extensions: ['enex'] }],
  },
  json: {
    title: '选择本应用导出的 knowledge-export.json',
    properties: ['openFile'],
    filters: [{ name: 'JSON 导出', extensions: ['json'] }],
  },
};

/** 选择并读取导入来源；取消时返回 null */
async function pickImportSource(owner: BrowserWindow | null, kind: ImportSourceKind, ownerId: number): Promise<ImportSource | null> {
  const paths = await pick(owner, PICK_OPTIONS[kind]);
  if (paths.length === 0) return null;
  const id = randomUUID();

  if (kind === 'notion') {
    const root = stagingRoot(id);
    mkdirSync(root, { recursive: true });
    importRoots.set(id, { root, staging: true });
    try {
      await extractZip(readFileSync(paths[0]), root);
    } catch (error) {
      cleanupImport(id);
      throw error;
    }
    return { id, kind, name: basename(paths[0]).replace(/\.zip$/i, ''), files: walkDirectory(root) };
  }

  if (kind === 'evernote') {
    // 多个 .enex 可能来自不同目录：以第一个文件所在目录为根，其余文件也必须在该目录下
    const root = dirname(paths[0]);
    importRoots.set(id, { root, staging: false });
    const files = paths
      .filter((path) => dirname(path) === root)
      .map((path) => ({ path: basename(path), size: statSync(path).size, text: readFileSync(path, 'utf-8') }));
    return { id, kind, name: basename(paths[0]).replace(/\.enex$/i, ''), files };
  }

  if (kind === 'json') {
    const root = dirname(paths[0]);
    importRoots.set(id, { root, staging: false });
    const path = basename(paths[0]);
    return {
      id,
      kind,
      name: basename(root),
      files: [{ path, size: statSync(paths[0]).size, text: readFileSync(paths[0], 'utf-8') }],
    };
  }

  const root = paths[0];
  const directories: string[] = [];
  const source: ImportSource = { id, kind, name: basename(root), files: walkDirectory(root, directories), obsidianFolders: directories };
  importRoots.set(id, { root, staging: false, obsidianOwner: ownerId });
  // 配置只作为预览候选读取，不进入正常的隐目录文件遍历。
  try {
    const obsidianProfiles = await listObsidianProfiles(root);
    const settings = obsidianProfiles.length === 1 && obsidianProfiles[0] ? await obsidianImportConfiguration(root, obsidianProfiles[0]) : {};
    return { ...source, ...settings, obsidianProfiles };
  }
  catch (error) {
    source.obsidianDailyNotesError = error instanceof Error && error.message === OBSIDIAN_PROFILES_AMBIGUOUS
      ? OBSIDIAN_PROFILES_AMBIGUOUS : '无法读取 Obsidian 配置，可以继续导入笔记。';
    return source;
  }
}

async function obsidianImportConfiguration(root: string, profile: string): Promise<ObsidianImportConfiguration> {
  const [settings, bookmarks] = await readObsidianImportSettings(root, profile);
  const source: ObsidianImportConfiguration = { obsidianProfile: profile };
  if (settings.status === 'rejected') {
    source.obsidianDailyNotesError = '无法读取 Obsidian 日记设置，可以继续导入笔记。';
  } else if (settings.value !== null) source.obsidianDailyNotes = settings.value;
  if (bookmarks.status === 'rejected') {
    source.obsidianBookmarksError = '无法读取 Obsidian 书签，可以继续导入笔记。';
  } else if (bookmarks.value !== null) source.obsidianBookmarks = bookmarks.value;
  return source;
}

/** 把来源内的文件复制到附件目录，返回新路径与大小 */
function copyImportAttachment(id: string, path: string, expectedWorkspaceId?: string): { filePath: string; size: number } {
  if (expectedWorkspaceId && getWorkspaceManager().getCurrent().id !== expectedWorkspaceId) {
    throw new Error('知识库已切换，请回到原知识库重新导入。');
  }
  const root = importRoot(id);
  const source = resolve(root, path);
  if (!isInside(root, source) || !existsSync(source)) throw new Error(`附件不存在：${path}`);
  const original = realpathSync(source);
  if (!isInside(realpathSync(root), original) || !statSync(original).isFile()) throw new Error(`附件路径不在来源目录内：${path}`);
  const destination = attachmentDestination(basename(source));
  copyFileSync(original, destination);
  return { filePath: destination, size: statSync(destination).size };
}

/** 写入 base64 附件（印象笔记的内嵌资源） */
function writeImportAttachment(fileName: string, base64: string): { filePath: string; size: number } {
  const destination = attachmentDestination(fileName);
  const data = Buffer.from(base64.replace(/\s+/g, ''), 'base64');
  writeFileSync(destination, data);
  return { filePath: destination, size: data.length };
}

function cleanupImport(id: string): void {
  const entry = importRoots.get(id);
  importRoots.delete(id);
  if (entry?.staging) rmSync(entry.root, { recursive: true, force: true });
}

/** 选择导出位置并新建导出文件夹 */
async function pickExportDirectory(owner: BrowserWindow | null, label: string): Promise<{ id: string; path: string } | null> {
  const [parent] = await pick(owner, { title: '选择导出位置', properties: ['openDirectory', 'createDirectory'] });
  if (!parent) return null;
  const workspace = getWorkspaceManager().getCurrent();
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const path = join(parent, safeFileName(`${workspace.name}-${label}-${stamp}`));
  mkdirSync(path, { recursive: true });
  const id = randomUUID();
  exportRoots.set(id, path);
  return { id, path };
}

/** 导出目录内的目标路径；越出目录时报错 */
function exportTarget(id: string, path: string): string {
  const root = exportRoot(id);
  const target = resolve(root, path);
  if (!isInside(root, target)) throw new Error(`导出路径无效：${path}`);
  mkdirSync(dirname(target), { recursive: true });
  return target;
}

// ================================
// IPC
// ================================

const websitePublications = new WebsitePublications();
const observedWebsiteRenderers = new WeakSet<WebContents>();
const websiteRequests = new Map<WebContents, Set<AbortController>>();

function websiteOwner(event: IpcMainInvokeEvent): BrowserWindow {
  const frame = event.senderFrame;
  const window = BrowserWindow.fromWebContents(event.sender);
  if (!frame?.url || frame !== event.sender.mainFrame || !window) throw new Error('仅可从 Code Reader 界面导出网站');
  const address = new URL(frame.url);
  address.search = '';
  address.hash = '';
  const trusted = process.env.NODE_ENV === 'development' ? 'http://localhost:5173/'
    : pathToFileURL(join(app.getAppPath(), 'dist', 'index.html')).href;
  if (address.href !== trusted) throw new Error('网站导出请求来源无效');
  return window;
}

function websiteSourceScope(event: IpcMainInvokeEvent, workspaceId: string): WebsiteExportSourceScope {
  const sender = event.sender;
  const frame = event.senderFrame;
  const manager = getWorkspaceManager();
  const workspace = manager.getCurrent();
  const databaseService = getSQLiteService();
  const database = databaseService.getDatabase();
  if (workspace.id !== workspaceId || !database) throw new Error('当前知识库已变化，请重新导出');
  return {
    identity: database,
    isCurrent: () => !sender.isDestroyed() && sender.mainFrame === frame &&
      manager.getCurrent().id === workspaceId && databaseService.getDatabase() === database,
    attachment: (id) => {
      const item = databaseService.get<{ file_path: string | null; type: 'image' | 'audio' | 'video' | 'document' }>(
        `SELECT file_path, type FROM knowledge_items WHERE id = ? AND is_deleted = 0
           AND type IN ('image', 'audio', 'video', 'document')`, [id]);
      if (!item?.file_path) return null;
      const vault = manager.getActiveVault();
      const original = vault?.resolveAttachment(item.file_path);
      return original && vault ? { filePath: original.filePath, root: vault.files.root, type: item.type }
        : { filePath: item.file_path, root: workspace.attachmentsPath, type: item.type };
    },
  };
}

function observeWebsiteRenderer(sender: WebContents): void {
  if (!observedWebsiteRenderers.has(sender)) {
    const abort = () => {
      for (const request of websiteRequests.get(sender) ?? []) request.abort();
      void websitePublications.abortOwner(sender).catch(() => undefined);
    };
    sender.once('destroyed', abort);
    sender.on('render-process-gone', abort);
    sender.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
      if (isMainFrame && !isInPlace) abort();
    });
    observedWebsiteRenderers.add(sender);
  }
}

function beginWebsiteExport(event: IpcMainInvokeEvent, workspaceId: string): Promise<{ id: string } | null> {
  const owner = websiteOwner(event);
  const sender = event.sender;
  const scope = websiteSourceScope(event, workspaceId);
  observeWebsiteRenderer(sender);
  return websitePublications.begin(sender, {
    ...scope,
    pickDirectory: async () => (await pick(owner, {
      title: '选择网站导出位置', properties: ['openDirectory', 'createDirectory'],
    }))[0] ?? null,
  });
}

function websiteNoteSources(input: unknown): WebsiteNoteSource[] {
  const invalid = '发布笔记的原件清单无效，请重新预览。';
  if (!Array.isArray(input) || input.length > 4096) throw new Error(invalid);
  const ids = new Set<string>();
  return input.map((entry: unknown) => {
    if (!entry || typeof entry !== 'object') throw new Error(invalid);
    const { itemId, path, revision } = entry as Record<string, unknown>;
    if (typeof itemId !== 'string' || !itemId || itemId.length > 256 || ids.has(itemId) ||
        typeof path !== 'string' || path.length > 4096 || /[\\\u0000-\u001f]/u.test(path) ||
        path.split('/').some((part) => !part || part.startsWith('.')) ||
        !DOCUMENT_EXTENSIONS.markdown.some((extension) => path.toLowerCase().endsWith(extension)) ||
        typeof revision !== 'string' || revision.length !== 64 || !/^[a-f0-9]+$/u.test(revision)) throw new Error(invalid);
    ids.add(itemId);
    return { itemId, path, revision };
  });
}

function verifyHostedNotes(notes: readonly WebsiteNoteSource[]): void {
  if (!notes.length) return;
  const vault = getWorkspaceManager().getActiveVault();
  if (!vault) throw new Error(WEBSITE_NOTE_SOURCE_CHANGED);
  const database = getSQLiteService();
  for (const note of notes) {
    const binding = database.get<{ relative_path: string; revision: string }>(
      `SELECT v.relative_path, v.revision FROM vault_documents v JOIN knowledge_items k ON k.id = v.item_id
       WHERE v.item_id = ? AND k.is_deleted = 0 AND k.type IN ('note', 'webpage') AND k.file_path IS NULL`, [note.itemId]);
    if (binding?.relative_path !== note.path || binding.revision !== note.revision) throw new Error(WEBSITE_NOTE_SOURCE_CHANGED);
    // 原目录索引可能尚未跟进外部修改，上传与提交前均核对实际原件。
    try {
      if (vault.files.read(binding.relative_path)?.revision === note.revision) continue;
    } catch { /* 原件被移除或已无法安全访问。 */ }
    throw new Error(WEBSITE_NOTE_SOURCE_CHANGED);
  }
}

function beginHostedWebsite(event: IpcMainInvokeEvent, workspaceId: string, input: unknown, sources: unknown,
                            password?: unknown, expectedRevision?: unknown, inputRouteMode?: unknown): Promise<{ id: string }> {
  websiteOwner(event);
  const target = parseSiteHostTarget(input);
  const notes = websiteNoteSources(sources);
  const initialPassword = password === undefined ? undefined : parseSiteAccessPassword(password, target.token);
  const revision = parseExpectedWebsiteRevision(expectedRevision);
  const routeMode = parseWebsiteRouteMode(inputRouteMode);
  const sender = event.sender;
  const scope = websiteSourceScope(event, workspaceId);
  observeWebsiteRenderer(sender);
  return websitePublications.beginHosted(sender, scope, app.getPath('userData'), (stage) => publishHostedWebsite(target, {
    ...stage,
    verify: async () => {
      await stage.verify();
      verifyHostedNotes(notes);
    },
  }, initialPassword, revision, routeMode));
}

async function withWebsiteRequest<T>(event: IpcMainInvokeEvent, input: unknown,
                                     operation: (target: SiteHostTarget, signal: AbortSignal) => Promise<T>): Promise<T> {
  return withWebsiteOperation(event, (signal) => operation(parseSiteHostTarget(input), signal));
}

async function withWebsiteOperation<T>(event: IpcMainInvokeEvent, operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
  websiteOwner(event);
  const sender = event.sender;
  observeWebsiteRenderer(sender);
  const active = websiteRequests.get(sender) ?? new Set<AbortController>();
  const controller = new AbortController();
  active.add(controller);
  websiteRequests.set(sender, active);
  try {
    return await operation(controller.signal);
  } finally {
    active.delete(controller);
    if (!active.size) websiteRequests.delete(sender);
  }
}

const CHANNELS = [
  'transfer:pickImportSource',
  'transfer:selectObsidianImportProfile',
  'transfer:copyAttachment',
  'transfer:writeAttachment',
  'transfer:finishImport',
  'transfer:pickExportDirectory',
  'transfer:writeExportFile',
  'transfer:copyExportFile',
  'transfer:finishExport',
  'transfer:inspectWebsiteAttachments',
  'transfer:beginWebsiteExport',
  'transfer:writeWebsiteFile',
  'transfer:copyWebsiteAttachment',
  'transfer:finishWebsiteExport',
  'transfer:beginHostedWebsite',
  'transfer:finishHostedWebsite',
  'transfer:unpublishHostedWebsite',
  'transfer:getHostedWebsiteAccess',
  'transfer:addHostedWebsitePassword',
  'transfer:removeHostedWebsitePassword',
  'transfer:makeHostedWebsitePublic',
  'transfer:getHostedWebsitePublishers',
  'transfer:addHostedWebsitePublisher',
  'transfer:removeHostedWebsitePublisher',
  'transfer:getHostedWebsiteRevision',
  'transfer:getHostedWebsiteAccountSites',
  'transfer:getHostedWebsiteAccounts',
  'transfer:changeHostedWebsiteAccount',
] as const;

export function registerTransferHandlers(): void {
  ipcMain.handle('transfer:pickImportSource', (event, kind: ImportSourceKind) => {
    if (!(kind in PICK_OPTIONS)) throw new Error(`不支持的导入来源：${String(kind)}`);
    return pickImportSource(BrowserWindow.fromWebContents(event.sender), kind, event.sender.id);
  });
  ipcMain.handle('transfer:selectObsidianImportProfile', async (event, id: string, profile: string | undefined) => {
    const source = importRoots.get(id);
    if (!source || source.obsidianOwner !== event.sender.id) throw new Error('Obsidian 导入已失效，请重新选择来源。');
    if (profile === undefined) return {};
    if (typeof profile !== 'string') throw new Error('Obsidian 配置目录无效。');
    return obsidianImportConfiguration(source.root, profile);
  });
  ipcMain.handle('transfer:copyAttachment', (_event, id: string, path: string, expectedWorkspaceId?: string) =>
    copyImportAttachment(id, path, expectedWorkspaceId));
  ipcMain.handle('transfer:writeAttachment', (_event, fileName: string, base64: string) =>
    writeImportAttachment(fileName, base64)
  );
  ipcMain.handle('transfer:finishImport', (_event, id: string) => cleanupImport(id));

  ipcMain.handle('transfer:pickExportDirectory', (event, label: string) =>
    pickExportDirectory(BrowserWindow.fromWebContents(event.sender), String(label))
  );
  ipcMain.handle('transfer:writeExportFile', (_event, id: string, path: string, text: string) => {
    writeFileSync(exportTarget(id, path), text, 'utf-8');
  });
  ipcMain.handle('transfer:copyExportFile', (_event, id: string, path: string, source: string) => {
    const manager = getWorkspaceManager();
    const original = manager.getActiveVault()?.resolveAttachment(source);
    if (!original && (!isInside(manager.getCurrent().attachmentsPath, source) || !existsSync(source))) {
      throw new Error(`附件不存在：${basename(source)}`);
    }
    copyFileSync(original?.filePath ?? source, exportTarget(id, path));
  });
  ipcMain.handle('transfer:finishExport', (_event, id: string) => {
    exportRoots.delete(id);
  });
  ipcMain.handle('transfer:inspectWebsiteAttachments', (event, workspaceId: string, assets: unknown) => {
    websiteOwner(event);
    return websitePublications.inspect(event.sender, websiteSourceScope(event, workspaceId), assets);
  });
  ipcMain.handle('transfer:beginWebsiteExport', beginWebsiteExport);
  ipcMain.handle('transfer:writeWebsiteFile', (event, id: string, path: string, text: string) => {
    websiteOwner(event);
    return websitePublications.write(event.sender, id, path, text);
  });
  ipcMain.handle('transfer:copyWebsiteAttachment', (event, id: string, path: string, itemId: string, expectedRevision: string) => {
    websiteOwner(event);
    return websitePublications.copy(event.sender, id, path, itemId, expectedRevision);
  });
  ipcMain.handle('transfer:finishWebsiteExport', (event, id: string, commit: boolean) => {
    websiteOwner(event);
    return websitePublications.finish(event.sender, id, commit);
  });
  ipcMain.handle('transfer:beginHostedWebsite', beginHostedWebsite);
  ipcMain.handle('transfer:finishHostedWebsite', (event, id: string, commit: boolean) => {
    websiteOwner(event);
    return websitePublications.finishHosted(event.sender, id, commit);
  });
  ipcMain.handle('transfer:unpublishHostedWebsite', (event, target: unknown) => withWebsiteRequest(event, target, unpublishHostedWebsite));
  ipcMain.handle('transfer:getHostedWebsiteAccess', (event, target: unknown) => withWebsiteRequest(event, target, getHostedWebsiteAccess));
  ipcMain.handle('transfer:addHostedWebsitePassword', (event, target: unknown, password: unknown) =>
    withWebsiteRequest(event, target, (validated, signal) => addHostedWebsitePassword(validated, password, signal)));
  ipcMain.handle('transfer:removeHostedWebsitePassword', (event, target: unknown, id: unknown) =>
    withWebsiteRequest(event, target, (validated, signal) => removeHostedWebsitePassword(validated, id, signal)));
  ipcMain.handle('transfer:makeHostedWebsitePublic', (event, target: unknown) => withWebsiteRequest(event, target, makeHostedWebsitePublic));
  ipcMain.handle('transfer:getHostedWebsitePublishers', (event, target: unknown) =>
    withWebsiteRequest(event, target, getHostedWebsitePublishers));
  ipcMain.handle('transfer:addHostedWebsitePublisher', (event, target: unknown, name: unknown) =>
    withWebsiteRequest(event, target, (validated, signal) => addHostedWebsitePublisher(validated, name, signal)));
  ipcMain.handle('transfer:removeHostedWebsitePublisher', (event, target: unknown, id: unknown) =>
    withWebsiteRequest(event, target, (validated, signal) => removeHostedWebsitePublisher(validated, id, signal)));
  ipcMain.handle('transfer:getHostedWebsiteRevision', (event, target: unknown) =>
    withWebsiteRequest(event, target, getHostedWebsiteRevision));
  ipcMain.handle('transfer:getHostedWebsiteAccountSites', (event, credentials: unknown) =>
    withWebsiteOperation(event, (signal) => getHostedWebsiteAccountSites(parseSiteHostCredentials(credentials), signal)));
  ipcMain.handle('transfer:getHostedWebsiteAccounts', (event, credentials: unknown) =>
    withWebsiteOperation(event, (signal) => getHostedWebsiteAccounts(parseSiteHostCredentials(credentials), signal)));
  ipcMain.handle('transfer:changeHostedWebsiteAccount', (event, credentials: unknown, input: unknown) =>
    withWebsiteOperation(event, (signal) => changeHostedWebsiteAccount(parseSiteHostCredentials(credentials), input, signal)));
}

export async function cleanupTransferHandlers(): Promise<void> {
  for (const channel of CHANNELS) ipcMain.removeHandler(channel);
  for (const id of [...importRoots.keys()]) cleanupImport(id);
  for (const active of websiteRequests.values()) for (const request of active) request.abort();
  await websitePublications.dispose();
}
