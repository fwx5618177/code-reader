import { isMap, isScalar, isSeq, parseDocument, visit, type Scalar } from 'yaml';
import { rewriteBasePathExpression, type BasePathRewriter } from './base-expression.js';

/** 在 YAML 里只替换表达式对应的标量，保留其他配置、注释和未知属性。 */
export function rewriteBasePaths(source: string, paths: BasePathRewriter): string {
  const document = parseDocument(source);
  if (document.errors.length || !isMap(document.contents)) return source;
  const edits: Array<{ start: number; end: number; value: string }> = [];
  const rewrite = (node: Scalar) => {
    if (typeof node.value !== 'string' || !node.range) return;
    const next = rewriteBasePathExpression(node.value, paths);
    if (next === node.value) return;
    const [start, end] = node.range;
    const lineEnd = /\r?\n$/.exec(source.slice(start, end))?.[0] ?? '';
    const blockComment = node.type === 'BLOCK_LITERAL' || node.type === 'BLOCK_FOLDED'
      ? source.slice(start, end).split(/\r?\n/, 1)[0]?.match(/[ \t]+#[^\r\n]*/)?.[0] ?? '' : '';
    edits.push({ start, end, value: JSON.stringify(next) + blockComment + lineEnd });
  };
  const filter = (entry: unknown) => {
    if (isScalar(entry)) rewrite(entry);
    else if (isMap(entry) || isSeq(entry)) visit(entry, { Scalar(key, node) { if (key !== 'key') rewrite(node); } });
  };
  filter(document.get('filters', true));
  for (const name of ['formulas', 'summaries']) {
    const expressions = document.get(name, true);
    if (isMap(expressions)) for (const { value } of expressions.items) if (isScalar(value)) rewrite(value);
  }
  const views = document.get('views', true);
  if (isSeq(views)) for (const view of views.items) if (isMap(view)) filter(view.get('filters', true));
  let next = source;
  for (const edit of edits.sort((a, b) => b.start - a.start)) {
    next = next.slice(0, edit.start) + edit.value + next.slice(edit.end);
  }
  return next;
}
