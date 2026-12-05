import { compileSearchPattern, isRegexFlag, type SearchPattern } from './search-pattern.js';
import { foldSearchText } from './search-text.js';

type Scope = 'any' | 'file' | 'path' | 'content' | 'tag';
export type Region = 'line' | 'block' | 'section' | 'task' | 'task-todo' | 'task-done';
type Term = { kind: 'term'; scope: Scope; text: string; folded: string; pathFolded: string; quoted: boolean };
export type QueryAtom = Term
  | { kind: 'regex'; scope: Scope; pattern: SearchPattern }
  | { kind: 'region'; scope: Region; child: SearchQuery }
  | { kind: 'property'; key: string; child?: SearchQuery };
export type SearchQuery =
  | QueryAtom
  | { kind: 'not'; child: SearchQuery }
  | { kind: 'and' | 'or'; children: SearchQuery[] };

type Token =
  | { kind: 'term'; text: string; quoted?: boolean }
  | { kind: 'regex'; text: string; flags: string; raw: string }
  | { kind: 'scope'; scope: Exclude<Scope, 'any'> }
  | { kind: 'region'; scope: Region }
  | { kind: 'property'; key: string; testValue: boolean }
  | { kind: '(' | ')' | ']' | '-' | 'or' };

function quoted(source: string, start: number): { text: string; next: number } {
  let text = '';
  for (let offset = start + 1; offset < source.length; offset++) {
    const character = source[offset]!;
    if (character === '"') return { text, next: offset + 1 };
    if (character === '\\' && ['"', '\\'].includes(source[offset + 1] ?? '')) text += source[++offset];
    else text += character;
  }
  throw new Error('短语缺少结束引号');
}

const regexMeta = /[\\()[\]{}^$|*+?]/u;
const MAX_REGEX_PATTERNS = 16;
const MAX_REGEX_INSTRUCTIONS = 32_768;
const tokenEnd = (character: string, inProperty: boolean): boolean =>
  character === '' || /[\s()]/u.test(character) || (character === ']' && inProperty);

function regexLiteral(source: string, start: number, inProperty: boolean): Extract<Token, { kind: 'regex' }> | undefined {
  let classStart = -1;
  for (let offset = start + 1; offset < source.length; offset++) {
    const character = source[offset]!;
    if (character === '\\') {
      offset++;
    } else if (classStart >= 0) {
      if (character === '[' && source[offset + 1] === ':') {
        const close = source.indexOf(':]', offset + 2);
        if (close >= 0) offset = close + 1;
      } else if (character === ']' && offset > classStart) {
        classStart = -1;
      }
    } else if (character === '[') {
      classStart = offset + (source[offset + 1] === '^' ? 2 : 1);
    } else if (character === '/') {
      let end = offset + 1;
      while (/[a-z]/i.test(source[end] ?? '')) end++;
      if (!tokenEnd(source[end] ?? '', inProperty)) return undefined;
      return { kind: 'regex', text: source.slice(start + 1, offset), flags: source.slice(offset + 1, end), raw: source.slice(start, end) };
    }
  }
  let end = start + 1;
  while (!tokenEnd(source[end] ?? '', inProperty)) end++;
  if (source[start + 1] === '(' || regexMeta.test(source.slice(start + 1, end))) {
    throw new Error('正则表达式缺少结束斜杠或字符组未闭合');
  }
  return undefined;
}

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let offset = 0;
  let inProperty = false;
  while (offset < source.length) {
    const first = source[offset]!;
    if (/\s/u.test(first)) { offset++; continue; }
    if (first === ']' && inProperty) {
      inProperty = false;
      tokens.push({ kind: ']' });
      offset++;
      continue;
    }
    if (first === '[' && !inProperty && source[offset + 1] !== '[') {
      const start = offset + 1;
      const tail = source.slice(start).trimStart();
      const nameStart = source.length - tail.length;
      const name = tail.startsWith('"') ? quoted(source, nameStart) : (() => {
        const text = /^[^:\]]*/u.exec(tail)?.[0] ?? '';
        return { text, next: nameStart + text.length };
      })();
      offset = name.next;
      while (/\s/u.test(source[offset] ?? '')) offset++;
      const separator = source[offset++];
      if (!name.text.trim()) throw new Error('属性名称为空');
      if (separator !== ']' && separator !== ':') throw new Error('属性条件缺少右方括号');
      inProperty = separator === ':';
      tokens.push({ kind: 'property', key: name.text.trim(), testValue: inProperty });
      continue;
    }
    const next = source[offset + 1] ?? '';
    if (first === '(' || first === ')' || (first === '-' && /\S/u.test(next) && !(inProperty && /\d/u.test(next)))) {
      tokens.push({ kind: first });
      offset++;
      continue;
    }
    const field = /^(file|path|content|tag):/i.exec(source.slice(offset));
    if (field) {
      tokens.push({ kind: 'scope', scope: field[1]!.toLowerCase() as Exclude<Scope, 'any'> });
      offset += field[0].length;
      continue;
    }
    const region = /^(line|block|section|task-todo|task-done|task):/i.exec(source.slice(offset));
    if (region) {
      tokens.push({ kind: 'region', scope: region[1]!.toLowerCase() as Region });
      offset += region[0].length;
      continue;
    }
    if (first === '"') {
      const value = quoted(source, offset);
      offset = value.next;
      if (!inProperty && !value.text.trim()) throw new Error('请输入要查找的短语');
      tokens.push({ kind: 'term', text: value.text, quoted: true });
      continue;
    }
    if (first === '/') {
      const literal = regexLiteral(source, offset, inProperty);
      if (literal) {
        tokens.push(literal);
        offset += literal.raw.length;
        continue;
      }
    }
    const start = offset++;
    while (offset < source.length && !/[\s()]/u.test(source[offset]!) && !(inProperty && source[offset] === ']')) offset++;
    const text = source.slice(start, offset);
    tokens.push(text === 'OR' ? { kind: 'or' } : { kind: 'term', text });
  }
  return tokens;
}

/** 空格表示同时满足，OR 表示任一，前导减号排除条件，字段可作用于整个括号。 */
export function parseQuery(source: string): SearchQuery {
  const tokens = tokenize(source.trim());
  let offset = 0;
  let instructions = 0;
  let patterns = 0;
  const group = (kind: 'and' | 'or', children: SearchQuery[]): SearchQuery =>
    children.length === 1 ? children[0]! : { kind, children };
  const term = (scope: Scope, text: string, quoted = false): Term => ({
    kind: 'term', scope, text, folded: foldSearchText(text), pathFolded: foldSearchText(text.normalize('NFC')), quoted,
  });

  function part(scope: Scope, depth: number, local: boolean): SearchQuery {
    if (depth > 40) throw new Error('搜索条件的嵌套过深');
    const token = tokens[offset++];
    if (local && (token?.kind === 'region' || token?.kind === 'property' || token?.kind === 'scope')) {
      throw new Error('块或属性内应使用文字、短语、正则表达式和组合条件');
    }
    switch (token?.kind) {
      case '-': return { kind: 'not', child: part(scope, depth + 1, local) };
      case 'scope': return part(token.scope, depth + 1, local);
      case 'region': return { kind: 'region', scope: token.scope, child: part('content', depth + 1, true) };
      case 'property': {
        const key = foldSearchText(token.key.normalize('NFC'));
        if (!token.testValue) return { kind: 'property', key };
        const child = expression('content', depth + 1, true);
        if (tokens[offset++]?.kind !== ']') throw new Error('属性条件缺少右方括号');
        return { kind: 'property', key, child };
      }
      case 'term': return term(scope, token.text, token.quoted);
      case 'regex': {
        // /目录/文件 在路径或全局条件中仍可作为普通路径。带有效标志的歧义可通过引号消除。
        if ((scope === 'path' || scope === 'any') && token.text !== '' && !/\s/u.test(token.text) && !regexMeta.test(token.text) &&
          [...token.flags].some((flag) => !isRegexFlag(flag))) return term(scope, token.raw);
        if (++patterns > MAX_REGEX_PATTERNS) throw new Error(`一次查询最多可使用 ${MAX_REGEX_PATTERNS} 个正则表达式`);
        const pattern = compileSearchPattern(token.text, token.flags);
        instructions += pattern.instructions;
        if (instructions > MAX_REGEX_INSTRUCTIONS) throw new Error('正则表达式过于复杂，请缩小重复次数或拆分查询');
        return { kind: 'regex', scope, pattern };
      }
      case '(': {
        const query = expression(scope, depth + 1, local);
        if (tokens[offset++]?.kind !== ')') throw new Error('搜索条件缺少右括号');
        return query;
      }
      default: throw new Error('请输入完整的搜索条件');
    }
  }

  function all(scope: Scope, depth: number, local: boolean): SearchQuery {
    const children = [part(scope, depth, local)];
    while (tokens[offset] && !['or', ')', ']'].includes(tokens[offset]!.kind)) children.push(part(scope, depth, local));
    return group('and', children);
  }

  function expression(scope: Scope, depth: number, local: boolean): SearchQuery {
    const children = [all(scope, depth, local)];
    while (tokens[offset]?.kind === 'or') { offset++; children.push(all(scope, depth, local)); }
    return group('or', children);
  }

  const query = expression('any', 0, false);
  if (offset !== tokens.length) throw new Error('搜索条件包含多余的右括号');
  return query;
}

export type Match<T> = boolean | undefined | T;

/** undefined 表示正文尚未就绪，排除条件仍需等待它。 */
export function evaluateQuery<T extends object>(query: SearchQuery, match: (atom: QueryAtom) => Match<T>): Match<T> {
  switch (query.kind) {
    case 'term': case 'regex': case 'region': case 'property': return match(query);
    case 'not': {
      const value = evaluateQuery(query.child, match);
      return value === undefined ? undefined : !value;
    }
    case 'and': {
      let joined: Match<T> = true;
      for (const child of query.children) {
        const result = evaluateQuery(child, match);
        if (result === false) return false;
        if (result === undefined || (joined === true && result !== true)) joined = result;
      }
      return joined;
    }
    case 'or': {
      let wait = false;
      for (const child of query.children) {
        const result = evaluateQuery(child, match);
        if (result) return result;
        if (result === undefined) wait = true;
      }
      return wait ? undefined : false;
    }
  }
}
