import { forwardRef, useEffect, useImperativeHandle, useRef } from 'react';
import { Compartment, EditorSelection, EditorState, StateEffect, StateField } from '@codemirror/state';
import { Decoration, EditorView, keymap, lineNumbers, placeholder, type DecorationSet, WidgetType } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { defaultHighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { markdown } from '@codemirror/lang-markdown';
import { applySourceChanges } from './source-text';
import { foldSearchText, locationAt, sourceMatch, type SearchLocation } from '@code-reader/vault-search/text';
import styles from './Workspace.module.scss';

export interface SourceControls {
  flush(): boolean;
  wrap(before: string, after: string): void;
  selectedText(): { text: string; location: SearchLocation } | undefined;
}

interface EditorProps {
  source: string;
  markdownMode: boolean;
  latexMode?: boolean;
  active: boolean;
  readOnly?: boolean;
  location?: SearchLocation;
  onVisibleLine?: (line: number) => void;
  onEdit: (value: string) => void;
  onSave: () => void;
}

const revealMatch = StateEffect.define<SearchLocation | undefined>();
class SearchAnchor extends WidgetType {
  toDOM() {
    const marker = document.createElement('span');
    marker.className = styles.sourceMatchAnchor ?? '';
    marker.setAttribute('aria-hidden', 'true');
    return marker;
  }
}

const anchorDecoration = Decoration.widget({ widget: new SearchAnchor() });
const matchDecoration = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(previous, transaction) {
    const effect = transaction.effects.find((entry) => entry.is(revealMatch));
    if (effect?.is(revealMatch)) {
      const match = effect.value;
      if (!match) return Decoration.none;
      const highlighted = match.from === match.to ? anchorDecoration.range(match.from)
        : Decoration.mark({ class: styles.sourceMatch }).range(match.from, match.to);
      return Decoration.set([highlighted]);
    }
    return transaction.docChanged ? Decoration.none : previous;
  },
  provide: (field) => EditorView.decorations.from(field),
});

export const SourceEditor = forwardRef<SourceControls, EditorProps>(function SourceEditor(props, ref) {
  const initial = useRef(props.source);
  const latest = useRef(props);
  latest.current = props;
  const box = useRef<HTMLDivElement>(null);
  const editor = useRef<EditorView | null>(null);
  const flush = useRef<() => boolean>(() => true);

  useImperativeHandle(ref, () => ({
    flush: () => flush.current(),
    selectedText() {
      const view = editor.current;
      const range = view?.state.selection.main;
      if (!view || !range || range.empty) return undefined;
      const source = view.state.doc.toString();
      return { text: source.slice(range.from, range.to), location: locationAt(source, range) };
    },
    wrap(before, after) {
      const view = editor.current;
      if (!view || view.state.readOnly) return;
      const change = view.state.changeByRange((range) => {
        const selected = view.state.sliceDoc(range.from, range.to);
        const inside = range.from + before.length;
        return { changes: { from: range.from, to: range.to, insert: before + selected + after },
          range: EditorSelection.range(inside, inside + selected.length) };
      });
      view.dispatch(change);
      view.focus();
    },
  }), []);

  useEffect(() => {
    if (!box.current) return;
    let raw = initial.current;
    let emitted = raw;
    let composing = false;
    let endFrame = 0;
    let disposed = false;
    const language = new Compartment();
    const publish = () => {
      if (emitted === raw) return;
      emitted = raw;
      latest.current.onEdit(raw);
    };
    const instance = new EditorView({
      parent: box.current,
      state: EditorState.create({
        doc: raw,
        extensions: [
          EditorView.contentAttributes.of({ 'aria-label': props.readOnly ? '文件源码' : '笔记正文', autocapitalize: 'off', spellcheck: 'false' }),
          EditorState.readOnly.of(Boolean(props.readOnly)),
          EditorView.editable.of(!props.readOnly),
          EditorView.lineWrapping,
          matchDecoration,
          placeholder('输入笔记正文'),
          history(),
          keymap.of([{ key: 'Mod-s', run: (view) => {
            if (composing || view.composing) return false;
            publish();
            latest.current.onSave();
            return true;
          } }, ...defaultKeymap, ...historyKeymap]),
          ...(latest.current.markdownMode ? [markdown(), syntaxHighlighting(defaultHighlightStyle)] : []),
          ...(latest.current.latexMode ? [language.of([]), lineNumbers()] : []),
          EditorView.domEventHandlers({
            compositionstart: () => { composing = true; },
            compositionend: () => {
              composing = false;
              cancelAnimationFrame(endFrame);
              endFrame = requestAnimationFrame(() => { if (!composing) publish(); });
            },
          }),
          EditorView.updateListener.of((update) => {
            if (!update.docChanged) return;
            raw = applySourceChanges(raw, update.changes);
            if (!composing && !update.view.composing) publish();
          }),
        ],
      }),
    });
    editor.current = instance;
    flush.current = () => {
      if (composing || instance.composing) return false;
      publish();
      return true;
    };
    if (latest.current.latexMode) void import('./shared-rendering/latex-editor.js').then(({ latex }) => {
      if (!disposed) instance.dispatch({ effects: language.reconfigure(latex()) });
    }, () => { /* 源码在着色组件加载失败时仍可编辑。 */ });
    return () => { disposed = true; cancelAnimationFrame(endFrame); instance.destroy(); editor.current = null; flush.current = () => true; };
  }, []);

  useEffect(() => { if (props.active) editor.current?.requestMeasure(); }, [props.active]);
  useEffect(() => {
    const view = editor.current;
    const reveal = props.onVisibleLine;
    if (!view || !reveal || !props.active) return;
    let live = true;
    const report = () => view.requestMeasure({
      key: reveal,
      read: (editor) => {
        const offset = Math.max(0, editor.scrollDOM.getBoundingClientRect().top - editor.documentTop);
        const block = editor.lineBlockAtHeight(offset);
        const fraction = block.height ? Math.max(0, Math.min(.99, (offset - block.top) / block.height)) : 0;
        return editor.state.doc.lineAt(block.from).number + fraction;
      },
      write: (line) => { if (live) reveal(line); },
    });
    view.scrollDOM.addEventListener('scroll', report, { passive: true });
    report();
    return () => { live = false; view.scrollDOM.removeEventListener('scroll', report); };
  }, [props.active, props.onVisibleLine]);
  useEffect(() => {
    const view = editor.current;
    if (!view || !props.active) return;
    const location = props.location;
    const match = location && (location.term && location.to <= view.state.doc.length
      && foldSearchText(view.state.sliceDoc(location.from, location.to)).includes(foldSearchText(location.term))
      ? location : sourceMatch(view.state.doc.toString(), location));
    const effects = match ? [revealMatch.of(match), EditorView.scrollIntoView(match.from, { y: 'center' })] : [revealMatch.of(undefined)];
    view.dispatch({ effects });
  }, [props.location, props.active]);
  return <div ref={box} className={props.latexMode ? `${styles.source} ${styles.sourceLatex}` : styles.source} hidden={!props.active} />;
});
