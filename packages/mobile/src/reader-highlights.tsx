import { useEffect, useState, type RefObject } from 'react';
import { readerHighlightPrefix } from './reader-position';
import styles from './Reader.module.scss';

export interface ReaderHighlight {
  id: string;
  index: number;
  start: number;
  end: number;
  quote: string;
}

interface Record {
  version: string;
  marks: ReaderHighlight[];
}

function validMark(value: unknown): value is ReaderHighlight {
  const mark = value as Partial<ReaderHighlight> | null;
  return Boolean(mark && typeof mark.id === 'string' && Number.isSafeInteger(mark.index) && mark.index! > 0 &&
    Number.isSafeInteger(mark.start) && Number.isSafeInteger(mark.end) && mark.start! >= 0 && mark.end! > mark.start! &&
    typeof mark.quote === 'string' && mark.quote.length <= 2000 && mark.quote.length === mark.end! - mark.start!);
}

function read(key: string, version: string): ReaderHighlight[] {
  try {
    const data = JSON.parse(localStorage.getItem(key) ?? 'null') as Partial<Record> | null;
    return data?.version === version && Array.isArray(data.marks) ? data.marks.filter(validMark).slice(0, 900) : [];
  } catch { return []; }
}

export function useReaderHighlights(positionKey: string, version: string | undefined) {
  const key = positionKey.replace(/^reader:/u, readerHighlightPrefix);
  const [record, setRecord] = useState<{ key: string; version: string; marks: ReaderHighlight[] }>();
  const [error, setError] = useState('');
  useEffect(() => {
    setError('');
    if (version) setRecord({ key, version, marks: read(key, version) });
  }, [key, version]);
  const marks = record?.key === key && record.version === version ? record.marks : [];
  function change(edit: (existing: ReaderHighlight[]) => ReaderHighlight[]) {
    if (!version) return;
    setError('');
    try {
      const next = edit(read(key, version));
      if (next.length > 900) throw new Error('此书的高亮已达本机存储上限');
      localStorage.setItem(key, JSON.stringify({ version, marks: next }));
      setRecord({ key, version, marks: next });
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '无法保存阅读高亮');
    }
  }
  return {
    error, marks,
    add(index: number, selection: Omit<ReaderHighlight, 'id' | 'index'>) {
      change((existing) => existing.some((mark) => mark.index === index && mark.start === selection.start &&
        mark.end === selection.end && mark.quote === selection.quote) ? existing
        : [...existing, { ...selection, index, id: crypto.randomUUID() }]);
    },
    remove(id: string) { change((existing) => existing.filter((mark) => mark.id !== id)); },
  };
}

export function readReaderSelection(root: HTMLElement | null) {
  const selection = getSelection();
  if (!root || !selection || selection.isCollapsed || selection.rangeCount !== 1) return undefined;
  const range = selection.getRangeAt(0);
  if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return undefined;
  const prefix = document.createRange();
  prefix.selectNodeContents(root);
  prefix.setEnd(range.startContainer, range.startOffset);
  const start = prefix.toString().length;
  const quote = range.toString();
  return quote.trim() && quote.length <= 2000 ? { start, end: start + quote.length, quote } : undefined;
}

export function useReaderSelection(root: RefObject<HTMLElement>, location: string | number) {
  const [selected, setSelected] = useState<{ location: typeof location; value: ReturnType<typeof readReaderSelection> }>();
  useEffect(() => {
    setSelected(undefined);
    function update() {
      const value = readReaderSelection(root.current);
      if (value) setSelected({ location, value });
    }
    document.addEventListener('selectionchange', update);
    return () => document.removeEventListener('selectionchange', update);
  }, [location, root]);
  const current = selected?.location === location ? selected.value : undefined;
  return { selection: current, clear: () => setSelected(undefined) };
}

function markedRanges(text: string, marks: readonly ReaderHighlight[]) {
  const ranges: Array<{ start: number; end: number }> = [];
  for (const { start, end, quote } of [...marks].sort((first, second) => first.start - second.start)) {
    if (text.slice(start, end) !== quote) continue;
    const previous = ranges.at(-1);
    if (previous && start <= previous.end) previous.end = Math.max(previous.end, end);
    else ranges.push({ start, end });
  }
  return ranges;
}

export function TextHighlights({ text, marks }: { text: string; marks: readonly ReaderHighlight[] }) {
  let cursor = 0;
  const nodes = markedRanges(text, marks).map(({ start, end }) => {
    const prefix = text.slice(cursor, start);
    cursor = end;
    return <span key={start}>{prefix}<mark className={styles.readerMark}>{text.slice(start, end)}</mark></span>;
  });
  return <>{nodes}{text.slice(cursor)}</>;
}

/** EPUB 正文已通过阅读器净化。只在现有文本节点上包裹高亮，不改写书内链接。 */
export function highlightChapter(html: string, marks: readonly ReaderHighlight[]): string {
  if (!html || !marks.length) return html;
  const article = document.createElement('div');
  article.innerHTML = html;
  const ranges = markedRanges(article.textContent ?? '', marks);
  if (!ranges.length) return html;
  const walker = document.createTreeWalker(article, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  while (walker.nextNode()) nodes.push(walker.currentNode as Text);
  let offset = 0;
  let cursor = 0;
  for (const node of nodes) {
    const after = offset + node.length;
    while (ranges[cursor] && ranges[cursor]!.end <= offset) cursor++;
    const range = ranges[cursor];
    if (range && range.start < after) {
      const result = document.createDocumentFragment();
      let position = 0;
      for (let index = cursor; ranges[index] && ranges[index]!.start < after; index++) {
        const { start, end } = ranges[index]!;
        const from = Math.max(0, start - offset);
        const to = Math.min(node.length, end - offset);
        result.append(node.data.slice(position, from));
        const mark = document.createElement('mark');
        mark.className = styles.readerMark ?? '';
        mark.textContent = node.data.slice(from, to);
        result.append(mark);
        position = to;
      }
      result.append(node.data.slice(position));
      node.replaceWith(result);
    }
    offset = after;
  }
  return article.innerHTML;
}

export function HighlightList({ marks, unit, open, remove, error }: {
  marks: readonly ReaderHighlight[]; unit: string; open: (index: number) => void; remove: (id: string) => void; error: string;
}) {
  return <>
    {error && <p role="alert" className={styles.mediaStatus}>{error}</p>}
    {marks.length > 0 && <details className={styles.readerHighlights}>
      <summary>已保存的高亮（{marks.length}）</summary>
      <ul>{marks.map((mark) => <li key={mark.id}>
        <button type="button" onClick={() => open(mark.index)}>第 {mark.index} {unit} · {mark.quote}</button>
        <button type="button" aria-label="删除高亮" onClick={() => remove(mark.id)}>移除</button>
      </li>)}</ul>
    </details>}
  </>;
}
