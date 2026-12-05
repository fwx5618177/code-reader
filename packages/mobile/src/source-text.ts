import type { ChangeSet } from '@codemirror/state';

/** CodeMirror 内部每个换行占一位。写回时按原字符偏移只替换被编辑的片段。 */
export function applySourceChanges(source: string, changes: ChangeSet): string {
  const eol = /\r\n|\r|\n/.exec(source)?.[0] ?? '\n';
  const crlf: number[] = [];
  for (const { index } of source.matchAll(/\r\n/g)) crlf.push(index - crlf.length);
  const rawOffset = (position: number) => {
    let low = 0;
    let high = crlf.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (crlf[middle]! < position) low = middle + 1;
      else high = middle;
    }
    return position + low;
  };
  const parts: string[] = [];
  let from = 0;
  changes.iterChanges((start, end, _fromB, _toB, inserted) => {
    parts.push(source.slice(from, rawOffset(start)), inserted.sliceString(0, inserted.length, eol));
    from = rawOffset(end);
  });
  parts.push(source.slice(from));
  return parts.join('');
}
