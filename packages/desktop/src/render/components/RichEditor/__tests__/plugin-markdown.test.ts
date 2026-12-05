import { AllSelection, EditorState, NodeSelection, TextSelection } from 'prosemirror-state';
import { history, undo } from 'prosemirror-history';
import { describe, expect, it } from 'vitest';
import { parseMarkdown } from '../../../lib/markdown/parser';
import { serializeMarkdown } from '../../../lib/markdown/serializer';
import { insertMarkdown, markdownSelection } from '../plugin-markdown';

function stateFrom(markdown: string): EditorState {
  return EditorState.create({ doc: parseMarkdown(markdown), plugins: [history()] });
}

function positionOf(state: EditorState, text: string): number {
  let position = -1;
  state.doc.descendants((node, pos) => {
    const offset = node.text?.indexOf(text) ?? -1;
    if (offset !== -1) position = pos + offset;
  });
  if (position === -1) throw new Error(`测试文档中未找到 ${text}`);
  return position;
}

describe('插件 Markdown 编辑操作', () => {
  it('从普通选区保留粗体、链接和任务清单，裁掉选区之外的文本', () => {
    const state = stateFrom('前缀 **第一项**\n\n- [ ] [第二项](https://example.test)\n\n后缀');
    const from = positionOf(state, '第一项');
    const to = positionOf(state, '第二项') + '第二项'.length;
    const selecting = state.apply(state.tr.setSelection(TextSelection.create(state.doc, from, to)));
    expect(markdownSelection(selecting)).toBe('**第一项**\n\n- [ ] [第二项](https://example.test)\n');
    expect(markdownSelection(state)).toBe('');
  });

  it('选择行内节点时保留其结构，选择全文时不复制文档属性', () => {
    const state = stateFrom('---\ntags: [保留]\n---\n\n# 标题\n\n正文 [[他处|别名]]');
    let linkPosition = -1;
    state.doc.descendants((node, pos) => {
      if (node.type.name === 'wiki_link') linkPosition = pos;
    });
    const link = state.apply(state.tr.setSelection(NodeSelection.create(state.doc, linkPosition)));
    expect(markdownSelection(link)).toBe('[[他处|别名]]\n');
    const all = state.apply(state.tr.setSelection(new AllSelection(state.doc)));
    expect(markdownSelection(all)).toBe('# 标题\n\n正文 [[他处|别名]]\n');
    expect(() => insertMarkdown(all, '## 模板')).toThrow('不能插入或替换文档属性');
  });

  it('行内插入只替换选区并保留两侧内容，整次插入可撤销', () => {
    let state = stateFrom('之前替换之后');
    const start = positionOf(state, '替换');
    state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, start, start + '替换'.length)));
    state = state.apply(insertMarkdown(state, '**模板**')!);

    expect(serializeMarkdown(state.doc)).toBe('之前**模板**之后\n');
    expect(undo(state, (tr) => { state = state.apply(tr); })).toBe(true);
    expect(serializeMarkdown(state.doc)).toBe('之前替换之后\n');
  });

  it('Markdown 块插在段落中时保留前后文本和结构', () => {
    let state = stateFrom('之前之后');
    const at = positionOf(state, '之后');
    state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, at)));
    state = state.apply(insertMarkdown(state, '## 模板\n\n- [ ] 待办')!);
    expect(serializeMarkdown(state.doc)).toBe('之前\n\n## 模板\n\n- [ ] 待办\n\n之后\n');
  });

  it('空输入或仅含链接定义的片段不删除原选区', () => {
    const state = stateFrom('保留内容');
    const selected = state.apply(state.tr.setSelection(new AllSelection(state.doc)));
    expect(insertMarkdown(selected, ' \n')).toBeNull();
    expect(insertMarkdown(selected, '[链接]: https://example.test')).toBeNull();
  });
});
