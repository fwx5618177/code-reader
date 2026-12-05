import { locateFrontmatter } from '@code-reader/vault-views/markdown-frontmatter';
import type { Node } from 'prosemirror-model';
import { parseMarkdown, serializeMarkdown } from './shared-rendering/markdown-editor.js';

const supportedNodes = new Set([
  'doc', 'paragraph', 'heading', 'blockquote', 'code_block', 'bullet_list', 'ordered_list', 'list_item',
  'horizontal_rule', 'text', 'hard_break',
]);
const supportedMarks = new Set(['em', 'strong', 'code', 'link', 'strike', 'highlight', 'insert', 'subscript', 'superscript']);
const checkedNodes = new WeakSet<Node>();

export function supportsRichDocument(document: Node): boolean {
  if (checkedNodes.has(document)) return true;
  if (!supportedNodes.has(document.type.name) || document.marks.some((mark) => !supportedMarks.has(mark.type.name))) return false;
  for (let index = 0; index < document.childCount; index++) {
    if (!supportsRichDocument(document.child(index))) return false;
  }
  checkedNodes.add(document);
  return true;
}

interface RichMarkdownSource {
  document: Node;
  encode(document: Node): string;
}

/**
 * 格式编辑只接收能够无损往返的 Markdown 正文。YAML 头部、BOM 和边界空行留在原文中。
 * 解析器可能等价地重写源码定界符，因此用源码相等而非语法树相等判断能否进入。
 */
export function prepareRichMarkdown(source: string): RichMarkdownSource | undefined {
  const bounds = locateFrontmatter(source);
  const bom = source.startsWith('\uFEFF') ? '\uFEFF' : '';
  const prefix = source.slice(0, bounds?.bodyStart ?? bom.length);
  const originalBody = source.slice(prefix.length);
  const leading = /^(?:[ \t]*(?:\r\n|\n|\r))+/.exec(originalBody)?.[0] ?? '';
  const body = originalBody.slice(leading.length);
  const trailing = /(?:(?:\r\n|\n|\r)[ \t]*)+$/.exec(body)?.[0] ?? '';
  const normalized = body.slice(0, body.length - trailing.length).replace(/\r\n?|\n/g, '\n');
  const eol = (/\r\n|\n|\r/.exec(originalBody) ?? /\r\n|\n|\r/.exec(prefix))?.[0] ?? '\n';
  if (normalized.replace(/\n/g, eol) + trailing !== body) return undefined;
  const document = parseMarkdown(normalized);
  if (!supportsRichDocument(document) || serializeMarkdown(document).replace(/\n$/, '') !== normalized) return undefined;

  return {
    document,
    encode(next) {
      if (next.eq(document)) return source;
      const main = serializeMarkdown(next).replace(/\n$/, '').replace(/\n/g, eol);
      // 只有 YAML 时，新增正文需要与结束分隔符在不同行。
      const boundary = bounds && main && !/[\r\n]$/.test(prefix) ? eol : '';
      return prefix + boundary + leading + main + trailing;
    },
  };
}
