import { locateFrontmatter } from '@code-reader/vault-views/markdown-frontmatter';
import { DOCUMENT_EXTENSIONS } from '@code-reader/reading-formats/document-extensions';
import { DEFAULT_DAILY_NOTE_SETTINGS, readDailyNoteSettings, type DailyNoteSettings } from '@code-reader/vault-views/daily-notes';
import {
  hasWebClip, insertWebClip, webClipMarkerPrefix,
  type NoteWebClip, type WebClipPlacement,
} from '@code-reader/vault-views/web-clip-note';
import { parseDocument, stringify } from 'yaml';
import type { BrowserClip, BrowserClipReceipt } from '../../../shared/browser-clipper';
import { databaseService } from '../../services/database';
import { workspaceService } from '../../services/workspaceService';
import type { KnowledgeItem } from '../../types/knowledge';
import { getOrCreateDailyNote } from '../daily-notes';
import { folderRepository } from '../folders/repository';
import { knowledgeRepository, type CreateKnowledgeItemInput } from '../knowledge/repository';
import { requestProcessing, type ProcessingRequestResult } from '../knowledge/service';

export interface BrowserClipImportOptions {
  workspaceId: string;
  folderId?: string;
  title?: string;
  requestAI?: boolean;
  dailySettings?: DailyNoteSettings;
  destination?:
    | { kind: 'note'; documentId: string; placement: WebClipPlacement }
    | { kind: 'daily'; day: string; placement: WebClipPlacement };
}

export interface BrowserClipImportResult {
  documentId: string;
  processing: ProcessingRequestResult | 'not-requested' | 'failed';
  appended?: boolean;
}

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
type ImportClip = BrowserClip & Partial<Pick<BrowserClipReceipt, 'receipt'>>;
const importsInFlight = new Map<string, Promise<BrowserClipImportResult>>();

async function requireWorkspace(id: string) {
  const workspace = await workspaceService.getCurrent();
  if (workspace.id !== id) throw new Error('知识库已切换，请回到所选知识库再导入剪藏。');
  return workspace;
}

function noteTitle(title: string, suffix: string): string {
  const cleanTitle = title.normalize('NFC').replace(/[<>:"/\\|?*.\p{Cc}]/gu, ' ').replace(/\s+/g, ' ').trim();
  // 按 Unicode 码点截断，为 UTF-8 文件名和重名后缀预留长度。
  const stem = Array.from(cleanTitle).slice(0, 45).join('').trim() || '网页剪藏';
  return `${stem}${suffix}.md`;
}

function noteContent(clip: ImportClip, captureId: string, title: string, url: string, capturedAt: string): string {
  const properties = stringify({
    title,
    source: url,
    captured_at: capturedAt,
    browser_clipper_id: captureId,
    browser_clipper_receipt: clip.receipt,
    clip_mode: clip.mode,
  }, { defaultKeyType: 'PLAIN', defaultStringType: 'QUOTE_DOUBLE', lineWidth: 0 });
  const sourceLink = url.replace(/&/g, '&amp;');
  return `---\n${properties}---\n\n来源：[打开原文](<${sourceLink}>)\n\n${clip.markdown}`;
}

function requireMatchingReceipt(expected: string | undefined, stored: unknown): void {
  if (expected !== undefined && stored !== expected) throw new Error('剪藏内容与已保存的笔记冲突。');
}

async function findSavedCapture(
  documentId: string, captureId: string, suffix: string, receipt: string | undefined, folderBacked: boolean,
): Promise<string | undefined> {
  const known = await knowledgeRepository.getById(documentId);
  if (known) {
    if (known.type !== 'note' || known.metadata?.browserClipperId !== captureId) throw new Error('剪藏文档标识冲突。');
    requireMatchingReceipt(receipt, known.metadata.browserClipperReceipt);
    return known.id;
  }
  if (!folderBacked) return undefined;

  // 若进程在文件写入和索引提交之间关闭，重启时文件会获得新的投影 ID。
  const candidates = await databaseService.all<{ id: string; frontmatter: string }>(
    `SELECT k.id, substr(k.content, 1, 65536) AS frontmatter
       FROM knowledge_items k JOIN vault_documents v ON v.item_id = k.id
      WHERE k.is_deleted = 0 AND k.type = 'note' AND instr(k.title, ?) > 0`,
    [suffix]
  );
  let match: string | undefined;
  for (const { id, frontmatter } of candidates) {
    const bounds = frontmatter && locateFrontmatter(frontmatter);
    if (!bounds) continue;
    const document = parseDocument(frontmatter.slice(bounds.yamlStart, bounds.yamlEnd));
    if (document.errors.length > 0 || document.get('browser_clipper_id') !== captureId) continue;
    if (match) throw new Error('知识库里有多份同一剪藏，请确认后再导入。');
    requireMatchingReceipt(receipt, document.get('browser_clipper_receipt'));
    match = id;
  }
  return match;
}

async function findAppendedCapture(id: string, receipt: string): Promise<BrowserClipImportResult | undefined> {
  const candidates = await databaseService.all<{ id: string; content: string }>(
    `SELECT id, content FROM knowledge_items
      WHERE is_deleted = 0 AND type = 'note' AND instr(content, ?) > 0`,
    [webClipMarkerPrefix(id)]
  );
  let result: BrowserClipImportResult | undefined;
  for (const candidate of candidates) {
    if (!hasWebClip(candidate.content ?? '', { id, receipt })) continue;
    if (result) throw new Error('知识库里有多份同一剪藏，请确认后再导入。');
    result = { documentId: candidate.id, processing: 'not-requested', appended: true };
  }
  return result;
}

async function finishImport(item: KnowledgeItem, options: BrowserClipImportOptions, appended?: true): Promise<BrowserClipImportResult> {
  await requireWorkspace(options.workspaceId);
  const result: BrowserClipImportResult = { documentId: item.id, processing: 'not-requested', ...(appended ? { appended } : {}) };
  if (options.requestAI) {
    result.processing = await requestProcessing(item, options.workspaceId).catch(() => 'failed' as const);
    await requireWorkspace(options.workspaceId);
  }
  return result;
}

async function appendToNote(
  id: string, clip: NoteWebClip, placement: WebClipPlacement, options: BrowserClipImportOptions,
  recover: () => Promise<BrowserClipImportResult | undefined>,
): Promise<BrowserClipImportResult> {
  const item = await knowledgeRepository.getById(id);
  if (!item) throw new Error('所选笔记已不存在，请重新选择。');
  const path = (item.relativeFilePath ?? item.title).toLowerCase();
  if (item.type !== 'note' || item.filePath || !DOCUMENT_EXTENSIONS.markdown.some((extension) => path.endsWith(extension))) {
    throw new Error('请选用可写入的 Markdown 笔记。');
  }
  const source = item.content ?? '';
  const content = insertWebClip(source, clip, placement);
  await requireWorkspace(options.workspaceId);
  if (content === source) return { documentId: id, processing: 'not-requested', appended: true };
  try {
    await knowledgeRepository.update(id, { content }, source, { expectedWorkspaceId: options.workspaceId, expectedNoteTitle: item.title });
  } catch (error) {
    const saved = await recover();
    if (saved) return saved;
    throw error;
  }
  return finishImport({ ...item, content }, options, true);
}

async function importCapture(clip: ImportClip, options: BrowserClipImportOptions): Promise<BrowserClipImportResult> {
  if (clip.receipt !== undefined && (clip.receipt.length !== 64 || !/^[0-9a-f]{64}$/.test(clip.receipt))) {
    throw new Error('无效的剪藏内容校验值。');
  }
  const captureId = clip.id.toLowerCase();
  const documentId = `browser-clip-${captureId}`;
  const suffix = ` - ${captureId}`;
  const url = new URL(clip.url);
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password) {
    throw new Error('无效的剪藏来源地址。');
  }
  const capturedAt = new Date(clip.capturedAt).toISOString();
  const title = options.title?.trim() || clip.title.trim() || url.hostname;
  const workspace = await requireWorkspace(options.workspaceId);
  const findSaved = async (): Promise<BrowserClipImportResult | undefined> => {
    await requireWorkspace(options.workspaceId);
    const saved = await findSavedCapture(documentId, captureId, suffix, clip.receipt, !!workspace.folderPath);
    const result: BrowserClipImportResult | undefined = saved
      ? { documentId: saved, processing: 'not-requested' }
      : clip.receipt ? await findAppendedCapture(captureId, clip.receipt) : undefined;
    await requireWorkspace(options.workspaceId);
    return result;
  };
  const saved = await findSaved();
  if (saved) return saved;

  const destination = options.destination;
  if (destination) {
    if (!clip.receipt) throw new Error('剪藏缺少内容校验值，请重新打开收件箱后再试。');
    const section = { ...clip, id: captureId, receipt: clip.receipt, title, url: url.href };
    if (destination.kind === 'note') return appendToNote(destination.documentId, section, destination.placement, options, findSaved);

    const settings = options.dailySettings ?? (typeof localStorage === 'undefined'
      ? DEFAULT_DAILY_NOTE_SETTINGS : readDailyNoteSettings(options.workspaceId));
    let target;
    try {
      target = await getOrCreateDailyNote(options.workspaceId, destination.day, settings,
        (source) => insertWebClip(source, section, destination.placement));
    } catch (error) {
      const recovered = await findSaved();
      if (recovered) return recovered;
      throw error;
    }
    if (!target.created) return appendToNote(target.id, section, destination.placement, options, findSaved);
    return finishImport(target.created, options, true);
  }
  if (options.folderId && !(await folderRepository.getById(options.folderId))) {
    throw new Error('所选文件夹已不存在，请重新选择。');
  }

  await requireWorkspace(options.workspaceId);
  const input: CreateKnowledgeItemInput = {
    id: documentId,
    type: 'note',
    title: noteTitle(title, suffix),
    content: noteContent(clip, captureId, title, url.href, capturedAt),
    sourceUrl: url.href,
    folderId: options.folderId,
    metadata: { browserClipperId: captureId, ...(clip.receipt ? { browserClipperReceipt: clip.receipt } : {}) },
    createdAt: capturedAt,
    expectedWorkspaceId: options.workspaceId,
  };
  let item;
  try {
    item = await knowledgeRepository.create(input);
  } catch (error) {
    // 并发导入或写入后读取失败时，检查此前是否已成功落盘。
    const recovered = await findSaved();
    if (!recovered) throw error;
    return recovered;
  }
  return finishImport(item, options);
}

export async function importBrowserCapture(clip: ImportClip, options: BrowserClipImportOptions): Promise<BrowserClipImportResult> {
  if (!UUID.test(clip.id) || clip.id.length !== 36) throw new Error('无效的剪藏标识。');
  const key = JSON.stringify([options.workspaceId, clip.id.toLowerCase()]);
  // 同一剪藏的同时重试依次确认，后者重新核对收据和已经写入的位置。
  const previous = importsInFlight.get(key);
  const attempt = (previous ? previous.catch(() => undefined) : Promise.resolve()).then(() => importCapture(clip, options));
  importsInFlight.set(key, attempt);
  try {
    return await attempt;
  } finally {
    if (importsInFlight.get(key) === attempt) importsInFlight.delete(key);
  }
}
