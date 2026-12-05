import { attachmentMimeType, mediaKindForMime } from '@code-reader/reading-formats/attachments';
import { makeSha256 } from '@code-reader/vault-sync/bytes';
import { DEFAULT_DAILY_NOTE_SETTINGS, dailyNotePath, findDailyNotePath, type DailyNoteSettings } from '@code-reader/vault-views/daily-notes';
import { hasWebClip, insertWebClip, parseWebClipDestination, type NoteWebClip, type WebClipDestination, type WebClipPlacement } from '@code-reader/vault-views/web-clip-note';
import { ensureDailyDirectory, planDailyFile, readDailyContent } from '../daily-note-files';
import type { VaultCatalog, VaultDocument, VaultWrite } from '../native-vault';
import { formatRecordingDuration } from '../recording-time';
import { folderName as parentFolder, isMarkdown, pathKey } from '../vault-paths';

export interface ShareCaptureFile {
  id: string;
  name: string;
  size: number;
  mimeType?: string;
}

export interface ShareCapture {
  id: string;
  createdAt: number;
  title?: string;
  text?: string;
  textTruncated?: boolean;
  url?: string;
  origin?: 'recording' | 'web-clipper';
  clipMode?: keyof typeof clipModes;
  clipDestination?: WebClipDestination;
  durationMs?: number;
  files: ShareCaptureFile[];
}

interface Address { folderId: string; path: string }

export interface ShareCaptureIO {
  shareList(): Promise<{ items: ShareCapture[] }>;
  list(input: { folderId: string }): Promise<VaultCatalog>;
  shareCopyFile(input: Address & { id: string; fileId: string }): Promise<void>;
  shareRemove(input: { id: string }): Promise<void>;
  createDirectory(input: Address): Promise<void>;
  directoryIdentity(input: Address): Promise<{ identity: string }>;
  read(input: Address): Promise<VaultDocument>;
  write(input: Address & { content: string; expected: string | null }): Promise<VaultWrite>;
}

export interface ShareImportTarget {
  folderId: string;
  folderName?: string;
  directory?: string;
  title?: string;
  appendTo?: string;
  clipDestination?: ClipDestination;
  dailySettings?: DailyNoteSettings;
}

type ClipDestination = { kind: 'note'; path: string; placement: WebClipPlacement }
  | { kind: 'diary'; day: string; placement: WebClipPlacement };

type PlannedWebClip = { kind: 'note'; placement: WebClipPlacement; receipt: string }
  | { kind: 'diary'; placement: WebClipPlacement; receipt: string; day: string; create: boolean; settings?: DailyNoteSettings; time?: number };
type ValidatedWebClip = Omit<NoteWebClip, 'receipt'> & { destination?: WebClipDestination };
type ReceivedWebClip = ValidatedWebClip & Pick<NoteWebClip, 'receipt'>;

interface PlannedAttachment {
  fileId: string;
  name: string;
  path: string;
}

export interface ShareImportPlan {
  id: string;
  folderId: string;
  folderName?: string;
  directory: string;
  title: string;
  path: string;
  existingNote?: true;
  webClip?: PlannedWebClip;
  clipReceipt?: string;
  files: PlannedAttachment[];
}

export interface ShareImportResult {
  path: string;
  content: string;
  revision: string;
}

interface StoredSharePlan {
  version: 1;
  plan: ShareImportPlan;
  directoryIdentity?: string;
  directoryPending?: true;
  attachmentIdentity?: string;
  webClipWritten?: true;
}

export interface ShareImportHooks {
  beforeNoteWrite?(address: Address): Promise<void>;
  noteWritten?(address: Address): Promise<void>;
  dailyDraftPaths?(folderId: string): Promise<readonly string[]>;
}

type PlanStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

const captureId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const encoder = new TextEncoder();
const inFolder = (directory: string, leaf: string): string => directory ? `${directory}/${leaf}` : leaf;
const attachmentFolder = (id: string): string => `分享附件-${id.toLowerCase()}`;
const attachmentLeaf = (name: string): string => name.split(/[\\/]/).pop() ?? '';
const clipModes = { article: '网页正文', selection: '文字选区', link: '网页链接' } as const;

export function shareClipModeLabel(capture: ShareCapture): string | undefined {
  const mode = capture.clipMode;
  return capture.origin === 'web-clipper' && mode && Object.hasOwn(clipModes, mode) ? clipModes[mode] : undefined;
}

function storageKey(id: string): string {
  if (!captureId.test(id)) throw new Error('分享收件编号无效');
  return `code-reader-mobile-share-plan/v1/${id.toLowerCase()}`;
}

function validDirectory(path: string): boolean {
  return !path || (!/^[a-z]:|[\\\u0000]/i.test(path) && path.split('/').every((part) => part && !part.startsWith('.')));
}

function canAppendAt(path: string): boolean {
  return Boolean(path && validDirectory(path) && isMarkdown(path));
}

function utf8Prefix(text: string, limit: number): string {
  let used = 0;
  let result = '';
  for (const character of text) {
    used += encoder.encode(character).length;
    if (used > limit) break;
    result += character;
  }
  return result;
}

function safeUnicode(value: string): string {
  return value.replace(/[\uD800-\uDFFF]/gu, '\uFFFD');
}

function cleanTitle(value: string): string {
  return utf8Prefix(safeUnicode(value).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim(), 240);
}

function safeLeaf(value: string, fallback: string, limit: number): string {
  const leaf = utf8Prefix(safeUnicode(value).normalize('NFC').replace(/[<>:"/\\|?*\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '-').trim()
    .replace(/^\.+/, ''), limit).replace(/[ .]+$/, '');
  if (!leaf) return fallback;
  return /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(leaf) ? `_${leaf}` : leaf;
}

function sourceUrl(value: string | undefined): URL | undefined {
  const text = value?.trim();
  if (!text || !/^https?:\/\//i.test(text) || /[\u0000-\u0020\u007f]/.test(text)) return undefined;
  try {
    const url = new URL(text);
    if (url.hostname && !url.username && !url.password) return url;
  } catch { /* 无法识别为安全链接 */ }
  return undefined;
}

function shareSource(capture: ShareCapture): URL | undefined {
  const source = sourceUrl(capture.url);
  if (source || !capture.text) return source;
  let only: URL | undefined;
  for (const line of capture.text.split(/\r\n?|\n/)) {
    const address = sourceUrl(line);
    if (!address) continue;
    if (only && only.href !== address.href) return undefined;
    only = address;
  }
  return only;
}

function sourceSection(source: URL): string {
  const address = source.href.replace(/\\/g, '\\\\').replace(/&/g, '&amp;');
  return `来源：[打开原始链接](<${address}>)`;
}

function validateWebClip(capture: ShareCapture): ValidatedWebClip {
  const { id, title, url, text, files, clipMode, createdAt, durationMs, textTruncated } = capture;
  const source = url && url.length <= 4096 && !/[\\\u0000-\u0020\u007f-\u009f]/u.test(url) ? sourceUrl(url) : undefined;
  const validText = (clipMode === 'link' || Boolean(text?.trim())) && !text?.includes('\0');
  if (!clipMode || !shareClipModeLabel(capture) || !source || !validText || textTruncated || files.length || durationMs !== undefined ||
    !captureId.test(id) || !title?.trim() || title.length > 512 || title.includes('\0') || !Number.isSafeInteger(createdAt) || createdAt <= 0) {
    throw new Error('网页剪藏内容无效');
  }
  const destination = parseWebClipDestination(capture.clipDestination);
  return { id: id.toLowerCase(), title, url: source.href, mode: clipMode, markdown: text ?? '', capturedAt: createdAt,
    ...(destination ? { destination } : {}) };
}

function withWebClipReceipt(clip: ValidatedWebClip): ReceivedWebClip {
  const digest = makeSha256();
  digest.update(encoder.encode(JSON.stringify({ version: 1, ...clip })));
  return { ...clip, receipt: digest.hex() };
}

function webClipDetails(clip: Omit<NoteWebClip, 'receipt'>): string {
  const { url, markdown, mode, capturedAt } = clip;
  const header = [`剪藏时间：${new Date(capturedAt).toISOString()}`, `剪藏方式：${clipModes[mode]}`, sourceSection(new URL(url))].join('\n\n');
  return markdown ? `${header}\n\n## 剪藏内容\n\n${markdown}${markdown.endsWith('\n') ? '' : '\n'}` : `${header}\n`;
}

export function shareCaptureTitle(capture: ShareCapture): string {
  if (capture.origin === 'recording') return cleanTitle(capture.title ?? '') || '录音';
  const firstLine = capture.text?.trimStart().split(/\r\n?|\n/, 1)[0];
  return cleanTitle(capture.title ?? '') || cleanTitle(sourceUrl(capture.url)?.hostname ?? '') ||
    (sourceUrl(firstLine) ? '' : cleanTitle(firstLine ?? '')) || cleanTitle(shareSource(capture)?.hostname ?? '') ||
    cleanTitle(attachmentLeaf(capture.files[0]?.name ?? '')) || '分享笔记';
}

const notePath = (directory: string, title: string, id: string): string =>
  inFolder(directory, `${safeLeaf(title, '分享笔记', 150)} - ${id.toLowerCase()}.md`);

function planAttachments(files: readonly ShareCaptureFile[], parent: string): PlannedAttachment[] {
  const used = new Set<string>();
  return files.map((file) => {
    const requested = attachmentLeaf(file.name).trim().replace(/^\.+|[ .]+$/g, '');
    const dot = requested.lastIndexOf('.');
    const extension = dot > 0 ? safeLeaf(requested.slice(dot + 1), '', 45) : '';
    const suffix = extension ? `.${extension}` : '';
    const stem = safeLeaf(dot > 0 ? requested.slice(0, dot) : requested, '附件', 170);
    let name = stem + suffix;
    for (let number = 2; used.has(pathKey(name)); number++) name = `${stem} (${number})${suffix}`;
    used.add(pathKey(name));
    return { fileId: file.id, name, path: inFolder(parent, name) };
  });
}

function validIdentity(identity: unknown): identity is string {
  return typeof identity === 'string' && identity.length > 0;
}

const validPlacement = (placement: unknown): placement is WebClipPlacement => placement === 'top' || placement === 'bottom';
const validReceipt = (receipt: unknown): receipt is string => typeof receipt === 'string' && /^[a-f0-9]{64}$/u.test(receipt);

function validPlannedPath(plan: ShareImportPlan): boolean {
  const { webClip, existingNote, path, directory, title, id } = plan;
  if (webClip === undefined && existingNote === undefined) return path === notePath(directory, title, id);
  if (typeof path !== 'string' || !canAppendAt(path) || parentFolder(path) !== directory) return false;
  if (webClip === undefined) return existingNote === true;
  if (!webClip || existingNote !== undefined || !validPlacement(webClip.placement) || !validReceipt(webClip.receipt)) return false;
  if (webClip.kind === 'note') return true;
  if (webClip.kind !== 'diary' || typeof webClip.create !== 'boolean') return false;
  if (webClip.time !== undefined && !Number.isSafeInteger(webClip.time)) return false;
  const { settings = DEFAULT_DAILY_NOTE_SETTINGS, day } = webClip;
  if (typeof settings.template !== 'string' || (settings.template && !canAppendAt(settings.template)) || !Array.isArray(settings.previous)) return false;
  return webClip.create ? path === dailyNotePath(day, settings) : findDailyNotePath(day, settings, [path], { strictLegacy: true }) === path;
}

function loadState(id: string, storage: PlanStorage): StoredSharePlan | undefined {
  const stored = storage.getItem(storageKey(id));
  if (stored === null) return undefined;
  try {
    const state = JSON.parse(stored) as StoredSharePlan | null;
    const plan = state?.plan;
    if (state?.version === 1 && plan?.id === id && validIdentity(plan.folderId) &&
      (plan.folderName === undefined || typeof plan.folderName === 'string') && typeof plan.directory === 'string' &&
      validDirectory(plan.directory) && (state.directoryPending === undefined
        ? !plan.directory || validIdentity(state.directoryIdentity)
        : state.directoryPending === true && Boolean(plan.directory) && state.directoryIdentity === undefined &&
          plan.webClip?.kind === 'diary' && plan.webClip.create && Boolean(plan.webClip.settings) && state.webClipWritten === undefined) &&
      typeof plan.title === 'string' && plan.title === cleanTitle(plan.title) && plan.title &&
      validPlannedPath(plan) && Array.isArray(plan.files) && (!plan.webClip || plan.files.length === 0) &&
      (plan.clipReceipt === undefined || (validReceipt(plan.clipReceipt) && !plan.existingNote && !plan.webClip && plan.files.length === 0)) &&
      (state.webClipWritten === undefined || (state.webClipWritten === true && Boolean(plan.webClip))) &&
      (state.attachmentIdentity === undefined || validIdentity(state.attachmentIdentity))) {
      const parent = inFolder(plan.directory, attachmentFolder(id));
      const names = new Set<string>();
      const ids = new Set<string>();
      for (const file of plan.files) {
        if (!file || !validIdentity(file.fileId) || !validIdentity(file.name) || !validDirectory(file.name) ||
          file.name.includes('/') || file.path !== inFolder(parent, file.name) ||
          names.has(pathKey(file.name)) || ids.has(file.fileId)) throw new Error();
        names.add(pathKey(file.name));
        ids.add(file.fileId);
      }
      return state;
    }
  } catch { /* 保留无效计划，避免在另一个路径重新执行写入 */ }
  throw new Error('无法读取之前的分享导入计划');
}

export function loadSharePlan(id: string, storage: PlanStorage = localStorage): ShareImportPlan | undefined {
  return loadState(id, storage)?.plan;
}

/** 仅在收件箱已成功移除后清除对应计划。 */
export function clearSharePlan(id: string, storage: PlanStorage = localStorage): void {
  storage.removeItem(storageKey(id));
}

function saveState(state: StoredSharePlan, storage: PlanStorage): void {
  storage.setItem(storageKey(state.plan.id), JSON.stringify(state));
}

function escaped(text: string): string {
  // 按 CommonMark 转义可解释为语法的字符，保留分享的纯文本原义。
  return safeUnicode(text).replace(/[\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e]/g, '\\$&');
}

function encodedSegment(segment: string): string {
  return encodeURIComponent(segment).replace(/[!'()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
}

function quoted(text: string): string {
  return text.replace(/\r\n?/g, '\n').split('\n').map((line) => line ? `> ${escaped(line)}` : '>').join('\n');
}

function recordingEmbed(plan: ShareImportPlan): string {
  const relative = `./${encodedSegment(attachmentFolder(plan.id))}/${encodedSegment(plan.files[0]!.name)}`;
  return `![录音](${relative})`;
}

function recordingDetails(capture: ShareCapture, plan: ShareImportPlan): string[] {
  const sections = [`录制于 ${new Date(capture.createdAt).toISOString()}`];
  if (capture.durationMs !== undefined && Number.isFinite(capture.durationMs) && capture.durationMs >= 0) {
    sections.push(`录音时长 ${formatRecordingDuration(capture.durationMs)}`);
  }
  return [...sections, recordingEmbed(plan)];
}

function markdown(capture: ShareCapture, plan: ShareImportPlan): string {
  if (capture.origin === 'recording') return `# ${escaped(plan.title)}\n\n${recordingDetails(capture, plan).join('\n\n')}\n`;
  const sections = [`# ${escaped(plan.title)}`, `分享时间：${new Date(capture.createdAt).toISOString()}`];
  const source = shareSource(capture);
  if (source) sections.push(sourceSection(source));
  if (capture.url?.trim() && !sourceUrl(capture.url) && capture.url !== capture.text) {
    sections.push(`分享地址原文：\n\n${quoted(capture.url)}`);
  }
  if (capture.text?.trim()) {
    sections.push(`## 分享内容\n\n${quoted(capture.text)}`);
  }
  if (plan.files.length) {
    const relative = `./${encodedSegment(attachmentFolder(plan.id))}/`;
    sections.push(`## 附件\n\n${plan.files.map(({ name }) => `- [${escaped(name)}](${relative}${encodedSegment(name)})`).join('\n')}`);
  }
  return `${sections.join('\n\n')}\n`;
}

function appendRecording(capture: ShareCapture, plan: ShareImportPlan, source: string): string {
  const marker = `<!-- code-reader-recording:${capture.id.toLowerCase()} -->`;
  if (source.includes(marker)) {
    if (!source.includes(recordingEmbed(plan))) throw new Error('笔记中的录音引用已变化，请检查后再重试');
    return source;
  }
  // 只追加新段落，保留原文件的 BOM、文本与既有换行。
  const line = source.match(/\r\n|\n|\r/)?.[0] ?? '\n';
  const block = [marker, `## ${escaped(plan.title)}`, ...recordingDetails(capture, plan)].join(line + line);
  const separator = !source || source === '\uFEFF' ? '' : source.endsWith(line + line) ? '' : source.endsWith(line) ? line : line + line;
  return source + separator + block + line;
}

async function preparePlan(
  capture: ShareCapture, target: ShareImportTarget, clip: ReceivedWebClip | undefined, io: ShareCaptureIO, storage: PlanStorage, hooks: ShareImportHooks,
): Promise<{ state: StoredSharePlan; fresh: boolean }> {
  let state = loadState(capture.id, storage);
  let fresh = false;
  if (!state) {
    const { folderId, folderName, appendTo, clipDestination } = target;
    if (!validIdentity(folderId)) throw new Error('分享目标知识库无效');
    if (appendTo !== undefined && (capture.origin !== 'recording' || !canAppendAt(appendTo))) throw new Error('录音目标笔记无效');
    if (clipDestination && (!clip || !validPlacement(clipDestination.placement))) throw new Error('网页剪藏目标无效');
    let path = appendTo;
    let webClip: PlannedWebClip | undefined;
    let directoryPending: true | undefined;
    if (clipDestination && clip) {
      const { placement, kind } = clipDestination;
      if (kind === 'diary') {
        const { day } = clipDestination;
        const settings = target.dailySettings ?? DEFAULT_DAILY_NOTE_SETTINGS;
        const catalog = await io.list({ folderId });
        const planned = await resolveDailyTarget(catalog, day, settings, folderId, hooks);
        path = planned.path;
        const parent = parentFolder(path);
        if (!planned.exists && parent && !catalog.folders.includes(parent)) directoryPending = true;
        webClip = { kind, placement, receipt: clip.receipt, day, create: !planned.exists, settings, time: Date.now() };
      } else {
        path = clipDestination.path;
        if (!canAppendAt(path) || !(await io.list({ folderId })).files.some((file) => file.path === path)) {
          throw new Error('目标 Markdown 笔记已移动、删除或不可访问，请重新选择。');
        }
        webClip = { kind, placement, receipt: clip.receipt };
      }
    }
    const directory = path === undefined ? target.directory ?? '' : parentFolder(path);
    if (!validDirectory(directory)) throw new Error('分享目标目录无效');
    const title = cleanTitle(target.title ?? '') || shareCaptureTitle(capture);
    const identity = directory && !directoryPending ? (await io.directoryIdentity({ folderId, path: directory })).identity : undefined;
    if (directory && !directoryPending && !validIdentity(identity)) throw new Error('无法确认分享目标目录');
    // 两个不同知识库可能同时请求导入同一项，检查并保存之间不能让出执行权。
    state = loadState(capture.id, storage);
    if (!state) {
      const parent = inFolder(directory, attachmentFolder(capture.id));
      state = { version: 1, directoryIdentity: identity, directoryPending, plan: {
        id: capture.id, folderId, folderName, directory, title,
        path: path ?? notePath(directory, title, capture.id), ...(appendTo ? { existingNote: true } : {}),
        ...(webClip ? { webClip } : clip?.destination ? { clipReceipt: clip.receipt } : {}),
        files: planAttachments(capture.files, parent),
      } };
      saveState(state, storage);
      fresh = true;
    }
  }
  if (state.plan.folderId !== target.folderId) throw new Error('请切回开始导入时的原知识库后重试');
  return { state, fresh };
}

async function resolveDailyTarget(catalog: VaultCatalog, day: string, settings: DailyNoteSettings, folderId: string, hooks: ShareImportHooks) {
  const drafts = await hooks.dailyDraftPaths?.(folderId) ?? [];
  const paths = [...catalog.files.map(({ path }) => path), ...drafts].filter(canAppendAt);
  return planDailyFile(day, settings, paths, catalog.folders);
}

async function writeWebClip(
  address: Address, webClip: PlannedWebClip, clip: NoteWebClip, io: ShareCaptureIO, fresh: boolean, written: boolean, hooks: ShareImportHooks,
): Promise<ShareImportResult> {
  const { path, folderId } = address;
  let original: VaultDocument | undefined;
  if (webClip.kind === 'diary' && webClip.create) {
    if (!fresh) {
      const found = await resolveDailyTarget(await io.list({ folderId }), webClip.day, webClip.settings ?? DEFAULT_DAILY_NOTE_SETTINGS, folderId, hooks);
      if (found.path !== path) throw new Error('日记路径已变化，请核对原位置后重试。');
      if (found.exists) original = await io.read(address);
    }
  } else {
    original = await io.read(address);
  }
  if (original && hasWebClip(original.content, clip)) return { path, ...original };
  if (written) throw new Error('找不到已保存的剪藏记录，请检查笔记后再处理收件箱。');
  const content = insertWebClip(original?.content ?? (webClip.kind === 'diary'
    ? await readDailyContent(io, folderId, webClip.day, path, webClip.settings?.template ?? '',
      webClip.time === undefined ? undefined : new Date(webClip.time), webClip.settings?.locale)
    : ''), clip, webClip.placement);
  const result = await io.write({ ...address, content, expected: original?.revision ?? null });
  if (result.outcome === 'saved') return { path, content, revision: result.revision };
  if (result.current && hasWebClip(result.current.content, clip)) return { path, ...result.current };
  throw new Error(webClip.kind === 'diary' ? '今日日记已变化，请核对当前内容后重试。' : '目标笔记已变化，请核对当前内容后重试。');
}

/** 先复制所有原附件，最后写笔记。失败保留原收件和固定目标，以便按相同路径重试。 */
export async function importShareCapture(
  capture: ShareCapture, target: ShareImportTarget, io: ShareCaptureIO, storage: PlanStorage = localStorage, hooks: ShareImportHooks = {},
): Promise<ShareImportResult> {
  if (!Number.isFinite(new Date(capture.createdAt).getTime())) throw new Error('分享时间无效');
  if (capture.origin === 'recording') {
    const [recording] = capture.files;
    const mimeType = recording && attachmentMimeType(recording.name);
    if (capture.files.length !== 1 || !recording || !Number.isSafeInteger(recording.size) ||
        recording.size <= 0 || !mimeType || mediaKindForMime(mimeType) !== 'audio') {
      throw new Error('录音原件不完整，无法保存到知识库');
    }
  }
  const clip = capture.origin === 'web-clipper' ? validateWebClip(capture) : undefined;
  const previousPlan = clip ? loadState(capture.id, storage)?.plan : undefined;
  const addressedClip = clip && (clip.destination || target.clipDestination || previousPlan?.webClip || previousPlan?.clipReceipt)
    ? withWebClipReceipt(clip) : undefined;
  const fileIds = new Set(capture.files.map(({ id }) => id));
  if (fileIds.size !== capture.files.length || fileIds.has('')) throw new Error('分享附件清单无效');

  const { state, fresh } = await preparePlan(capture, target, addressedClip, io, storage, hooks);
  const { plan } = state;
  const { folderId, directory, path } = plan;
  if (plan.clipReceipt && addressedClip?.receipt !== plan.clipReceipt) throw new Error('剪藏内容已变化，无法继续上次保存。');
  if (plan.existingNote && capture.origin !== 'recording') throw new Error('已有笔记只接受录音追加');
  if (plan.files.length !== fileIds.size || plan.files.some(({ fileId }) => !fileIds.has(fileId))) {
    throw new Error('分享附件已变化，无法继续上次导入');
  }
  const parent = inFolder(directory, attachmentFolder(capture.id));
  const assertDirectory = async (path: string, expected: string, message: string) => {
    const actual = await io.directoryIdentity({ folderId, path }).catch(() => undefined);
    if (actual?.identity !== expected) throw new Error(message);
  };
  const verifyDestination = async () => {
    if (state.directoryIdentity) await assertDirectory(directory, state.directoryIdentity, '目标目录已移动、替换或失去访问权限');
    if (state.attachmentIdentity) await assertDirectory(parent, state.attachmentIdentity, '附件目录已移动、替换或失去访问权限');
  };

  if (plan.webClip) {
    if (!addressedClip || addressedClip.receipt !== plan.webClip.receipt) throw new Error('剪藏内容已变化，无法继续上次保存。');
    const address = { folderId, path };
    await verifyDestination();
    await hooks.beforeNoteWrite?.(address);
    if (state.directoryPending) {
      await ensureDailyDirectory(io, folderId, directory);
      const { identity } = await io.directoryIdentity({ folderId, path: directory });
      if (!validIdentity(identity)) throw new Error('无法确认分享目标目录');
      state.directoryIdentity = identity;
      state.directoryPending = undefined;
      saveState(state, storage);
    }
    await verifyDestination();
    const result = await writeWebClip(address, plan.webClip, { ...addressedClip, title: plan.title }, io, fresh, Boolean(state.webClipWritten), hooks);
    await hooks.noteWritten?.(address);
    if (!state.webClipWritten) {
      state.webClipWritten = true;
      saveState(state, storage);
    }
    await verifyDestination();
    await io.shareRemove({ id: capture.id });
    clearSharePlan(capture.id, storage);
    return result;
  }

  if (plan.existingNote) await hooks.beforeNoteWrite?.({ folderId, path });
  const original = plan.existingNote ? await io.read({ folderId, path }) : undefined;
  const content = original ? appendRecording(capture, plan, original.content)
    : clip ? `# ${escaped(plan.title)}\n\n${webClipDetails(clip)}` : markdown(capture, plan);

  if (plan.files.length && !state.attachmentIdentity) {
    await verifyDestination();
    await io.createDirectory({ folderId, path: parent });
    const { identity } = await io.directoryIdentity({ folderId, path: parent });
    if (!validIdentity(identity)) throw new Error('无法确认附件目录');
    state.attachmentIdentity = identity;
    saveState(state, storage);
  }
  for (const file of plan.files) {
    await verifyDestination();
    await io.shareCopyFile({ id: capture.id, fileId: file.fileId, folderId, path: file.path });
  }
  await verifyDestination();
  let revision = original?.content === content ? original.revision : undefined;
  if (!revision) {
    const result = await io.write({ folderId, path, content, expected: original?.revision ?? null });
    revision = result.outcome === 'saved' ? result.revision : result.current?.content === content ? result.current.revision : undefined;
  }
  if (!revision) throw new Error(plan.existingNote ? '笔记已变化，请核对当前内容后重试保存录音' : '目标笔记已有不同内容，导入不会覆盖原文件');
  if (plan.existingNote) await hooks.noteWritten?.({ folderId, path });
  await verifyDestination();
  await io.shareRemove({ id: capture.id });
  clearSharePlan(capture.id, storage);
  return { path, content, revision };
}
