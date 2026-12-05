import React, { useEffect, useRef } from 'react';
import { Annotation, EditorState, Transaction } from '@codemirror/state';
import { EditorView, keymap, lineNumbers } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { defaultHighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { yaml } from '@codemirror/lang-yaml';
import styles from './BaseEditor.module.scss';

const externalWrite = Annotation.define<boolean>();

export function BaseSource({ content, onChange }: { content: string; onChange: (value: string) => void }) {
  const container = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const initial = useRef(content);
  const changed = useRef(onChange);
  changed.current = onChange;

  useEffect(() => {
    if (!container.current) return;
    const value = initial.current;
    const editor = new EditorView({
      parent: container.current,
      state: EditorState.create({
        doc: value,
        extensions: [
          EditorState.lineSeparator.of(value.includes('\r\n') ? '\r\n' : '\n'),
          EditorView.contentAttributes.of({ 'aria-label': 'Base YAML 源码' }),
          yaml(), lineNumbers(), history(), syntaxHighlighting(defaultHighlightStyle),
          EditorView.lineWrapping,
          keymap.of([...defaultKeymap, ...historyKeymap, indentWithTab]),
          EditorView.updateListener.of((update) => {
            if (update.docChanged && !update.transactions.some((transaction) => transaction.annotation(externalWrite))) {
              changed.current(update.state.sliceDoc());
            }
          }),
        ],
      }),
    });
    view.current = editor;
    return () => {
      view.current = null;
      editor.destroy();
    };
  }, []);

  useEffect(() => {
    const editor = view.current;
    if (editor && editor.state.sliceDoc() !== content) {
      editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: content },
        annotations: [externalWrite.of(true), Transaction.addToHistory.of(false)] });
    }
  }, [content]);

  return <div ref={container} className={styles.source} />;
}
