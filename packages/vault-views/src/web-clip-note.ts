import { DOCUMENT_EXTENSIONS } from '@code-reader/reading-formats/document-extensions';
import { locateFrontmatter } from './markdown-frontmatter.js';

export type WebClipPlacement = 'top' | 'bottom';
export type WebClipDestination = { kind: 'new'; directory?: string }
  | { kind: 'note'; path: string; placement: WebClipPlacement }
  | { kind: 'daily'; placement: WebClipPlacement };

interface ClipIdentity {
  id: string;
  receipt: string;
}

export interface NoteWebClip extends ClipIdentity {
  title: string;
  url: string;
  capturedAt: number;
  mode: 'article' | 'selection' | 'link';
  markdown: string;
}

const CLIP_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;
const RECEIPT = /^[0-9a-f]{64}$/u;
export { dailyNoteFileName, dailyNoteHeading, localDayKey } from './daily-notes.js';
const modeLabel = { article: '网页正文', selection: '文字选区', link: '网页链接' } as const;
const pathEncoder = new TextEncoder();

function isRelativeClipPath(value: unknown): value is string {
  if (typeof value !== 'string' || !value || value.length > 2048 || /[\\:"<>|?*\p{Cc}\uD800-\uDFFF]/u.test(value)) return false;
  return value.split('/').every((part) => part && !part.startsWith('.') && !/[ .]$/u.test(part) && pathEncoder.encode(part).length <= 255);
}

/** 剪藏记录只携带界面建议，写入地址由收件箱在当前知识库中另行确认。 */
export function parseWebClipDestination(value: unknown): WebClipDestination | undefined {
  if (value === undefined) return undefined;
  const invalid = () => new Error('剪藏保存目标无效。');
  if (!value || typeof value !== 'object' || Array.isArray(value) || !Object.hasOwn(value, 'kind')) throw invalid();
  const preset = value as Record<string, unknown>;
  const keys = Object.keys(preset);
  if (preset.kind === 'new') {
    if (keys.length === 1) return { kind: 'new' };
    if (keys.length === 2 && Object.hasOwn(preset, 'directory') && isRelativeClipPath(preset.directory)) {
      return { kind: 'new', directory: preset.directory };
    }
    throw invalid();
  }
  const { path, placement } = preset;
  if (!Object.hasOwn(preset, 'placement') || (placement !== 'top' && placement !== 'bottom')) throw invalid();
  if (preset.kind === 'daily' && keys.length === 2) return { kind: 'daily', placement };
  if (preset.kind === 'note' && keys.length === 3 && Object.hasOwn(preset, 'path') && isRelativeClipPath(path)
      && DOCUMENT_EXTENSIONS.markdown.some((extension) => path.toLowerCase().endsWith(extension))) {
    return { kind: 'note', path, placement };
  }
  throw invalid();
}

export function resolveWebClipPath(paths: Iterable<string>, desired: string): string | undefined {
  const normalized = desired.normalize('NFC');
  let match: string | undefined;
  let ambiguous = false;
  for (const path of paths) {
    if (path === desired) return path;
    if (path.normalize('NFC') !== normalized) continue;
    if (match !== undefined && match !== path) ambiguous = true;
    match = path;
  }
  return ambiguous ? undefined : match;
}

export function webClipMarkerPrefix(id: string): string {
  if (!CLIP_ID.test(id)) throw new Error('剪藏标识无效。');
  return `<!-- code-reader-web-clip:${id.toLowerCase()}:`;
}

export function hasWebClip(source: string, { id, receipt }: ClipIdentity): boolean {
  const prefix = webClipMarkerPrefix(id);
  if (!RECEIPT.test(receipt)) throw new Error('剪藏内容校验值无效。');
  if (!source.includes(prefix)) return false;
  // 只识别独立的标记行，忽略正文中内嵌的同类字符串。
  const marker = new RegExp(`^\\uFEFF?${prefix}([^\\r\\n]*)$`, 'gmu');
  let found = false;
  for (const match of source.matchAll(marker)) {
    if (found) throw new Error('目标笔记中存在多处同一剪藏，请核对后重试。');
    if (match[1] !== `${receipt} -->`) throw new Error('剪藏内容与目标笔记中的记录冲突。');
    found = true;
  }
  return found;
}

function clipSection(clip: NoteWebClip, line: string): string {
  if (!/^https?:\/\//iu.test(clip.url) || /[\\\u0000-\u0020\u007f-\u009f]/u.test(clip.url)) throw new Error('剪藏来源地址无效。');
  const url = new URL(clip.url);
  if (!url.hostname || url.username || url.password) throw new Error('剪藏来源地址无效。');
  const title = (clip.title.replace(/[\p{Cc}\u2028\u2029]+/gu, ' ').trim() || '网页剪藏')
    .replace(/[\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e]/gu, '\\$&');
  const captured = new Date(clip.capturedAt);
  if (!Number.isFinite(captured.getTime()) || !Object.hasOwn(modeLabel, clip.mode)) throw new Error('剪藏时间或方式无效。');
  const sourceLink = url.href.replace(/&/g, '&amp;');
  const provenance = [`来源：[打开原始链接](<${sourceLink}>)`, `剪藏时间：${captured.toISOString()}`, `剪藏方式：${modeLabel[clip.mode]}`];
  const blocks = [`${webClipMarkerPrefix(clip.id)}${clip.receipt} -->`, `## ${title}`, ...provenance];
  if (clip.markdown) blocks.push(clip.markdown);
  return blocks.join(line + line);
}

export function insertWebClip(source: string, clip: NoteWebClip, placement: WebClipPlacement): string {
  if (hasWebClip(source, clip)) return source;
  if (placement !== 'top' && placement !== 'bottom') throw new Error('剪藏写入位置无效。');
  const line = /\r\n|\r|\n/u.exec(source)?.[0] ?? '\n';
  const offset = placement === 'top' ? locateFrontmatter(source)?.bodyStart ?? (source.startsWith('\uFEFF') ? 1 : 0) : source.length;
  const before = source.slice(0, offset);
  const after = source.slice(offset);
  const blank = line + line;
  const leading = !before || before === '\uFEFF' || before.endsWith(blank) ? '' : before.endsWith(line) ? line : blank;
  const block = clipSection(clip, line);
  const trailing = after ? block.endsWith(blank) ? '' : block.endsWith(line) ? line : blank : /(?:\r\n|\r|\n)$/u.test(block) ? '' : line;
  return before + leading + block + trailing + after;
}
