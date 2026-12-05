import { DOCUMENT_EXTENSIONS } from '@code-reader/reading-formats/document-extensions';
import { normalizeVaultPath } from '@code-reader/reading-formats/vault-path';
import type { KnowledgeItem, Tag } from '../../types/knowledge';
import type { CanvasFileEntry } from '../canvas/canvas-files';
import type { LinkIndex } from '../links';
import { inlineTags } from '../transfer/obsidian';
import { extractWikiLinks } from '../markdown/extract';
import { markdownTokenizer } from '../markdown/parser';
import { splitFrontmatter } from '@code-reader/vault-views/markdown-frontmatter';
import type { BaseRow } from '@code-reader/vault-views/base-expression';
import { readBaseProperties, type BaseProperties } from '@code-reader/vault-views/base-properties';

export interface BaseWorkspaceRow extends BaseRow {
  item: KnowledgeItem;
  editable: boolean;
}

const noteCache = new WeakMap<KnowledgeItem, BaseProperties>();
const markdownExtensions = new Set(DOCUMENT_EXTENSIONS.markdown);
const encoder = new TextEncoder();

export function isBaseMarkdown(title: string): boolean {
  const lastDot = title.lastIndexOf('.');
  return lastDot === -1 || markdownExtensions.has(title.slice(lastDot).toLowerCase());
}

function localLinkPath(path: string, folder: string): string | null {
  if (!path || /^(?:[a-z][a-z\d+.-]*:|#|\/\/)/i.test(path)) return null;
  const withoutFragment = path.split(/[?#]/, 1)[0]!;
  let destination = withoutFragment;
  try { destination = decodeURIComponent(withoutFragment); } catch { /* 保留原文路径。 */ }
  return normalizeVaultPath(destination.startsWith('/') || !folder ? destination : `${folder}/${destination}`) || null;
}

function yamlLinks(input: unknown, seen = new WeakSet<object>()): string[] {
  if (typeof input === 'string') return input.includes('[[') ? extractWikiLinks(input).map(({ target }) => target) : [];
  if (!(input instanceof Map || Array.isArray(input)) || seen.has(input)) return [];
  seen.add(input);
  return [...(input instanceof Map ? input.values() : input)].flatMap((item) => yamlLinks(item, seen));
}

/** Markdown 内链由现有分词器识别，代码、外部网址和锚点本身不会作为文件。 */
function markdownLinks(content: string, folder: string): { targets: string[]; embeds: string[] } {
  const targets: string[] = [];
  const embeds: string[] = [];
  if (!content.includes(']')) return { targets, embeds };
  for (const token of markdownTokenizer.parse(splitFrontmatter(content).body, {})) {
    if (token.type === 'wiki_embed' && token.meta.target) embeds.push(token.meta.target);
    for (const child of token.children ?? []) {
      if (child.type !== 'link_open' && child.type !== 'image') continue;
      const path = localLinkPath(child.attrGet(child.type === 'image' ? 'src' : 'href') ?? '', folder);
      if (!path) continue;
      targets.push(path);
      if (child.type === 'image') embeds.push(path);
    }
  }
  return { targets, embeds };
}

function noteProperties(item: KnowledgeItem): BaseProperties {
  const existing = noteCache.get(item);
  if (existing) return existing;
  let properties: BaseProperties;
  try {
    properties = readBaseProperties(item.content ?? '');
  } catch {
    properties = new Map();
  }
  noteCache.set(item, properties);
  return properties;
}

/** 文件体积、反向链接和行内标签只在表达式或列实际引用时计算。 */
class FileProperties extends Map<string, unknown> {
  constructor(values: Iterable<readonly [string, unknown]>, private readonly compute: ReadonlyMap<string, () => unknown>) {
    super(values);
  }

  override get(key: string): unknown {
    if (!this.has(key) && this.compute.has(key)) this.set(key, this.compute.get(key)?.());
    return super.get(key);
  }
}

export function baseWorkspaceRows(entries: Iterable<CanvasFileEntry>, tags: readonly Tag[], links: LinkIndex): BaseWorkspaceRow[] {
  const tagNames = new Map(tags.map((tag) => [tag.id, tag.name]));
  const files = [...entries];
  const knownPaths = new Map(files.map((entry) => [entry.item.id, entry.path]));
  let backlinkedByPath: Map<string, string[]> | undefined;
  const rows = files.map(({ item, path }) => {
    const cutoff = path.lastIndexOf('/');
    const name = path.slice(cutoff + 1);
    const dot = name.lastIndexOf('.');
    const editable = item.type === 'note' && isBaseMarkdown(name);
    const note: BaseProperties = editable ? noteProperties(item) : new Map();
    const folder = cutoff >= 0 ? path.slice(0, cutoff) : '';
    let parsed: ReturnType<typeof markdownLinks> | undefined;
    const parsedLinks = () => parsed ??= markdownLinks(editable ? item.content ?? '' : '', folder);
    const resolved = (target: string) => {
      const destination = links.resolve(target, item.id);
      return (destination && knownPaths.get(destination.id)) ?? target;
    };
    const file = new FileProperties(
      [
        ['name', name], ['basename', dot > 0 ? name.slice(0, dot) : name],
        ['path', path], ['folder', folder],
        ['ext', dot > 0 ? name.slice(dot + 1).toLowerCase() : (editable ? 'md' : '')],
        ['ctime', item.createdAt], ['mtime', item.updatedAt], ['properties', note],
      ],
      new Map<string, () => unknown>([
        ['tags', () => {
          const raw = note.get('tags') ?? note.get('tag');
          const inYaml = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/[\s,]+/) : [];
          return [...new Set([...item.tagIds.map((id) => tagNames.get(id)),
            ...inYaml, ...(editable && item.content?.includes('#') ? inlineTags(item.content) : [])]
            .filter((tag): tag is string => typeof tag === 'string' && Boolean(tag))
            .map((tag) => `#${tag.trim().replace(/^#/, '')}`))];
        }],
        ['size', () => item.fileSize ?? encoder.encode(item.content ?? '').length],
        ['links', () => [...new Set([
          ...links.outgoingLinks(item.id).map((link) => {
            const destination = links.resolveReference(link, item.id);
            return (destination && knownPaths.get(destination.id)) ?? link.target;
          }),
          ...yamlLinks(note).filter(Boolean).map(resolved),
          ...parsedLinks().targets,
        ])]],
        ['embeds', () => [...new Set(parsedLinks().embeds.map(resolved))]],
        ['backlinks', () => {
          if (!backlinkedByPath) {
            backlinkedByPath = new Map();
            for (const row of rows) {
              for (const target of row.file.get('links') as string[]) {
                const sources = backlinkedByPath.get(target) ?? [];
                sources.push(knownPaths.get(row.id)!);
                backlinkedByPath.set(target, sources);
              }
            }
          }
          return backlinkedByPath.get(path) ?? [];
        }],
      ]),
    );
    return { id: item.id, item, note, file, editable };
  });
  return rows;
}
