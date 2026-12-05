import type { BlockExtension, InlineExtension } from './types';

export interface WikiLinkParts {
  target: string;
  heading: string | null;
  alias: string | null;
}

/** 第一个 | 后是别名，第一个 # 后是标题。末尾的 # 属于文件名。 */
export function parseWikiLinkInner(inner: string): WikiLinkParts | null {
  if (/[[\]\n]/.test(inner)) return null;
  const bar = inner.indexOf('|');
  const ref = bar === -1 ? inner : inner.slice(0, bar);
  const alias = bar === -1 ? null : inner.slice(bar + 1).trim() || null;
  const hash = ref.indexOf('#');
  const heading = hash === -1 ? '' : ref.slice(hash + 1).trim();
  const target = (heading ? ref.slice(0, hash) : ref).trim();
  return target || heading ? { target, heading: heading || null, alias } : null;
}

/** offset 用于写回引用时定位原文。 */
export const wikiLinkExtension: InlineExtension = {
  name: 'wiki_link',
  trigger: '[',
  match(source, position) {
    if (source[position + 1] !== '[') return null;
    const close = source.indexOf(']]', position + 2);
    if (close === -1) return null;
    const content = source.slice(position + 2, close);
    const parts = parseWikiLinkInner(content);
    return parts ? { length: close + 2 - position, content, data: { ...parts, offset: position } } : null;
  },
};

const EMBED_LINE = /^!\[\[([^[\]\n]+)\]\]\s*$/;

export const wikiEmbedExtension: BlockExtension = {
  name: 'wiki_embed',
  trigger: '![[',
  open(line, { firstInListItem }) {
    if (firstInListItem) return null;
    const content = EMBED_LINE.exec(line)?.[1];
    if (!content) return null;
    const parts = parseWikiLinkInner(content);
    return parts ? { content, closed: true, data: { ...parts } } : null;
  },
};
