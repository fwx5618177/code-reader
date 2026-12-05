import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { Bold, Code, Italic, List, ListOrdered, Quote, Redo2, Undo2 } from 'lucide-react';
import { baseKeymap, lift, setBlockType, toggleMark, wrapIn } from 'prosemirror-commands';
import { history, redo, undo } from 'prosemirror-history';
import { keymap } from 'prosemirror-keymap';
import { Fragment, Slice, type MarkType, type NodeType } from 'prosemirror-model';
import { liftListItem, splitListItem, wrapInList } from 'prosemirror-schema-list';
import { EditorState, type Command } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import { prepareRichMarkdown, supportsRichDocument } from './rich-markdown-source';
import { markdownSchema } from './shared-rendering/markdown-editor.js';
import styles from './RichMarkdownEditor.module.scss';
import workspace from './Workspace.module.scss';

export interface RichMarkdownControls { flush(): boolean }

interface Props {
  source: string;
  onEdit(source: string): void;
  onSave(): void;
  onSource(): void;
}

const { nodes, marks } = markdownSchema;
const paragraph = nodes.paragraph!;
const heading = nodes.heading!;
const listItem = nodes.list_item!;
const bulletList = nodes.bullet_list!;
const orderedList = nodes.ordered_list!;
const quote = nodes.blockquote!;
const strong = marks.strong!;
const em = marks.em!;
const code = marks.code!;

function hasAncestor(state: EditorState | undefined, type: NodeType): boolean {
  if (!state) return false;
  const { $from } = state.selection;
  for (let depth = $from.depth; depth > 0; depth--) {
    if ($from.node(depth).type === type) return true;
  }
  return false;
}

function marked(state: EditorState | undefined, mark: MarkType): boolean {
  if (!state) return false;
  const { from, to, $from, empty } = state.selection;
  return empty ? Boolean(mark.isInSet(state.storedMarks ?? $from.marks())) : state.doc.rangeHasMark(from, to, mark);
}

function pasteText(view: EditorView, event: ClipboardEvent): boolean {
  const text = event.clipboardData?.getData('text/plain').replace(/\r\n?/g, '\n');
  if (!text) return true;
  const { state } = view;
  const transaction = state.tr;
  if (state.selection.$from.parent.type.spec.code) transaction.insertText(text);
  else {
    const content = Fragment.fromArray(text.split('\n').map((line) => paragraph.create(null, line ? markdownSchema.text(line) : undefined)));
    transaction.replaceSelection(Slice.maxOpen(content));
  }
  view.dispatch(transaction.scrollIntoView());
  return true;
}

export default forwardRef<RichMarkdownControls, Props>(function RichMarkdownEditor(props, ref) {
  const latest = useRef(props);
  latest.current = props;
  const [source] = useState(() => {
    try { return prepareRichMarkdown(props.source); } catch { return undefined; }
  });
  const host = useRef<HTMLDivElement>(null);
  const editor = useRef<EditorView | null>(null);
  const flush = useRef<() => boolean>(() => true);
  const [controls, setControls] = useState<EditorState>();
  const [error, setError] = useState('');

  useImperativeHandle(ref, () => ({ flush: () => flush.current() }), []);

  useEffect(() => {
    if (!host.current || !source) return;
    let emitted = latest.current.source;
    let pending = false;
    let composing = false;
    let compositionFrame = 0;
    const publish = () => {
      if (composing || instance.composing) return false;
      if (!pending) return true;
      try {
        const next = source.encode(instance.state.doc);
        if (emitted !== next) {
          latest.current.onEdit(next);
          emitted = next;
        }
        pending = false;
        setError('');
        return true;
      } catch (failure) {
        setError(failure instanceof Error ? failure.message : String(failure));
        return false;
      }
    };
    const instance: EditorView = new EditorView(host.current, {
      state: EditorState.create({
        schema: markdownSchema,
        doc: source.document,
        plugins: [
          history(),
          keymap({
            'Mod-b': toggleMark(strong),
            'Mod-i': toggleMark(em),
            'Mod-z': undo,
            'Shift-Mod-z': redo,
            'Mod-y': redo,
            'Mod-s': () => { if (publish()) latest.current.onSave(); return true; },
            Enter: splitListItem(listItem),
          }),
          keymap(baseKeymap),
        ],
      }),
      attributes: { class: styles.document!, role: 'textbox', 'aria-multiline': 'true', 'aria-label': 'Markdown 格式编辑', spellcheck: 'true' },
      dispatchTransaction(transaction) {
        if (transaction.docChanged && !supportsRichDocument(transaction.doc)) {
          setError('这项编辑包含需要在源码中处理的 Markdown 结构。');
          return;
        }
        const next = instance.state.apply(transaction);
        instance.updateState(next);
        setControls(next);
        if (transaction.docChanged) {
          pending = true;
          publish();
        }
      },
      handleClick: (_view, _position, event) => {
        if (!(event.target instanceof Element) || !event.target.closest('a')) return false;
        event.preventDefault();
        return true;
      },
      handleDOMEvents: {
        paste: (view, event) => {
          event.preventDefault();
          return pasteText(view, event);
        },
        drop: (view, event) => {
          if (view.dragging) return false;
          event.preventDefault();
          return true;
        },
        compositionstart: () => { composing = true; return false; },
        compositionend: () => {
          composing = false;
          cancelAnimationFrame(compositionFrame);
          compositionFrame = requestAnimationFrame(() => { publish(); });
          return false;
        },
      },
    });
    editor.current = instance;
    flush.current = publish;
    setControls(instance.state);
    return () => {
      cancelAnimationFrame(compositionFrame);
      flush.current = () => true;
      editor.current = null;
      instance.destroy();
    };
  }, [source]);

  function apply(command: Command) {
    const view = editor.current;
    if (!view || view.composing) return;
    command(view.state, view.dispatch, view);
    view.focus();
  }

  if (!source) return <section className={styles.unsupported}>
    <p role="status">这篇笔记包含需要保留原样的 Markdown 写法，请在源码中编辑。</p>
    <button className={workspace.secondary} type="button" onClick={props.onSource}>打开源码</button>
  </section>;

  const parent = controls?.selection.$from.parent;
  return <section className={styles.editor}>
    <div className={styles.tools} role="group" aria-label="Markdown 格式工具">
      <button type="button" aria-label="加粗" aria-pressed={marked(controls, strong)} onMouseDown={(event) => event.preventDefault()}
        onClick={() => apply(toggleMark(strong))}><Bold size={19} aria-hidden="true" /></button>
      <button type="button" aria-label="斜体" aria-pressed={marked(controls, em)} onMouseDown={(event) => event.preventDefault()}
        onClick={() => apply(toggleMark(em))}><Italic size={19} aria-hidden="true" /></button>
      <button type="button" aria-label="行内代码" aria-pressed={marked(controls, code)} onMouseDown={(event) => event.preventDefault()}
        onClick={() => apply(toggleMark(code))}><Code size={19} aria-hidden="true" /></button>
      <select aria-label="段落格式" value={parent?.type === heading ? String(parent.attrs.level) : 'paragraph'}
        onChange={(event) => {
          const value = event.currentTarget.value;
          apply(value === 'paragraph' ? setBlockType(paragraph) : setBlockType(heading, { level: Number(value) }));
        }}>
        <option value="paragraph">正文</option>
        {[1, 2, 3, 4, 5, 6].map((level) => <option key={level} value={level}>{level} 级标题</option>)}
      </select>
      <button type="button" aria-label="无序列表" aria-pressed={hasAncestor(controls, bulletList)} onMouseDown={(event) => event.preventDefault()}
        onClick={() => apply(hasAncestor(controls, bulletList) ? liftListItem(listItem) : wrapInList(bulletList))}><List size={19} aria-hidden="true" /></button>
      <button type="button" aria-label="有序列表" aria-pressed={hasAncestor(controls, orderedList)} onMouseDown={(event) => event.preventDefault()}
        onClick={() => apply(hasAncestor(controls, orderedList) ? liftListItem(listItem) : wrapInList(orderedList))}><ListOrdered size={19} aria-hidden="true" /></button>
      <button type="button" aria-label="引用" aria-pressed={hasAncestor(controls, quote)} onMouseDown={(event) => event.preventDefault()}
        onClick={() => apply(hasAncestor(controls, quote) ? lift : wrapIn(quote))}><Quote size={19} aria-hidden="true" /></button>
      <button type="button" aria-label="撤销" disabled={!controls || !undo(controls)} onMouseDown={(event) => event.preventDefault()}
        onClick={() => apply(undo)}><Undo2 size={19} aria-hidden="true" /></button>
      <button type="button" aria-label="重做" disabled={!controls || !redo(controls)} onMouseDown={(event) => event.preventDefault()}
        onClick={() => apply(redo)}><Redo2 size={19} aria-hidden="true" /></button>
    </div>
    {error && <p className={workspace.formError} role="alert">{error}</p>}
    <div ref={host} className={styles.body} />
  </section>;
});
