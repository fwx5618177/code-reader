import { attachmentMimeType } from '@code-reader/reading-formats/attachments';
import type { SearchFile } from '@code-reader/vault-search/engine';
import { normalizeSearchSource, sourceMatch, type SearchLocation } from '@code-reader/vault-search/text';
import type { CanvasFileEntry } from '../canvas/canvas-files';
import { isWritingDocument } from '../documents/constants';
import { getFileTypeId } from '../documents/file-types';
import { topLevelBlockAtLine, type SourceLocation } from '../markdown/extract';

export interface DesktopSearchEntry {
  entry: CanvasFileEntry;
  file: SearchFile;
  source?: string;
}

export interface DesktopSearchCatalog {
  ids: ReadonlyMap<string, DesktopSearchEntry>;
  files: readonly SearchFile[];
  changed: readonly string[];
}

const encoder = new TextEncoder();
const unchanged: readonly string[] = [];

function timestamp(value: Date): number {
  const time = value.getTime();
  return Number.isFinite(time) ? time : 0;
}

function sameContentStamp(first: SearchFile, next: SearchFile): boolean {
  return first.modified === next.modified && first.size === next.size && first.revision === next.revision;
}

function sameFile(first: SearchFile, next: SearchFile): boolean {
  return sameContentStamp(first, next) && first.path === next.path && first.created === next.created &&
    first.markdown === next.markdown && first.body === next.body;
}

export function createDesktopSearchCatalog(entries: readonly CanvasFileEntry[], previous?: DesktopSearchCatalog): DesktopSearchCatalog {
  const ids = new Map<string, DesktopSearchEntry>();
  const files: SearchFile[] = [];
  const changed: string[] = [];
  for (const entry of entries) {
    const { path, item } = entry;
    if (item.isDeleted) continue;
    const last = previous?.ids.get(item.id);
    // filePath 表示已登记的附件，PDF、电子书等条目的提取文本不参与原文件正文查询。
    // 托管写作文档的标题不决定是否为附件，正文类型与它实际打开的编辑器一致。
    const managedWriting = !item.relativeFilePath && !item.filePath && isWritingDocument(item);
    const binary = Boolean(item.filePath || (!managedWriting && attachmentMimeType(path)));
    const source = binary ? undefined : (item.content ?? '');
    const revision = item.sourceRevision ?? item.fileRevision;
    const file: SearchFile = {
      path,
      key: item.id,
      modified: timestamp(item.updatedAt),
      created: timestamp(item.createdAt),
      size: binary ? (item.fileSize ?? 0) : last && last.source === source ? last.file.size : encoder.encode(source).byteLength,
      revision: revision ? `${item.id}:${revision}` : item.id,
      body: binary ? false : managedWriting ? true : undefined,
      markdown: managedWriting ? getFileTypeId(item.title) === 'markdown' : undefined,
    };
    const stable = last && sameFile(last.file, file);
    if (last && last.source !== source && sameContentStamp(last.file, file)) changed.push(item.id);
    const record = { entry, file: stable ? last.file : file, source };
    ids.set(item.id, record);
    files.push(record.file);
  }
  return {
    ids,
    files: previous?.files.length === files.length && files.every((file, index) => file === previous.files[index])
      ? previous.files : files,
    changed: changed.length ? changed : previous?.changed ?? unchanged,
  };
}

/** 资料目录已经含有 SQLite 的正文快照，Worker 只按需接收请求中的原文。 */
export function readDesktopSearchCatalog(catalog: DesktopSearchCatalog, ids: readonly string[]): Array<{ path: string; content: string }> {
  const documents: Array<{ path: string; content: string }> = [];
  for (const id of ids) {
    const content = catalog.ids.get(id)?.source;
    if (content !== undefined) documents.push({ path: id, content });
  }
  return documents;
}

export function resolveDesktopSearchLocation(
  entry: CanvasFileEntry,
  raw: string,
  location: SearchLocation
): SourceLocation | undefined {
  const source = normalizeSearchSource(raw);
  const match = sourceMatch(source, location);
  if (!match) return undefined;
  const { line, from } = match;
  if (!isWritingDocument(entry.item)) {
    const lineStart = from > 0 ? source.lastIndexOf('\n', from - 1) + 1 : 0;
    const lineEnd = source.indexOf('\n', from);
    return { line, block: 0, text: source.slice(lineStart, lineEnd < 0 ? undefined : lineEnd) };
  }
  const fileType = getFileTypeId(entry.item.relativeFilePath ?? entry.item.title);
  if (fileType === 'plain') return { line, block: line - 1 };
  if (fileType !== 'markdown') return { line, block: 0 };
  return { line, block: topLevelBlockAtLine(source, line - 1) ?? 0 };
}
