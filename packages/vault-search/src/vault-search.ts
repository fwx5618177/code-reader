import { attachmentMimeType } from '@code-reader/reading-formats/attachments';
import { DOCUMENT_EXTENSIONS } from '@code-reader/reading-formats/document-extensions';
import type { SearchQuery } from './search-query.js';
import { foldSearchText, normalizeSearchSource, searchExcerpt, type SearchExcerpt, type SearchLocation } from './search-text.js';
import { makeSignature } from './search-signature.js';
import { analyzeMarkdown, MARKDOWN_SEARCH_VERSION, type MarkdownFields, type MarkdownSearchData } from './markdown-search.js';
import { matchDocument, usesMarkdown } from './document-query.js';

export interface SearchFile {
  path: string;
  /** 同路径条目的独立索引标识，缺省时使用路径。 */
  key?: string;
  modified: number;
  size: number;
  created?: number;
  revision?: string;
  markdown?: boolean;
  body?: boolean;
}

export interface SearchMetadata extends Pick<SearchFile, 'path' | 'modified' | 'size' | 'revision'> {
  signature: Uint32Array;
  markdownFields?: MarkdownFields;
}

export interface CachedNote extends SearchMetadata {
  content: string;
}

export interface CachedSource {
  content: string;
  markdown?: MarkdownSearchData;
}

export interface CachedMarkdown {
  path: string;
  content: string;
  markdown: MarkdownSearchData;
}

export interface IndexStore {
  metadata(): Promise<SearchMetadata[]>;
  get(paths: readonly string[]): Promise<Array<CachedSource | undefined>>;
  write(rows: readonly CachedNote[]): Promise<void>;
  writeMarkdown(rows: readonly CachedMarkdown[]): Promise<ReadonlySet<string>>;
  remove(paths: readonly string[]): Promise<void>;
}

export interface IndexedDraft {
  path: string;
  key?: string;
  content: string;
}

export interface SearchHit {
  path: string;
  key?: string;
  location?: SearchLocation;
  excerpt?: SearchExcerpt;
}

export interface SearchPresentation {
  expandedContext?: boolean;
  order?: 'name-asc' | 'name-desc' | 'modified-desc' | 'modified-asc' | 'created-desc' | 'created-asc';
}

export interface IndexProgress {
  completed: number;
  total: number;
  unreadable: number;
  persistent: boolean;
}

const BATCH = 20;
const MAX_WRITE_UNITS = 768 * 1024;
const MAX_READ_BYTES = 1536 * 1024;

function* batches<T extends { size: number }>(files: readonly T[]): IterableIterator<T[]> {
  let offset = 0;
  while (offset < files.length) {
    const first = files[offset++]!;
    const batch = [first];
    let total = first.size;
    while (batch.length < BATCH && files[offset] && total + files[offset]!.size <= MAX_READ_BYTES) {
      const next = files[offset++]!;
      batch.push(next);
      total += next.size;
    }
    yield batch;
  }
}

export function checkSearchAbort(signal: AbortSignal) {
  if (signal.aborted) throw new DOMException('搜索已取消', 'AbortError');
}

interface FileInfo extends SearchFile {
  cacheKey: string;
  name: string;
  body: boolean;
  markdown: boolean;
  foldedName: string;
  foldedPath: string;
}

export class VaultSearch {
  private files: FileInfo[] = [];
  private drafts = new Map<string, string>();
  private records = new Map<string, SearchMetadata>();
  private stored: Map<string, SearchMetadata> | undefined;
  private persistent = true;

  constructor(private readonly store: IndexStore,
    private readonly read: (paths: readonly string[], signal: AbortSignal) => Promise<ReadonlyMap<string, string>>) {}

  async update(files: readonly SearchFile[], drafts: readonly IndexedDraft[], force: boolean, signal: AbortSignal,
    progress?: (value: IndexProgress) => void, invalidate: ReadonlySet<string> = new Set()): Promise<IndexProgress> {
    checkSearchAbort(signal);
    const overlay = new Map(drafts.map(({ key, path, content }) => [key ?? path, normalizeSearchSource(content)]));
    this.drafts = overlay;
    this.files = files.map((file) => {
      const name = file.path.slice(file.path.lastIndexOf('/') + 1);
      const dot = name.lastIndexOf('.');
      const markdown = file.markdown ?? (dot > 0 && DOCUMENT_EXTENSIONS.markdown.includes(name.slice(dot).toLowerCase()));
      return {
        ...file, name, markdown, cacheKey: file.key ?? file.path, body: file.body ?? !attachmentMimeType(file.path),
        foldedName: foldSearchText(name.normalize('NFC')), foldedPath: foldSearchText(file.path.normalize('NFC')),
      };
    });
    const originals = this.files.filter(({ cacheKey, body, size, modified }) => body && !(size === 0 && modified === 0 && overlay.has(cacheKey)));
    if (!this.stored) {
      const stored = await this.cached(() => this.store.metadata());
      checkSearchAbort(signal);
      this.stored = new Map(stored?.map((entry) => [entry.path, entry]));
    }
    const stored = this.stored;
    const alive = new Set(originals.map(({ cacheKey }) => cacheKey));
    const removed = [...stored.keys()].filter((path) => !alive.has(path));
    const current = new Map<string, SearchMetadata>();
    const changed: FileInfo[] = [];
    for (const file of originals) {
      const cached = stored.get(file.cacheKey);
      if (!force && !invalidate.has(file.cacheKey) && cached && cached.modified === file.modified &&
        cached.size === file.size && cached.revision === file.revision) current.set(file.cacheKey, cached);
      else changed.push(file);
    }
    this.records = current;
    let completed = current.size;
    let unreadable = 0;
    const report = (): IndexProgress => ({ completed, total: originals.length, unreadable, persistent: this.persistent });
    progress?.(report());
    if (removed.length > 0) {
      if (await this.cached(async () => { await this.store.remove(removed); return true; })) {
        for (const path of removed) stored.delete(path);
      }
      checkSearchAbort(signal);
    }
    let pending: CachedNote[] = [];
    let units = 0;
    let lastProgress = completed;
    const flush = async () => {
      checkSearchAbort(signal);
      const accepted = !pending.length || await this.cached(async () => { await this.store.write(pending); return true; });
      for (const { content: _content, ...row } of pending) {
        // 已提交的正文必须和其签名一起保留，供下一次扫描复用。
        if (accepted) stored.set(row.path, row);
        if (!signal.aborted) current.set(row.path, row);
      }
      checkSearchAbort(signal);
      pending = [];
      units = 0;
      lastProgress = completed;
      progress?.(report());
    };
    for (const group of batches(changed)) {
      const keys = group.map(({ cacheKey }) => cacheKey);
      const sources = await this.readSources(keys, signal);
      const stale = keys.filter((key) => !sources?.has(key) && stored.delete(key));
      if (stale.length) {
        await this.cached(() => this.store.remove(stale));
        checkSearchAbort(signal);
      }
      for (const { cacheKey, modified, size, revision } of group) {
        const raw = sources?.get(cacheKey);
        if (raw === undefined) {
          unreadable++;
        } else {
          const content = normalizeSearchSource(raw);
          if (pending.length && units + content.length > MAX_WRITE_UNITS) await flush();
          pending.push({ path: cacheKey, modified, size, revision, content, signature: makeSignature(foldSearchText(content)) });
          units += content.length;
        }
        completed++;
        if (units >= MAX_WRITE_UNITS || completed - lastProgress >= BATCH) await flush();
      }
    }
    await flush();
    return report();
  }

  async find(query: SearchQuery, signal: AbortSignal, presentation?: SearchPresentation): Promise<SearchHit[]> {
    const files = this.files;
    const records = this.records;
    const drafts = this.drafts;
    const named: SearchHit[] = [];
    const body: SearchHit[] = [];
    const candidates: FileInfo[] = [];
    const needsMarkdown = usesMarkdown(query);
    const identity = ({ path, key }: FileInfo): SearchHit => key === undefined ? { path } : { path, key };
    const decide = (file: FileInfo, source?: string, markdown?: MarkdownSearchData) => {
      const record = records.get(file.cacheKey);
      const cached = record?.markdownFields;
      return matchDocument(query, file, record?.signature, source,
        markdown?.fields ?? (cached?.version === MARKDOWN_SEARCH_VERSION ? cached : undefined), markdown);
    };
    for (const file of files) {
      const draft = drafts.get(file.cacheKey);
      const structure = draft !== undefined && file.markdown && needsMarkdown ? analyzeMarkdown(draft) : undefined;
      const result = decide(file, draft, structure);
      if (result === true) named.push(identity(file));
      else if (result && draft !== undefined) body.push({ ...identity(file), location: result, excerpt: searchExcerpt(draft, result, presentation?.expandedContext) });
      else if (result !== false && draft === undefined && records.has(file.cacheKey)) candidates.push(file);
    }
    for (const group of batches(candidates)) {
      checkSearchAbort(signal);
      // 写盘失败时不能把旧版本的正文和新签名混用。
      const keys = group.map(({ cacheKey }) => cacheKey);
      const cache = keys.filter((key) => records.get(key) === this.stored?.get(key));
      const saved = cache.length ? await this.cached(() => this.store.get(cache)) : [];
      checkSearchAbort(signal);
      const text = new Map(cache.map((key, index) => [key, saved?.[index]]));
      const missing = keys.filter((key) => text.get(key) === undefined);
      const originals = missing.length ? await this.readSources(missing, signal) : undefined;
      const newMarkdown: CachedMarkdown[] = [];
      for (const file of group) {
        const stored = text.get(file.cacheKey);
        const raw = stored?.content ?? originals?.get(file.cacheKey);
        if (raw === undefined) continue;
        const source = stored ? raw : normalizeSearchSource(raw);
        let markdown = stored?.markdown?.fields?.version === MARKDOWN_SEARCH_VERSION ? stored.markdown : undefined;
        if (file.markdown && needsMarkdown && !markdown) {
          markdown = analyzeMarkdown(source);
          if (stored) newMarkdown.push({ path: file.cacheKey, content: source, markdown });
        }
        const result = decide(file, source, markdown);
        if (result === true) named.push(identity(file));
        else if (result) body.push({ ...identity(file), location: result, excerpt: searchExcerpt(source, result, presentation?.expandedContext) });
      }
      if (newMarkdown.length) {
        checkSearchAbort(signal);
        const written = await this.cached(() => this.store.writeMarkdown(newMarkdown));
        checkSearchAbort(signal);
        for (const row of newMarkdown) {
          const current = records.get(row.path);
          if (written?.has(row.path) && current && this.stored?.get(row.path) === current) current.markdownFields = row.markdown.fields;
        }
      }
    }
    checkSearchAbort(signal);
    if (presentation?.order) {
      const [field, direction] = presentation.order.split('-');
      const sign = direction === 'desc' ? -1 : 1;
      const byKey = new Map(files.map((file) => [file.cacheKey, file]));
      const names = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
      return [...named, ...body].sort((a, b) => {
        const first = byKey.get(a.key ?? a.path)!;
        const second = byKey.get(b.key ?? b.path)!;
        if (field === 'created' || field === 'modified') {
          const left = first[field];
          const right = second[field];
          if (left === undefined && right !== undefined) return 1;
          if (right === undefined && left !== undefined) return -1;
          if (left !== undefined && right !== undefined && left !== right) return sign * (left - right);
        }
        const byName = names.compare(first.name, second.name);
        return (field === 'name' ? sign * byName : byName) || names.compare(a.path, b.path);
      });
    }
    const order = new Map(files.map(({ cacheKey }, index) => [cacheKey, index]));
    const compareOrder = (a: SearchHit, b: SearchHit) => order.get(a.key ?? a.path)! - order.get(b.key ?? b.path)!;
    named.sort(compareOrder);
    body.sort(compareOrder);
    return [...named, ...body];
  }

  private async cached<T>(task: () => Promise<T>): Promise<T | undefined> {
    try {
      return await task();
    } catch {
      this.persistent = false;
      return undefined;
    }
  }

  private async readSources(paths: readonly string[], signal: AbortSignal): Promise<ReadonlyMap<string, string> | undefined> {
    checkSearchAbort(signal);
    let value;
    try { value = await this.read(paths, signal); } catch { /* 文件提供方可能暂时无法读取。 */ }
    checkSearchAbort(signal);
    return value;
  }
}
