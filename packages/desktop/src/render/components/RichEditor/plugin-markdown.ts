import { Slice } from 'prosemirror-model';
import { NodeSelection, type EditorState, type Transaction } from 'prosemirror-state';
import { parseContent } from '../../lib/markdown/parser';
import { serializeMarkdown } from '../../lib/markdown/serializer';

/** 序列化选区，保留段落、标记与选中节点所属的块结构，不复制文档属性。 */
export function markdownSelection(state: EditorState): string {
  const { doc, selection, schema } = state;
  if (selection.empty) return '';
  const { content } = selection instanceof NodeSelection
    ? doc.slice(selection.from, selection.to, true)
    : selection.content();
  const first = content.firstChild;
  const body = first?.type === schema.nodes.front_matter ? content.cut(first.nodeSize) : content;
  return body.size ? serializeMarkdown(doc.type.create(null, body)) : '';
}

/** 解析 Markdown 片段，通过正常的可撤销事务插入。 */
export function insertMarkdown(state: EditorState, markdown: string): Transaction | null {
  if (!markdown.trim()) return null;

  const { doc, schema, selection } = state;
  const fragment = parseContent(markdown, 'markdown', { legacyHtml: false });
  const first = fragment.firstChild;
  if (!first) return null;
  const frontMatter = schema.nodes.front_matter;
  if (first.type === frontMatter ||
    (doc.firstChild?.type === frontMatter && selection.from < doc.firstChild.nodeSize)) {
    throw new Error('Markdown 片段不能插入或替换文档属性');
  }
  if (selection.$from.parent.type.spec.code || selection.$to.parent.type.spec.code) {
    throw new Error('请在代码块之外插入 Markdown');
  }

  // 单一段落可嵌入当前段落，标题、清单等结构作为完整块插入。
  const inline = fragment.childCount === 1 && first.type === schema.nodes.paragraph;
  if (inline && first.content.size === 0) return null;
  const content = inline && selection.$from.parent.inlineContent ? first.content : fragment.content;
  return state.tr.replaceSelection(new Slice(content, 0, 0));
}
