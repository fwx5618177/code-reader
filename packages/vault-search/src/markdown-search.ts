import { createCommonMarkParser, wikiEmbedExtension, wikiLinkExtension, type BlockNode, type InlineNode, type TableNode } from '@code-reader/markdown-parser';
import { readLocatedProperties } from '@code-reader/vault-views/base-properties';
import { foldSearchText, sourceLocator, type SearchLocation, type SourceRange } from './search-text.js';

export type PropertyValue = string | number | bigint | boolean | null;
export const MARKDOWN_SEARCH_VERSION = 1;

interface PropertyField {
  key: string;
  location: SearchLocation;
  values: Array<{ value: PropertyValue; location: SearchLocation }>;
}

export interface MarkdownFields {
  version: typeof MARKDOWN_SEARCH_VERSION;
  tags: Array<{ path: string; location: SearchLocation }>;
  properties: PropertyField[];
}

export interface MarkdownSearchData {
  fields: MarkdownFields;
  blocks: SourceRange[];
  sections: SourceRange[];
  tasks: TaskSearchScope[];
}

interface TaskSearchScope {
  anchor: SourceRange;
  parts: SourceRange[];
  checked: boolean;
}

const parser = createCommonMarkParser({
  frontMatter: true, taskLists: true, gfm: true, html: true, linkify: true,
  inlineExtensions: [wikiLinkExtension], blockExtensions: [wikiEmbedExtension],
});
const scalar = (value: unknown): value is PropertyValue =>
  value === null || ['string', 'number', 'bigint', 'boolean'].includes(typeof value);

export function tagKey(text: string): string {
  return foldSearchText(text.normalize('NFKC').trim().replace(/^#/, ''));
}

function validTag(path: string): boolean {
  return path.split('/').every(Boolean) && /[^\p{N}]/u.test(path) && /^[-_\p{L}\p{M}\p{N}\p{Extended_Pictographic}\p{Emoji_Presentation}\u200d\/]+$/u.test(path);
}

export function analyzeMarkdown(source: string): MarkdownSearchData {
  const locate = sourceLocator(source);
  const fields = markdownProperties(source, locate);
  const tags = new Map(fields.tags.map((item) => [item.path, item]));
  const blocks: SourceRange[] = [];
  const sections: SourceRange[] = [];
  const tasks: MarkdownSearchData['tasks'] = [];
  const bom = source.startsWith('\uFEFF') ? 1 : 0;
  const document = parser.parse(source.slice(bom)).document;
  const span = (node: InlineNode | BlockNode): SourceRange => ({
    from: node.position.start + bom, to: node.position.end + bom,
  });

  const scanInline = (nodes: readonly InlineNode[]): void => {
    const literal: string[] = [];
    const scan = (node: InlineNode): void => {
      if (node.type === 'html_tag') {
        const matched = /^<(\/?)(code|pre|kbd|samp|script|style|textarea)\b[^>]*>/iu.exec(node.content);
        if (matched) {
          const name = matched[2]!.toLowerCase();
          if (matched[1]) {
            const open = literal.lastIndexOf(name);
            if (open >= 0) literal.length = open;
          } else if (!matched[0].endsWith('/>')) literal.push(name);
        }
        return;
      }
      if (node.type === 'text' && literal.length === 0) {
        const { from, to } = span(node);
        for (const match of source.slice(from, to).matchAll(/#([-_\p{L}\p{M}\p{N}\p{Extended_Pictographic}\p{Emoji_Presentation}\u200d\/]+)/gu)) {
          const start = from + match.index;
          const previous = source[start - 1] ?? '';
          const path = tagKey(match[1]!);
          if (/[\p{L}\p{M}\p{N}_#/\\-]/u.test(previous) || !validTag(path) || tags.has(path)) continue;
          tags.set(path, { path, location: locate({ from: start, to: start + match[0].length }) });
        }
      }
      if (node.type !== 'code' && node.type !== 'autolink' && node.type !== 'image' && node.marker !== 'linkify') node.children?.forEach(scan);
    };
    nodes.forEach(scan);
  };

  function visit(node: BlockNode, task?: TaskSearchScope): void {
    if (node.type === 'front_matter' || node.type === 'blank_line') return;
    const range = span(node);
    if (node.type === 'task_list_item') {
      const anchor = { from: range.from, to: Math.min(range.from + 1, range.to) };
      task = { anchor, parts: [], checked: node.checked === true };
      tasks.push(task);
    }
    if (node.type === 'table') {
      const table = node as TableNode;
      blocks.push(range);
      task?.parts.push(range);
      for (const row of [table.header, ...table.rows]) {
        for (const cell of row.cells) if (cell.inline) scanInline(cell.inline);
      }
      return;
    }
    if (node.inline) scanInline(node.inline);
    if (node.children?.length) {
      for (const child of node.children) visit(child, task);
    } else if (range.to > range.from && node.type !== 'thematic_break') {
      blocks.push(range);
      task?.parts.push(range);
    }
  }

  let sectionStart = bom;
  for (const node of document.children ?? []) {
    const { from, to } = span(node);
    if (node.type === 'front_matter') sectionStart = to;
    if (node.type === 'heading') {
      if (source.slice(sectionStart, from).trim()) sections.push({ from: sectionStart, to: from });
      sectionStart = from;
    }
    visit(node);
  }
  if (source.slice(sectionStart).trim()) sections.push({ from: sectionStart, to: source.length });
  return { fields: { ...fields, tags: [...tags.values()] }, blocks, sections, tasks };
}

function markdownProperties(source: string, locate: ReturnType<typeof sourceLocator>): MarkdownFields {
  const fields: MarkdownFields = { version: MARKDOWN_SEARCH_VERSION, properties: [], tags: [] };
  try {
    for (const field of readLocatedProperties(source)) {
      const key = foldSearchText(field.name.normalize('NFC'));
      const values = Array.isArray(field.value) ? field.value : [field.value];
      const location = locate(field.key);
      const property: PropertyField = { key, location, values: [] };
      values.forEach((value: unknown, index) => {
        if (!scalar(value)) return;
        const at = field.items?.[index] ?? field.source ?? field.key;
        const hit = locate(at.to > at.from ? at : field.key);
        property.values.push({ value, location: hit });
        if ((key === 'tag' || key === 'tags') && typeof value === 'string') {
          const start = source.slice(at.from, at.to).indexOf(value);
          for (const tag of value.matchAll(/[^,\s]+/gu)) {
            const path = tagKey(tag[0]);
            if (!validTag(path)) continue;
            const from = at.from + start + tag.index;
            const location = start < 0 ? hit : locate({ from, to: from + tag[0].length });
            fields.tags.push({ path, location });
          }
        }
      });
      fields.properties.push(property);
    }
  } catch {
    // 原文头部暂时不完整时，正文中的标签和块仍可以搜索。
  }
  return fields;
}
