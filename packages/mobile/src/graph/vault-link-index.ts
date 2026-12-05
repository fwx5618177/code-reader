import { graphNeighbors } from '@code-reader/vault-views/graph-neighborhood';
import { attachmentMimeType } from '@code-reader/reading-formats/attachments';
import { isBaseFile, isCanvasFile } from '@code-reader/reading-formats/document-extensions';
import { normalizeVaultPath } from '@code-reader/reading-formats/vault-path';
import { mobileVault, type VaultDocument, type VaultEntry } from '../native-vault';
import { createVaultFileResolver } from '../reading-links';
import { decodeVaultAddress, fileName, folderName, isMarkdown, noteTitle, pathKey } from '../vault-paths';

export interface GraphNode {
  id: string;
  title: string;
  type: 'note' | 'canvas' | 'base' | 'attachment' | 'unresolved';
  degree: number;
}

export interface GraphEdge {
  source: string;
  target: string;
}

export interface GraphData {
  nodes: GraphNode[];
  edges: GraphEdge[];
}

export interface VaultLinks {
  nodes: Map<string, Omit<GraphNode, 'degree'>>;
  edges: GraphEdge[];
  incoming: ReadonlyMap<string, readonly string[]>;
  unreadable: string[];
  resolve(target: string, origin: string): string | undefined;
  sourcesMentioning(names: ReadonlySet<string>): string[];
}

interface NoteAliases {
  size: number;
  modified: number;
  aliases: string[];
}

interface ParsedFile extends NoteAliases {
  references: { notes: Set<string>; files: Set<string> };
  definitions: Set<string>;
}

type ReadFile = (input: { folderId: string; path: string }) => Promise<VaultDocument>;

function checkAborted(signal: AbortSignal) {
  if (signal.aborted) throw new DOMException('图谱索引已取消', 'AbortError');
}

export class VaultLinkIndex {
  private cache = new Map<string, ParsedFile>();
  private aliasCache = new Map<string, NoteAliases>();
  private snapshot: { files: readonly VaultEntry[]; value: VaultLinks } | undefined;
  private request = 0;
  private epoch = 0;

  constructor(readonly folderId: string, private readonly read: ReadFile = (input) => mobileVault.read(input)) {}

  invalidate(path?: string) {
    this.epoch += 1;
    this.snapshot = undefined;
    if (path) {
      this.cache.delete(path);
      this.aliasCache.delete(path);
    } else {
      this.cache.clear();
      this.aliasCache.clear();
    }
  }

  async readNoteAliases(files: readonly VaultEntry[], signal: AbortSignal): Promise<ReadonlyMap<string, readonly string[]>> {
    const epoch = this.epoch;
    const aliases = new Map<string, readonly string[]>();
    for (const { path, size, modified } of files) {
      if (!isMarkdown(path)) continue;
      checkAborted(signal);
      const cached = [this.cache.get(path), this.aliasCache.get(path)]
        .find((file) => file?.size === size && file.modified === modified);
      if (cached) {
        if (cached.aliases.length) aliases.set(path, cached.aliases);
        continue;
      }
      let document: VaultDocument;
      try {
        document = await this.read({ folderId: this.folderId, path });
      } catch {
        continue;
      }
      checkAborted(signal);
      const values = await readAliases(document.content);
      checkAborted(signal);
      if (epoch === this.epoch) this.aliasCache.set(path, { size, modified, aliases: values });
      if (values.length) aliases.set(path, values);
    }
    checkAborted(signal);
    if (epoch === this.epoch) {
      const paths = new Set(files.map(({ path }) => path));
      for (const path of this.aliasCache.keys()) if (!paths.has(path)) this.aliasCache.delete(path);
    }
    return aliases;
  }

  async update(files: readonly VaultEntry[], signal: AbortSignal): Promise<VaultLinks> {
    checkAborted(signal);
    if (this.snapshot?.files === files) return this.snapshot.value;
    const request = ++this.request;
    const epoch = this.epoch;
    const parsed = new Map<string, ParsedFile>();
    const unreadable: string[] = [];
    for (const { path, size, modified } of files) {
      const markdown = isMarkdown(path);
      const canvas = isCanvasFile(path);
      if (!markdown && !canvas) continue;
      let cached = this.cache.get(path);
      if (!cached || cached.size !== size || cached.modified !== modified) {
        let document;
        try {
          document = await this.read({ folderId: this.folderId, path });
        } catch {
          checkAborted(signal);
          unreadable.push(path);
          continue;
        }
        checkAborted(signal);
        const definitions = new Set<string>();
        const references = canvas ? (await import('../canvas-links')).canvasReferences(document.content, definitions) : {
          files: new Set<string>(),
          notes: document.content.includes('[') ? (await import('../markdown')).markdownReferences(document.content, definitions) : new Set<string>(),
        };
        cached = { size, modified, references, definitions, aliases: markdown ? await readAliases(document.content) : [] };
      }
      parsed.set(path, cached);
    }
    const paths = files.map(({ path }) => path);
    const resolveCanvas = files.some(({ path }) => isCanvasFile(path))
      ? (await import('../canvas-links')).canvasEntryLookup(paths) : () => undefined;
    checkAborted(signal);
    const value = buildLinks(files, parsed, unreadable, createVaultFileResolver(paths), resolveCanvas);
    if (request === this.request && epoch === this.epoch) {
      this.cache = parsed;
      this.snapshot = unreadable.length ? undefined : { files, value };
    }
    return value;
  }
}

async function readAliases(content: string): Promise<string[]> {
  if (!/^\uFEFF?---[ \t]*\r?\n/.test(content)) return [];
  const { readBaseProperties } = await import('@code-reader/vault-views/base-properties');
  try {
    const properties = readBaseProperties(content);
    const aliases = properties.get('aliases') ?? properties.get('alias');
    return typeof aliases === 'string' ? [aliases] : Array.isArray(aliases) ? aliases.filter((value): value is string => typeof value === 'string') : [];
  } catch {
    // 即使头部属性写坏，也继续索引正文中可以解析的链接。
    return [];
  }
}

function unresolvedAddress(target: string, origin: string): string | null {
  const decoded = decodeVaultAddress(target);
  if (/^[a-z][a-z\d+.-]*:|^\/\/|[\\\u0000]/i.test(decoded)) return null;
  if (!decoded.includes('/')) return decoded;
  const directory = folderName(origin);
  const path = /^\.{1,2}\//.test(decoded) && directory ? `${directory}/${decoded}` : decoded;
  const normalized = normalizeVaultPath(path);
  return normalized ? `/${normalized}` : null;
}

function buildLinks(files: readonly VaultEntry[], parsed: ReadonlyMap<string, ParsedFile>, unreadable: string[],
  findFile: ReturnType<typeof createVaultFileResolver>, findCanvasFile: (path: string) => string | undefined): VaultLinks {
  const nodes: VaultLinks['nodes'] = new Map();
  const titles = new Set<string>();
  const aliases = new Map<string, string | null>();
  for (const { path } of files) {
    const title = noteTitle(path);
    const type = attachmentMimeType(path) ? 'attachment' : isCanvasFile(path) ? 'canvas' : isBaseFile(path) ? 'base' : 'note';
    nodes.set(path, { id: path, title, type });
    titles.add(pathKey(title));
    for (const value of parsed.get(path)?.aliases ?? []) {
      const alias = pathKey(value.trim());
      if (!alias) continue;
      const prior = aliases.get(alias);
      aliases.set(alias, prior === undefined || prior === path ? path : null);
    }
  }
  const resolve = (target: string, origin: string) => {
    const path = findFile(target, origin);
    if (path) return path;
    const decoded = decodeVaultAddress(target);
    if (/[/\\\u0000:]/.test(decoded)) return undefined;
    const name = pathKey(decoded.trim());
    return titles.has(name) ? undefined : aliases.get(name) ?? undefined;
  };
  const edges: GraphEdge[] = [];
  const pairs = new Map<string, Set<string>>();
  const incoming = new Map<string, string[]>();
  for (const [source, file] of parsed) {
    const referenced = new Set<string>();
    const mark = (reference: string, resolved: string | undefined, exact: boolean) => {
      let target = resolved;
      if (!target) {
        const address = exact ? `/${reference}` : unresolvedAddress(reference, source);
        if (!address) return;
        target = `\0${pathKey(address)}`;
        if (!nodes.has(target)) nodes.set(target, { id: target, title: address, type: 'unresolved' });
      }
      if (source === target || referenced.has(target)) return;
      referenced.add(target);
      if (nodes.get(target)?.type !== 'unresolved') {
        const sources = incoming.get(target) ?? [];
        sources.push(source);
        incoming.set(target, sources);
      }
      const [first, second] = source < target ? [source, target] : [target, source];
      const neighbors = pairs.get(first) ?? new Set<string>();
      if (neighbors.has(second)) return;
      neighbors.add(second);
      pairs.set(first, neighbors);
      edges.push({ source, target });
    };
    for (const reference of file.references.notes) mark(reference, resolve(reference, source), false);
    for (const path of file.references.files) mark(path, findCanvasFile(path), true);
  }
  const sourcesMentioning = (names: ReadonlySet<string>) => {
    const mentions = (references: ReadonlySet<string>) => {
      for (const reference of references) {
        const name = fileName(decodeVaultAddress(reference).trim());
        if (names.has(pathKey(name)) || names.has(pathKey(noteTitle(name)))) return true;
      }
      return false;
    };
    const sources: string[] = [];
    for (const [source, file] of parsed) {
      if (mentions(file.references.notes) || mentions(file.definitions)) sources.push(source);
    }
    return sources;
  };
  return { nodes, edges, incoming, unreadable, resolve, sourcesMentioning };
}

export function graphView(snapshot: VaultLinks, options: {
  attachments: boolean;
  orphans: boolean;
  unresolved: boolean;
  focus?: string;
  depth?: number;
}): GraphData {
  const { attachments, orphans, unresolved, focus, depth = 1 } = options;
  if (focus !== undefined && !snapshot.nodes.has(focus)) return { nodes: [], edges: [] };
  const nodes = new Map(snapshot.nodes);
  for (const [id, node] of nodes) {
    if (id !== focus && ((node.type === 'attachment' && !attachments) || (node.type === 'unresolved' && !unresolved))) nodes.delete(id);
  }
  let edges = snapshot.edges.filter(({ source, target }) => nodes.has(source) && nodes.has(target));
  if (focus !== undefined) {
    const local = graphNeighbors(edges, focus, depth);
    for (const id of nodes.keys()) if (!local.has(id)) nodes.delete(id);
    edges = edges.filter(({ source, target }) => local.has(source) && local.has(target));
  }
  const degree = new Map<string, number>();
  for (const { source, target } of edges) {
    degree.set(source, (degree.get(source) ?? 0) + 1);
    degree.set(target, (degree.get(target) ?? 0) + 1);
  }
  return { nodes: Array.from(nodes.values(), (node) => ({ ...node, degree: degree.get(node.id) ?? 0 }))
    .filter((node) => orphans || node.degree > 0 || node.id === focus), edges };
}
