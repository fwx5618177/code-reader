import { type MarkdownFields, type MarkdownSearchData, type PropertyValue, tagKey } from './markdown-search.js';
import { evaluateQuery, type QueryAtom, type Region, type SearchQuery } from './search-query.js';
import { findText, foldSearchText, locationAt, textRange, type SearchLocation, type SourceRange } from './search-text.js';
import { mightContain } from './search-signature.js';

interface DocumentCandidate {
  name: string;
  path: string;
  body: boolean;
  markdown: boolean;
  foldedName: string;
  foldedPath: string;
}

export function usesMarkdown(query: SearchQuery): boolean {
  switch (query.kind) {
    case 'term': case 'regex': return query.scope === 'tag';
    case 'region': return query.scope !== 'line';
    case 'property': return true;
    case 'not': return usesMarkdown(query.child);
    case 'and': case 'or': return query.children.some(usesMarkdown);
  }
}

export function matchDocument(query: SearchQuery, file: DocumentCandidate, signature?: Uint32Array,
  source?: string, fields?: MarkdownFields, markdown?: MarkdownSearchData) {
  let folded: string | undefined;
  const maybe = (text: string): false | undefined => signature && !mightContain(signature, text) ? false : undefined;
  return evaluateQuery<SearchLocation>(query, (atom) => {
    if (atom.kind === 'property') {
      if (!file.markdown) return false;
      if (!fields) return undefined;
      const property = fields.properties.find(({ key }) => key === atom.key);
      if (!property) return false;
      if (!atom.child) return property.location;
      const result = evaluateQuery<SearchLocation>(atom.child, (condition) => {
        if (condition.kind === 'regex') {
          for (const { value, location } of property.values) {
            const subject = String(value);
            const range = condition.pattern.find(subject);
            if (range) return fieldLocation(source, location, subject, range);
          }
          return false;
        }
        if (condition.kind !== 'term') return false;
        return property.values.find(({ value }) => matchesProperty(value, condition))?.location ?? false;
      });
      return result === true ? property.location : result;
    }
    if (atom.kind === 'region') {
      if (!file.body || (!file.markdown && atom.scope !== 'line')) return false;
      const possible = source === undefined
        ? evaluateQuery(atom.child, (condition) => condition.kind === 'term' ? maybe(condition.folded) : undefined) : undefined;
      if (possible === false || source === undefined) return possible === false ? false : undefined;
      return matchRegion(source, atom, markdown);
    }
    if (atom.scope === 'tag') {
      if (!file.markdown) return false;
      if (!fields) return undefined;
      if (atom.kind === 'regex') {
        for (const { path, location } of fields.tags) {
          const raw = location.term.replace(/^#/, '');
          const subject = tagKey(raw) === path ? raw : path;
          const range = atom.pattern.find(subject);
          if (range) return fieldLocation(source, location, subject, range);
        }
        return false;
      }
      const wanted = tagKey(atom.text);
      return fields.tags.find(({ path }) => path === wanted || path.startsWith(`${wanted}/`))?.location ?? false;
    }
    if (atom.kind === 'regex') {
      if (atom.scope === 'file') return atom.pattern.test(file.name);
      if (atom.scope === 'path') return atom.pattern.test(file.path);
      if (atom.scope === 'any' && atom.pattern.test(file.path)) return true;
      if (!file.body) return false;
      if (source === undefined) return undefined;
      const range = atom.pattern.find(source);
      return range ? locationAt(source, range) : false;
    }
    if (atom.scope === 'file') return file.foldedName.includes(atom.pathFolded);
    if (atom.scope === 'path') return file.foldedPath.includes(atom.pathFolded);
    if (atom.scope === 'any' && file.foldedPath.includes(atom.pathFolded)) return true;
    if (!file.body) return false;
    return source === undefined
      ? maybe(atom.folded) : findText(source, folded ??= foldSearchText(source), atom.text, atom.folded) ?? false;
  });
}

function fieldLocation(source: string | undefined, location: SearchLocation, subject: string, range: SourceRange): SearchLocation {
  if (source === undefined) return location;
  // 解码后的值可能没有连续的源码区间，例如 YAML 转义或别名，此时使用标量的区间。
  const offset = subject === '' && /^["']/u.test(location.term) ? 1 : location.term.indexOf(subject);
  if (offset < 0) return location;
  const start = location.from + offset;
  return locationAt(source, { from: start + range.from, to: start + range.to });
}

function* lines(source: string): Iterable<SourceRange> {
  let from = 0;
  while (from <= source.length) {
    const newline = source.indexOf('\n', from);
    const to = newline === -1 ? source.length : newline;
    yield { from, to };
    if (newline === -1) return;
    from = to + 1;
  }
}

function* regions(source: string, scope: Region, data?: MarkdownSearchData): Iterable<{ parts: readonly SourceRange[]; anchor?: SourceRange }> {
  if (scope === 'line' || scope === 'block' || scope === 'section') {
    const ranges = scope === 'line' ? lines(source) : scope === 'block' ? data?.blocks : data?.sections;
    for (const range of ranges ?? []) yield { parts: [range] };
  } else {
    for (const task of data?.tasks ?? []) {
      if (scope === 'task' || task.checked === (scope === 'task-done')) yield task;
    }
  }
}

function matchRegion(source: string, { scope, child }: Extract<QueryAtom, { kind: 'region' }>, data?: MarkdownSearchData) {
  for (const { parts, anchor } of regions(source, scope, data)) {
    const text: Array<{ from: number; raw: string; folded?: string }> = parts.map(({ from, to }) => ({ from, raw: source.slice(from, to) }));
    const result = evaluateQuery<SourceRange>(child, (atom) => {
      if (atom.kind !== 'term' && atom.kind !== 'regex') return false;
      for (const part of text) {
        const range = atom.kind === 'regex'
          ? atom.pattern.find(part.raw)
          : textRange(part.raw, part.folded ??= foldSearchText(part.raw), atom.folded);
        if (range) return { from: part.from + range.from, to: part.from + range.to };
      }
      return false;
    });
    if (result === true) {
      if (anchor) return locationAt(source, anchor);
      const part = text[0];
      const head = part && /\S+/u.exec(part.raw);
      if (head) return locationAt(source, { from: part.from + head.index, to: part.from + head.index + head[0].length });
    } else if (result) return locationAt(source, result);
  }
  return false;
}

function matchesProperty(value: PropertyValue, query: Extract<QueryAtom, { kind: 'term' }>): boolean {
  if (query.quoted) return typeof value === 'string' && (query.text === '' ? value === '' : foldSearchText(value).includes(query.folded));
  if (query.folded === 'null') return value === null;
  if (value === null) return false;
  const comparison = /^(<=|>=|=|<|>)(.+)$/u.exec(query.text);
  const expected = comparison?.[2] ?? query.text;
  const operator = comparison?.[1] ?? '=';
  if (/^(?:true|false)$/iu.test(expected)) {
    return operator === '=' && typeof value === 'boolean' && value === (expected.toLowerCase() === 'true');
  }
  if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/iu.test(expected)) {
    if (typeof value !== 'number' && typeof value !== 'bigint') return false;
    const operand = /^[+-]?\d+$/u.test(expected) ? BigInt(expected) : Number(expected);
    return (typeof operand === 'bigint' || Number.isFinite(operand)) && compare(value, operand, operator);
  }
  if (typeof value !== 'string') return false;
  if (comparison) {
    const actualDate = isoDate(value);
    const expectedDate = isoDate(expected);
    if (actualDate !== undefined && expectedDate !== undefined) return compare(actualDate, expectedDate, operator);
    return operator === '=' && foldSearchText(value) === foldSearchText(expected);
  }
  return foldSearchText(value).includes(query.folded);
}

function isoDate(value: string): number | undefined {
  const date = /^(\d{4}-\d{2}-\d{2})(T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)?(Z|[+-]\d{2}:?\d{2})?$/u.exec(value);
  if (!date || (!date[2] && date[3])) return undefined;
  const midnight = Date.parse(`${date[1]}T00:00:00Z`);
  if (!Number.isFinite(midnight) || new Date(midnight).toISOString().slice(0, 10) !== date[1]) return undefined;
  const timestamp = date[2] ? Date.parse(value + (date[3] ? '' : 'Z')) : midnight;
  return Number.isFinite(timestamp) ? timestamp : undefined;
}

function compare(value: number | bigint, expected: number | bigint, operator: string): boolean {
  switch (operator) {
    case '>': return value > expected;
    case '>=': return value >= expected;
    case '<': return value < expected;
    case '<=': return value <= expected;
    default: return value >= expected && value <= expected;
  }
}
