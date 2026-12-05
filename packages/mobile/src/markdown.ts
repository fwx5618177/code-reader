import {
  createCommonMarkParser, escapeHtml, isSafeUrl, parseWikiLinkInner, renderHtml,
  wikiLinkExtension, type BlockNode, type InlineExtension, type InlineNode, type TableNode,
} from '@code-reader/markdown-parser';
import { markdownBlockExtensions, markdownInlineExtensions, renderMath } from './shared-rendering/preview.js';

const inlineEmbed: InlineExtension = {
  name: 'wiki_embed',
  trigger: '!',
  match(text, position) {
    if (text[position + 1] !== '[') return null;
    const result = wikiLinkExtension.match(text, position + 1);
    return result ? { ...result, length: result.length + 1 } : null;
  },
};

const parser = createCommonMarkParser({
  html: false, attributes: false, frontMatter: true, footnotes: true, taskLists: true, gfm: true,
  inlineExtensions: [inlineEmbed, ...markdownInlineExtensions], blockExtensions: markdownBlockExtensions,
});

export function parseVaultMarkdown(content: string, linkDestinations = false) {
  return parser.parse(content.replace(/^\uFEFF/, ''), { linkDestinations });
}

function wikiAnchor(node: BlockNode | InlineNode): string {
  const parts = parseWikiLinkInner(node.content ?? '');
  if (!parts) return escapeHtml(node.content ?? '');
  const name = parts.alias ?? (parts.target || parts.heading || '');
  return `<a href="#" data-wiki-target="${escapeHtml(parts.target)}" data-wiki-heading="${escapeHtml(parts.heading ?? '')}">${escapeHtml(name)}</a>`;
}

function wikiEmbed(node: BlockNode | InlineNode): string {
  const parts = parseWikiLinkInner(node.content ?? '');
  if (!parts) return escapeHtml(node.content ?? '');
  return `<span data-vault-embed="${escapeHtml(parts.target)}" data-vault-location="${escapeHtml(parts.heading ?? '')}" data-vault-label="${escapeHtml(parts.alias ?? '')}"><span data-vault-fallback>${wikiAnchor(node)}</span></span>`;
}

function imageEmbed(node: BlockNode | InlineNode): string {
  if (!('url' in node) || !node.url) return '';
  const label = node.alt || node.children?.map(({ content }) => content).join('') || '';
  return `<span data-vault-media="${escapeHtml(node.url)}" data-vault-label="${escapeHtml(label)}"><span data-vault-fallback>${escapeHtml(label)}</span></span>`;
}

function markBlockTargets(parent: BlockNode): void {
  let previous: BlockNode | undefined;
  for (const block of parent.children ?? []) {
    const tail = block.inline?.at(-1);
    if ((block.type === 'paragraph' || block.type === 'heading') && tail?.type === 'text') {
      const marker = /(?:^|\s)\^([a-z\d-]+)\s*$/i.exec(tail.content);
      if (marker) {
        // 独占一段的标记指向前一个块，列表项首段的标记指向整个列表项。
        const standalone = block.type === 'paragraph' && block.inline?.length === 1 && tail.content.trim() === `^${marker[1]}`;
        const listItem = !previous && (parent.type === 'list_item' || parent.type === 'task_list_item');
        const target = standalone && previous ? previous : listItem ? parent : block;
        target.attributes = { ...target.attributes, 'data-vault-block': marker[1]! };
      }
    }
    markBlockTargets(block);
    previous = block;
  }
}

export function previewMarkdown(content: string, queryEmbeds = false, baseEmbeds = false): string {
  const parsed = parseVaultMarkdown(content);
  markBlockTargets(parsed.document);
  visitMarkdown(parsed.document, (node) => {
    if (node.type !== 'fenced_code') return;
    const language = node.language?.toLowerCase();
    if (!(queryEmbeds && language === 'query') && !(baseEmbeds && language === 'base')) return;
    node.type = 'extension' as BlockNode['type'];
    node.name = language === 'base' ? 'vault_base' : 'vault_query';
  }, (node) => {
    if (node.type === 'image') {
      node.type = 'extension' as InlineNode['type'];
      node.name = 'local_image';
    }
  });
  return renderHtml(parsed.document, {
    validateLink: isSafeUrl,
    extensions: {
      wiki_link: wikiAnchor, wiki_embed: wikiEmbed, local_image: imageEmbed,
      math_inline: (node) => renderMath(node.content ?? '').html,
      math_block: (node) => `<div class="mobile-math-block">${renderMath((node.content ?? '').trim(), { displayMode: true }).html}</div>`,
      vault_query: (node) => `<div data-vault-query="${escapeHtml((node.content ?? '').trim())}"></div>`,
      vault_base: (node) => {
        const id = node.attributes?.['data-vault-block'];
        const marker = id ? ` data-vault-block="${escapeHtml(id)}"` : '';
        return `<div data-vault-base="${escapeHtml(node.content ?? '')}"${marker}></div>`;
      },
    },
  });
}

export function visitMarkdown(root: BlockNode, visitBlock: (node: BlockNode) => void, visitInline: (node: InlineNode) => void): void {
  const inline = (node: InlineNode) => {
    visitInline(node);
    node.children?.forEach(inline);
  };
  const block = (node: BlockNode) => {
    visitBlock(node);
    node.inline?.forEach(inline);
    node.children?.forEach(block);
    if (node.type === 'table') {
      const table = node as TableNode;
      for (const row of [table.header, ...table.rows]) row.cells.forEach(block);
    }
  };
  block(root);
}

/** Markdown 地址相对于原笔记，同一个地址也用于预览中的点击。 */
export function markdownAddress(url: string): string | undefined {
  if (/^[a-z][a-z\d+.-]*:|^\/\//i.test(url)) return undefined;
  const target = url.split('#', 1)[0];
  if (!target) return undefined;
  return target.startsWith('/') || /^\.{1,2}\//.test(target) ? target : `./${target}`;
}

/** 用语法树筛掉围栏代码、行内代码和转义的链接。 */
export function markdownReferences(content: string, definitions?: Set<string>): Set<string> {
  const output = new Set<string>();
  const add = (node: BlockNode | InlineNode) => {
    const target = node.name === 'wiki_link' || node.name === 'wiki_embed'
      ? parseWikiLinkInner(node.content ?? '')?.target
      : (node.type === 'link' || node.type === 'image') && 'url' in node && node.url ? markdownAddress(node.url) : undefined;
    if (target) output.add(target);
  };
  const parsed = parseVaultMarkdown(content);
  visitMarkdown(parsed.document, add, add);
  if (definitions) {
    for (const { url } of parsed.references.values()) {
      const target = markdownAddress(url);
      if (target) definitions.add(target);
    }
  }
  return output;
}
