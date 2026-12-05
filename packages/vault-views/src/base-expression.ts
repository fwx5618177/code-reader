import moment from 'moment';
import { vaultWikiTarget } from '@code-reader/reading-formats/vault-path';

export interface BaseRow {
  id: string;
  note: ReadonlyMap<string, unknown>;
  file: ReadonlyMap<string, unknown>;
}

export interface BaseScope {
  row: BaseRow;
  source: BaseRow | undefined;
  formula: (name: string) => unknown;
  locals?: ReadonlyMap<string, unknown>;
  resolveFile?: (value: unknown) => ReadonlyMap<string, unknown> | undefined;
}

export type BaseExpression = (scope: BaseScope) => unknown;

export class BaseLink {
  constructor(readonly target: string, readonly label: string, readonly type: 'link' | 'url') {}
}

export function baseLink(value: unknown, display?: unknown): BaseLink | undefined {
  if (value instanceof BaseLink) {
    return display === undefined ? value : new BaseLink(value.target, baseText(display), value.type);
  }
  const path = value instanceof Map ? value.get('path') : value;
  if (typeof path !== 'string' || !path.trim()) return undefined;
  if (value instanceof Map) {
    return new BaseLink(vaultWikiTarget(path), baseText(display ?? value.get('basename') ?? value.get('name') ?? path), 'link');
  }
  const wiki = /^\[\[(.+)\]\]$/su.exec(path.trim())?.[1];
  const split = wiki?.indexOf('|') ?? -1;
  const target = (wiki === undefined ? path : split < 0 ? wiki : wiki.slice(0, split)).trim();
  if (!target) return undefined;
  const type = /^(?:[a-z][\w+.-]*:|\/\/)/iu.test(target) ? 'url' : 'link';
  const label = display ?? (split < 0 ? undefined : wiki?.slice(split + 1)) ?? (type === 'url' ? target
    : target.slice(target.lastIndexOf('/') + 1).replace(/\.(?:md|markdown|mdown|mkd)(?=$|#)/iu, ''));
  return new BaseLink(target, baseText(label), type);
}

export const existingBaseLink = (value: unknown): BaseLink | undefined =>
  value instanceof BaseLink ? value : typeof value === 'string' && /^\[\[.+\]\]$/su.test(value.trim()) ? baseLink(value) : undefined;

export function baseFileTarget(value: unknown): string {
  if (value instanceof BaseLink) return value.target;
  const nested = value instanceof Map ? value.get('file') : undefined;
  const path = value instanceof Map ? value.get('path') ?? (nested instanceof Map ? nested.get('path') : undefined) : value;
  return existingBaseLink(path)?.target ?? (typeof path === 'string' ? path.trim() : '');
}

export function decodeBasePath(path: string): string {
  try { return decodeURIComponent(path); }
  catch { return path; }
}

type Token = { value: string; kind: 'symbol' | 'name' | 'number' | 'string'; start: number; end: number };
const OPERATORS = new Map([
  ['||', 1], ['&&', 2], ['==', 3], ['!=', 3], ['<', 4], ['<=', 4], ['>', 4], ['>=', 4],
  ['+', 5], ['-', 5], ['*', 6], ['/', 6], ['%', 6],
]);

export function baseEmpty(value: unknown): boolean {
  return value == null || value === '' || (Array.isArray(value) && value.length === 0) ||
    (value instanceof Map && value.size === 0);
}

export function baseText(value: unknown, depth = 0): string {
  if (value == null) return '';
  if (value instanceof BaseLink) return value.label;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? '' : value.toLocaleString();
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  if (depth > 3) return '…';
  if (Array.isArray(value)) return value.map((entry) => baseText(entry, depth + 1)).join(', ');
  if (value instanceof Map) return [...value].map(([key, entry]) => `${String(key)}: ${baseText(entry, depth + 1)}`).join(', ');
  return '';
}

export function equalBaseValues(a: unknown, b: unknown, depth = 0): boolean {
  if (a === b || (a == null && b == null)) return true;
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  const leftLink = existingBaseLink(a);
  const rightLink = existingBaseLink(b);
  if (leftLink?.type === 'url' || rightLink?.type === 'url') {
    return (leftLink?.target ?? a) === (rightLink?.target ?? b);
  }
  if (isFileReference(a) || isFileReference(b)) {
    const left = fileKey(a);
    const right = fileKey(b);
    if (left && right && (left === right || (left.includes('/') !== right.includes('/') && left.split('/').at(-1) === right.split('/').at(-1)))) return true;
  }
  if (depth > 24) return false;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((value, index) => equalBaseValues(value, b[index], depth + 1));
  if (a instanceof Map && b instanceof Map) {
    return a.size === b.size && [...a].every(([key, value]) => b.has(key) && equalBaseValues(value, b.get(key), depth + 1));
  }
  return false;
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
export function compareBaseValues(a: unknown, b: unknown): number {
  if (equalBaseValues(a, b)) return 0;
  if (baseEmpty(a)) return 1;
  if (baseEmpty(b)) return -1;
  if (a instanceof Date && b instanceof Date) return Math.sign(a.getTime() - b.getTime());
  if ((typeof a === 'number' || typeof a === 'bigint') && (typeof b === 'number' || typeof b === 'bigint')) {
    return a < b ? -1 : a > b ? 1 : 0;
  }
  return collator.compare(baseText(a), baseText(b));
}

const asList = (value: unknown): unknown[] => Array.isArray(value) ? value : value == null ? [] : [value];
const normalizeTag = (value: unknown): string => baseText(value).trim().replace(/^#/, '').toLowerCase();
const rootPath = (value: unknown): string => baseText(value).replace(/^\/|\/$/g, '');
const isFileReference = (value: unknown): boolean => existingBaseLink(value)?.type === 'link' ||
  value instanceof Map && (typeof value.get('path') === 'string' || value.get('file') instanceof Map);
function fileKey(value: unknown): string {
  const target = baseFileTarget(value);
  const path = value instanceof Map ? target : decodeBasePath(target.split('#', 1)[0]!);
  return rootPath(path)
    .replace(/\.(?:md|markdown|mdown|mkd)$/iu, '').normalize('NFC').toLowerCase();
}
const field = (value: unknown, name: unknown): unknown => {
  if (value instanceof Map) {
    const direct = value.get(name);
    if (direct !== undefined || value.has(name)) {
      return (name === 'ctime' || name === 'mtime') && value.has('path') && value.has('properties') ? date(direct) : direct;
    }
    const note = value.get('note');
    return note instanceof Map ? note.get(name) : undefined;
  }
  if (value instanceof Date) {
    switch (name) {
      case 'year': return value.getFullYear();
      case 'month': return value.getMonth() + 1;
      case 'day': return value.getDate();
      case 'hour': return value.getHours();
      case 'minute': return value.getMinutes();
      case 'second': return value.getSeconds();
      case 'millisecond': return value.getMilliseconds();
    }
  }
  if (typeof value === 'string' || Array.isArray(value)) {
    if (name === 'length') return value.length;
    if ((typeof name === 'number' || typeof name === 'string') && /^\d+$/.test(String(name))) return value[Number(name)];
  }
  return undefined;
};

function contains(value: unknown, candidate: unknown): boolean {
  if (typeof value === 'string') return value.includes(baseText(candidate));
  return asList(value).some((item) => equalBaseValues(item, candidate));
}

function numbers(value: unknown): number[] {
  return asList(value).filter((entry): entry is number => typeof entry === 'number' && Number.isFinite(entry));
}

function number(value: unknown): number {
  if (typeof value === 'number' || typeof value === 'bigint' || (typeof value === 'string' && value.trim())) {
    const numeric = Number(value);
    if (Number.isFinite(numeric)) return numeric;
  }
  return NaN;
}

function date(value: unknown): Date | null {
  if (value instanceof Date) return new Date(value);
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}(?:$|[T ])/.test(value)) return null;
  const result = new Date(value.length === 10 ? `${value}T00:00:00` : value.replace(' ', 'T'));
  return Number.isNaN(result.getTime()) ? null : result;
}

function addDuration(value: Date, text: string, sign: number): Date | undefined {
  const match = /^([+-]?\d+(?:\.\d+)?)\s*(y|years?|M|months?|w|weeks?|d|days?|h|hours?|m|minutes?|s|seconds?)$/.exec(text.trim());
  if (!match) return undefined;
  const result = new Date(value);
  const quantity = Number(match[1]) * sign;
  const unit = match[2]!;
  if (unit === 'y' || unit.startsWith('year')) result.setFullYear(result.getFullYear() + quantity);
  else if (unit === 'M' || unit.startsWith('month')) result.setMonth(result.getMonth() + quantity);
  else {
    const seconds = unit.startsWith('w') ? 604800 : unit.startsWith('d') ? 86400 : unit.startsWith('h') ? 3600 : unit.startsWith('m') ? 60 : 1;
    result.setTime(result.getTime() + quantity * seconds * 1000);
  }
  return result;
}

const globalFunctions = new Map<string, (...args: unknown[]) => unknown>([
  ['date', date],
  ['now', () => new Date()],
  ['today', () => { const now = new Date(); now.setHours(0, 0, 0, 0); return now; }],
  ['number', (value) => number(value)],
  ['String', (value) => baseText(value)],
  ['list', (value) => asList(value)],
  ['link', baseLink],
  ['image', (path) => baseFileTarget(path) || baseText(path)],
  ['min', (...args) => Math.min(...numbers(args.flat()))],
  ['max', (...args) => Math.max(...numbers(args.flat()))],
]);

const methods = new Map<string, (value: unknown, args: unknown[]) => unknown>([
  ['hasTag', (value, args) => {
    const tags = asList(field(value, 'tags')).map(normalizeTag);
    return args.some((argument) => {
      const tag = normalizeTag(argument);
      return !!tag && tags.some((known) => known === tag || known.startsWith(`${tag}/`));
    });
  }],
  ['hasLink', (value, [target]) => {
    const path = fileKey(target);
    return !!path && asList(field(value, 'links')).some((link) => {
      const known = fileKey(link);
      return known === path || (!path.includes('/') && known.split('/').pop() === path);
    });
  }],
  ['hasProperty', (value, [key]) => {
    const properties = field(value, 'properties');
    return properties instanceof Map && properties.has(key);
  }],
  ['inFolder', (value, [arg]) => {
    const actual = rootPath(field(value, 'folder'));
    const folder = rootPath(arg);
    return folder ? actual === folder || actual.startsWith(`${folder}/`) : actual === '';
  }],
  ['asLink', (value, [display]) => baseLink(value, display)],
  ['contains', (value, [candidate]) => contains(value, candidate)],
  ['containsAll', (value, args) => args.every((argument) => contains(value, argument))],
  ['containsAny', (value, args) => args.some((argument) => contains(value, argument))],
  ['isEmpty', baseEmpty],
  ['isType', (value, [kind]) => (existingBaseLink(value)?.type ?? (value instanceof Date ? 'date' : Array.isArray(value) ? 'list'
    : value instanceof Map ? isFileReference(value) ? 'file' : 'object' : typeof value === 'bigint' ? 'number' : typeof value)) === kind],
  ['toString', (value) => baseText(value)],
  ['startsWith', (value, [prefix]) => baseText(value).startsWith(baseText(prefix))],
  ['endsWith', (value, [suffix]) => baseText(value).endsWith(baseText(suffix))],
  ['lower', (value) => baseText(value).toLowerCase()],
  ['upper', (value) => baseText(value).toUpperCase()],
  ['trim', (value) => baseText(value).trim()],
  ['split', (value, [separator]) => baseText(value).split(baseText(separator))],
  ['replace', (value, [search, replacement]) => baseText(value).replace(baseText(search), baseText(replacement))],
  ['join', (value, [separator]) => asList(value).map((entry) => baseText(entry)).join(baseText(separator))],
  ['slice', (value, [start, end]) => (typeof value === 'string' ? value : asList(value)).slice(number(start), end === undefined ? undefined : number(end))],
  ['flat', (value) => asList(value).flat()],
  ['sort', (value) => [...asList(value)].sort(compareBaseValues)],
  ['reverse', (value) => [...asList(value)].reverse()],
  ['unique', (value) => [...new Set(asList(value))]],
  ['keys', (value) => value instanceof Map ? [...value.keys()] : []],
  ['values', (value) => value instanceof Map ? [...value.values()] : []],
  ['toFixed', (value, [digits]) => number(value).toFixed(Math.max(0, Math.min(20, number(digits) || 0)))],
  ['round', (value, [digits]) => {
    const factor = 10 ** Math.max(-20, Math.min(20, number(digits) || 0));
    return Math.round(number(value) * factor) / factor;
  }],
  ['abs', (value) => Math.abs(number(value))],
  ['ceil', (value) => Math.ceil(number(value))],
  ['floor', (value) => Math.floor(number(value))],
  ['sum', (value) => numbers(value).reduce((total, entry) => total + entry, 0)],
  ['mean', (value) => {
    const input = numbers(value);
    return input.length ? input.reduce((total, entry) => total + entry, 0) / input.length : null;
  }],
  ['date', (value) => {
    const parsed = date(value);
    if (parsed) parsed.setHours(0, 0, 0, 0);
    return parsed;
  }],
  ['format', (value, [format]) => {
    const parsed = date(value);
    return parsed && Number.isFinite(parsed.getTime()) && typeof format === 'string' ? moment(parsed).format(format) : null;
  }],
]);

function applyBinary(operator: string, a: unknown, b: unknown): unknown {
  switch (operator) {
    case '==': return equalBaseValues(a, b);
    case '!=': return !equalBaseValues(a, b);
    case '<': return !baseEmpty(a) && !baseEmpty(b) && compareBaseValues(a, b) < 0;
    case '<=': return !baseEmpty(a) && !baseEmpty(b) && compareBaseValues(a, b) <= 0;
    case '>': return !baseEmpty(a) && !baseEmpty(b) && compareBaseValues(a, b) > 0;
    case '>=': return !baseEmpty(a) && !baseEmpty(b) && compareBaseValues(a, b) >= 0;
    case '+':
      if (a instanceof Date && typeof b === 'string') return addDuration(a, b, 1);
      return typeof a === 'string' || typeof b === 'string' ? baseText(a) + baseText(b) : number(a) + number(b);
    case '-':
      if (a instanceof Date && typeof b === 'string') return addDuration(a, b, -1);
      if (a instanceof Date && b instanceof Date) return a.getTime() - b.getTime();
      return number(a) - number(b);
    case '*': return number(a) * number(b);
    case '/': return number(a) / number(b);
    case '%': return number(a) % number(b);
    default: throw new Error(`不支持操作符 ${operator}`);
  }
}

function tokens(source: string): Token[] {
  const pattern = /\s+|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|[\p{L}_][\p{L}\p{N}_]*|&&|\|\||==|!=|<=|>=|[.()[\],!%+*/<>-]/uy;
  const result: Token[] = [];
  let cursor = 0;
  while (cursor < source.length) {
    pattern.lastIndex = cursor;
    const match = pattern.exec(source);
    if (!match) throw new Error(`无法识别表达式第 ${cursor + 1} 个字符`);
    const value = match[0];
    const start = cursor;
    cursor = pattern.lastIndex;
    if (/^\s/.test(value)) continue;
    const kind = /^["']/.test(value) ? 'string' : /^\d/.test(value) ? 'number' : /^[\p{L}_]/u.test(value) ? 'name' : 'symbol';
    result.push({ value, kind, start, end: cursor });
  }
  return result;
}

const escapedCharacters: Readonly<Record<string, string>> = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' };
const readString = (value: string) => value.slice(1, -1).replace(/\\(?:u([\da-fA-F]{4})|(['"\\nrtbf/]))/g, (_match, hex, char) =>
  hex ? String.fromCharCode(Number.parseInt(hex, 16)) : escapedCharacters[char] ?? char
);

export interface BasePathRewriter {
  folder: (path: string) => string | undefined;
  file: (path: string) => string | undefined;
}

/** 只迁移已知文件函数和比较中的路径字面量，其余表达式按原文保留。 */
export function rewriteBasePathExpression(source: string, paths: BasePathRewriter): string {
  let input: Token[];
  try {
    input = tokens(source);
  } catch {
    return source;
  }
  const edits = new Map<number, { token: Token; value: string }>();
  const at = (index: number) => input[index]?.value;
  const replace = (index: number, kind: 'folder' | 'file') => {
    const token = input[index];
    if (token?.kind !== 'string') return;
    const original = readString(token.value);
    const value = paths[kind](original);
    if (value !== undefined && value !== original) edits.set(index, { token, value });
  };
  for (let index = 0; index < input.length - 2; index++) {
    if ((at(index) === 'file' || at(index) === 'link') && at(index - 1) !== '.' &&
        at(index + 1) === '(' && [')', ','].includes(at(index + 3) ?? '') &&
        !/^(?:[a-z][\w+.-]*:|\/\/)/iu.test(readString(at(index + 2) ?? ''))) {
      replace(index + 2, 'file');
    }
    if (at(index) !== 'file' || at(index + 1) !== '.') continue;
    const member = at(index + 2);
    const operator = at(index + 3);
    if (operator === '(' && at(index + 5) === ')') {
      if (member === 'inFolder') replace(index + 4, 'folder');
      if (member === 'hasLink') replace(index + 4, 'file');
      continue;
    }
    if (member !== 'folder' && member !== 'path') continue;
    const kind = member === 'folder' ? 'folder' : 'file';
    if (operator === '==' || operator === '!=') replace(index + 4, kind);
    if (at(index - 1) === '==' || at(index - 1) === '!=') replace(index - 2, kind);
  }
  let next = source;
  for (const { token, value } of [...edits.values()].sort((a, b) => b.token.start - a.token.start)) {
    next = next.slice(0, token.start) + JSON.stringify(value) + next.slice(token.end);
  }
  return next;
}

/** 编译为只读取资料属性和固定函数的闭包，表达式不接触宿主对象。 */
export function compileBaseExpression(source: string): BaseExpression {
  const input = tokens(source);
  let cursor = 0;
  const take = (value: string) => {
    if (input[cursor]?.kind !== 'symbol' || input[cursor]?.value !== value) return false;
    cursor++;
    return true;
  };
  const require = (value: string) => { if (!take(value)) throw new Error(`缺少 ${value}`); };

  function argumentsList(end: string, depth: number): BaseExpression[] {
    const args: BaseExpression[] = [];
    if (take(end)) return args;
    do args.push(expression(1, depth + 1)); while (take(','));
    require(end);
    return args;
  }

  function primary(depth: number): BaseExpression {
    if (take('!')) { const slot = expression(7, depth + 1); return (scope) => !slot(scope); }
    if (take('-')) { const slot = expression(7, depth + 1); return (scope) => -number(slot(scope)); }
    if (take('(')) { const slot = expression(1, depth + 1); require(')'); return slot; }
    if (take('[')) { const items = argumentsList(']', depth); return (scope) => items.map((item) => item(scope)); }
    const token = input[cursor++];
    if (!token || token.kind === 'symbol') throw new Error('表达式缺少值');
    if (token.kind === 'string') { const value = readString(token.value); return () => value; }
    if (token.kind === 'number') { const value = Number(token.value); return () => value; }
    const name = token.value;
    if (take('(')) {
      const args = argumentsList(')', depth);
      if (name === 'if') return (scope) => args[0]?.(scope) ? args[1]?.(scope) : args[2]?.(scope);
      if (name === 'file') return (scope) => scope.resolveFile?.(args[0]?.(scope)) ?? null;
      const call = globalFunctions.get(name);
      if (!call) throw new Error(`不支持函数 ${name}()`);
      return (scope) => call(...args.map((argument) => argument(scope)));
    }
    switch (name) {
      case 'true': return () => true;
      case 'false': return () => false;
      case 'null': return () => null;
      case 'file': return (scope) => scope.row?.file;
      case 'note': return (scope) => scope.row?.note;
      case 'this': return (scope) => new Map([['file', scope.source?.file], ['note', scope.source?.note]]);
      case 'formula': return (scope) => scope.formula;
      default: return (scope) => scope.locals?.has(name) ? scope.locals.get(name) : scope.row?.note.get(name);
    }
  }

  function expression(level: number, depth: number): BaseExpression {
    if (depth > 80) throw new Error('表达式嵌套过深');
    let left = primary(depth);
    while (cursor < input.length) {
      const previous = left;
      if (take('.')) {
        const name = input[cursor++];
        if (name?.kind !== 'name') throw new Error('点号后需要属性名称');
        const key = name.value;
        if (take('(')) {
          const args = argumentsList(')', depth);
          if (key === 'map' || key === 'filter' || key === 'reduce') {
            left = (scope) => {
              const values = asList(previous(scope));
              const perEntry = (value: unknown, index: number, acc?: unknown) => args[0]?.({
                ...scope, locals: new Map([...(scope.locals ?? []), ['value', value], ['index', index], ['acc', acc]]),
              });
              if (key === 'map') return values.map((value, index) => perEntry(value, index));
              if (key === 'filter') return values.filter((value, index) => perEntry(value, index));
              return values.reduce((acc, value, index) => perEntry(value, index, acc), args[1]?.(scope));
            };
          } else if (key === 'asFile') {
            if (args.length) throw new Error('asFile() 不接受参数');
            left = (scope) => scope.resolveFile?.(previous(scope));
          } else if (key === 'linksTo') {
            left = (scope) => methods.get('hasLink')?.(scope.resolveFile?.(previous(scope)), [args[0]?.(scope)]);
          } else {
            const call = methods.get(key);
            if (!call) throw new Error(`不支持方法 ${key}()`);
            left = (scope) => call(previous(scope), args.map((argument) => argument(scope)));
          }
        } else {
          left = (scope) => {
            const object = previous(scope);
            return object === scope.formula ? scope.formula(key) : field(object, key);
          };
        }
      } else if (take('[')) {
        const key = expression(1, depth + 1);
        require(']');
        left = (scope) => {
          const name = key(scope);
          const object = previous(scope);
          return object === scope.formula && typeof name === 'string' ? scope.formula(name) : field(object, name);
        };
      } else {
        const operator = input[cursor]!.value;
        const precedence = OPERATORS.get(operator) ?? 0;
        if (precedence < level) break;
        cursor++;
        const right = expression(precedence + 1, depth + 1);
        if (operator === '&&') left = (scope) => previous(scope) && right(scope);
        else if (operator === '||') left = (scope) => previous(scope) || right(scope);
        else left = (scope) => applyBinary(operator, previous(scope), right(scope));
      }
    }
    return left;
  }

  const result = expression(1, 0);
  if (cursor !== input.length) throw new Error(`表达式中有多余的 ${input[cursor]!.value}`);
  return result;
}
