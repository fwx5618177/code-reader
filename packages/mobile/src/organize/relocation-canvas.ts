import { parseCanvas } from '@code-reader/vault-views/canvas-document';
import type { LinkEdit } from './relocation-links';

/** Canvas 已由共享解析器验证，这里只定位原 JSON 的字符串，避免重新序列化无关内容。 */
function nodeFields(source: string): Array<Map<string, RegExpExecArray>> {
  const lexer = /"[^"\\]*(?:\\[\s\S][^"\\]*)*"|[{}\[\]:,]|[^\s{}\[\]:,"]+/g;
  function next(): RegExpExecArray {
    const token = lexer.exec(source);
    if (!token) throw new Error('画布字段缺少源码位置');
    return token;
  }
  function skip(value: RegExpExecArray): void {
    let depth = /^(?:\{|\[)$/.test(value[0]) ? 1 : 0;
    while (depth) {
      const { 0: token } = next();
      if (token === '{' || token === '[') depth++;
      else if (token === '}' || token === ']') depth--;
    }
  }
  function object(wanted: ReadonlySet<string>): Map<string, RegExpExecArray> {
    const fields = new Map<string, RegExpExecArray>();
    let name = next();
    while (name[0] !== '}') {
      const key = JSON.parse(name[0]) as string;
      next(); // 冒号
      const value = next();
      if (wanted.has(key)) fields.set(key, value);
      skip(value);
      if (next()[0] === '}') break;
      name = next();
    }
    return fields;
  }

  next(); // 根对象
  const nodes = object(new Set(['nodes'])).get('nodes');
  if (!nodes) return [];
  lexer.lastIndex = nodes.index + 1;
  const fields = new Set(['file', 'background', 'text']);
  const result: Array<Map<string, RegExpExecArray>> = [];
  while (next()[0] !== ']') {
    result.push(object(fields));
    if (next()[0] === ']') break;
  }
  return result;
}

const jsonPayload = (value: string) => JSON.stringify(value).slice(1, -1);

function jsonTextEdits(token: RegExpExecArray, edits: readonly LinkEdit[]): LinkEdit[] {
  if (!edits.length) return [];
  const offsets = [token.index + 1];
  for (let offset = 1; offset < token[0].length - 1; ) {
    offset += token[0][offset] !== '\\' ? 1 : token[0][offset + 1] === 'u' ? 6 : 2;
    offsets.push(token.index + offset);
  }
  return edits.map(({ from, to, text }) => ({ from: offsets[from]!, to: offsets[to]!, text: jsonPayload(text) }));
}

export function canvasLinkEdits(
  source: string, move: (path: string) => string | undefined, textEdits: (text: string) => LinkEdit[],
): LinkEdit[] {
  let board;
  try { board = parseCanvas(source); } catch { return []; }
  if (!board.nodes.length) return [];
  const fields = nodeFields(source);
  const edits: LinkEdit[] = [];
  board.nodes.forEach((node, index) => {
    const tokens = fields[index];
    if (!tokens) return;
    if (node.type === 'text' && node.text?.includes('[')) {
      const text = tokens.get('text');
      if (text) edits.push(...jsonTextEdits(text, textEdits(node.text)));
      return;
    }
    const field = node.type === 'file' ? 'file' : node.type === 'group' ? 'background' : undefined;
    const path = field ? node[field] : undefined;
    const token = field ? tokens.get(field) : undefined;
    const replacement = path ? move(path) : undefined;
    if (token && replacement !== undefined && replacement !== path) {
      edits.push({ from: token.index + 1, to: token.index + token[0].length - 1, text: jsonPayload(replacement) });
    }
  });
  return edits;
}
