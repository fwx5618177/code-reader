import {
  createCommonMarkParser, parseWikiLinkInner, wikiEmbedExtension, wikiLinkExtension,
  type BlockNode, type InlineExtension, type InlineNode, type TableNode,
} from '@code-reader/markdown-parser';
import { attachmentMimeType } from '@code-reader/reading-formats/attachments';
import { DOCUMENT_EXTENSIONS } from '@code-reader/reading-formats/document-extensions';
import type { BaseRow } from '@code-reader/vault-views/base-expression';
import { locateFrontmatter } from '@code-reader/vault-views/markdown-frontmatter';
import { readBaseProperties, type BaseProperties } from '@code-reader/vault-views/base-properties';
import type { VaultEntry } from '../native-vault';
import { fileName, folderName, isMarkdown, resolveFileLink } from '../vault-paths';

interface Reference {
  target: string;
  embed?: boolean;
  standard?: boolean;
}

export interface BaseNoteData {
  properties: BaseProperties;
  tags: readonly string[];
  references: readonly Reference[];
  editable: boolean;
}

export interface BaseVaultRow extends BaseRow {
  editable: boolean;
}

const extensions = new Set(Object.values(DOCUMENT_EXTENSIONS).flat());
const tagPattern = /(?:^|\s)#([\p{L}\p{N}_/-]+)/gu;
const wikiPattern = /\[\[([^\[\]\n]+)\]\]/g;
const titleColumns = new Set(['file.name', 'file.basename', 'file.path']);

export const isBaseTitleColumn = (column: string): boolean => titleColumns.has(column);

const inlineEmbed: InlineExtension = {
  name: 'wiki_embed',
  trigger: '!',
  match(source, position) {
    if (source[position + 1] !== '[') return null;
    const match = wikiLinkExtension.match(source, position + 1);
    return match ? { ...match, length: match.length + 1 } : null;
  },
};

const parser = createCommonMarkParser({
  html: false, gfm: true, footnotes: true,
  inlineExtensions: [inlineEmbed, wikiLinkExtension], blockExtensions: [wikiEmbedExtension],
});

function extensionOf(path: string): string {
  const name = fileName(path);
  const dot = name.lastIndexOf('.');
  if (dot < 1) return '';
  const suffix = name.slice(dot).toLowerCase();
  return extensions.has(suffix) || attachmentMimeType(name) ? name.slice(dot) : '';
}

function collectYamlLinks(input: unknown, references: Reference[], seen = new WeakSet<object>()): void {
  if (typeof input === 'string') {
    for (const match of input.matchAll(wikiPattern)) {
      const parts = parseWikiLinkInner(match[1]!);
      if (parts?.target) references.push({ target: parts.target });
    }
  } else if ((input instanceof Map || Array.isArray(input)) && !seen.has(input)) {
    seen.add(input);
    for (const value of input instanceof Map ? input.values() : input) collectYamlLinks(value, references, seen);
  }
}

function markdownFields(body: string, tags: Set<string>, references: Reference[]) {
  if (!body.includes('#') && !body.includes(']') && !body.includes('<')) return;
  const wiki = (node: BlockNode | InlineNode) => {
    if (node.name !== 'wiki_link' && node.name !== 'wiki_embed') return;
    const parts = parseWikiLinkInner(node.content ?? '');
    if (parts?.target) references.push({ target: parts.target, embed: node.name === 'wiki_embed' });
  };
  const inline = (node: InlineNode) => {
    wiki(node);
    if (node.type === 'text') {
      for (const match of node.content.matchAll(tagPattern)) {
        const tag = match[1]!.replace(/[/-]+$/, '');
        if (tag && !/^\d+$/.test(tag)) tags.add('#' + tag);
      }
    }
    if ((node.type === 'link' || node.type === 'image') && node.url && !/^(?:[a-z][a-z\d+.-]*:|#|\/\/)/i.test(node.url)) {
      const target = node.url.split(/[?#]/, 1)[0];
      if (target) references.push({ target, standard: true, embed: node.type === 'image' });
    }
    node.children?.forEach(inline);
  };
  const block = (node: BlockNode) => {
    wiki(node);
    node.inline?.forEach(inline);
    node.children?.forEach(block);
    if (node.type === 'table') {
      const table = node as TableNode;
      for (const row of [table.header, ...table.rows]) row.cells.forEach(block);
    }
  };
  block(parser.parse(body).document);
}

export function parseBaseNote(source: string): BaseNoteData {
  let properties: BaseProperties;
  let editable = true;
  try {
    properties = readBaseProperties(source);
  } catch {
    properties = new Map();
    editable = false;
  }
  const rawTags = properties.get('tags') ?? properties.get('tag');
  const tagValues: readonly unknown[] = Array.isArray(rawTags) ? rawTags : typeof rawTags === 'string' ? rawTags.split(/[\s,]+/) : [];
  const tags = new Set<string>();
  for (const raw of tagValues) {
    const tag = typeof raw === 'string' ? raw.trim().replace(/^#/, '') : '';
    if (tag) tags.add('#' + tag);
  }
  const references: Reference[] = [];
  collectYamlLinks(properties, references);
  const start = locateFrontmatter(source)?.bodyStart ?? 0;
  markdownFields(source.slice(start).replace(/^\uFEFF/, ''), tags, references);
  return { properties, tags: [...tags], references, editable };
}

/** 仅访问引用字段时解析其目标，反链索引在当前批次计算一次。 */
class FileProperties extends Map<string, unknown> {
  constructor(entries: Iterable<readonly [string, unknown]>, private readonly lazy: ReadonlyMap<string, () => unknown>) {
    super(entries);
  }

  override get(key: string): unknown {
    if (!this.has(key) && this.lazy.has(key)) this.set(key, this.lazy.get(key)?.());
    return super.get(key);
  }
}

const indexKey = (path: string) => path.normalize('NFC').toLowerCase();

export function baseLinkResolver(paths: readonly string[]) {
  const candidates = new Map<string, string[]>();
  for (const path of paths) {
    const name = fileName(path);
    const ext = extensionOf(path);
    for (const key of new Set([indexKey(name), indexKey(name.slice(0, name.length - ext.length))])) {
      const matches = candidates.get(key) ?? [];
      matches.push(path);
      candidates.set(key, matches);
    }
  }
  return (target: string, origin: string, standard = false): string | undefined => {
    let decoded = target;
    try { decoded = decodeURIComponent(target); } catch { /* 保留文件名中的字面百分号。 */ }
    const matches = candidates.get(indexKey(fileName(decoded)));
    if (!matches) return undefined;
    const reference = standard && !/^(?:\/|\.{1,2}\/)/.test(decoded) ? './' + target : target;
    return resolveFileLink(reference, origin, matches, extensionOf);
  };
}

const instant = (timestamp?: number): string | undefined =>
  timestamp !== undefined && timestamp > 0 ? new Date(timestamp).toJSON() ?? undefined : undefined;

export function buildBaseVaultRows(files: readonly VaultEntry[], notes: ReadonlyMap<string, BaseNoteData>): BaseVaultRow[] {
  const resolve = baseLinkResolver(files.map(({ path }) => path));
  let backlinks: Map<string, string[]> | undefined;
  const rows = files.map(({ path, size, modified, created }) => {
    const properties = notes.get(path);
    const note = properties?.properties ?? new Map<string, unknown>();
    const name = fileName(path);
    const dot = name.lastIndexOf('.');
    const resolved = (embedOnly: boolean) => [...new Set((properties?.references ?? [])
      .filter((reference) => !embedOnly || reference.embed)
      .map(({ target, standard }) => resolve(target, path, standard) ?? target))];
    const file = new FileProperties([
      ['name', name], ['basename', dot > 0 ? name.slice(0, dot) : name], ['path', path],
      ['folder', folderName(path)], ['ext', dot > 0 ? name.slice(dot + 1).toLowerCase() : ''],
      ['ctime', instant(created)], ['mtime', instant(modified)], ['size', size], ['properties', note],
      ['tags', properties?.tags ?? []],
    ], new Map<string, () => unknown>([
      ['links', () => resolved(false)],
      ['embeds', () => resolved(true)],
      ['backlinks', () => {
        if (!backlinks) {
          backlinks = new Map();
          for (const row of rows) for (const link of row.file.get('links') as string[]) {
            const sources = backlinks.get(link) ?? [];
            sources.push(row.id);
            backlinks.set(link, sources);
          }
        }
        return backlinks.get(path) ?? [];
      }],
    ]));
    return { id: path, note, file, editable: isMarkdown(path) && properties?.editable === true };
  });
  return rows;
}
