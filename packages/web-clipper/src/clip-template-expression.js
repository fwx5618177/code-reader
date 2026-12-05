const MAX_EXPRESSION_LENGTH = 4096;
const MAX_TOKENS = 256;
const MAX_DEPTH = 16;
const MAX_FILTER_ARGS = 8;
const MAX_SELECTOR_LENGTH = 512;
const MAX_ATTRIBUTE_LENGTH = 64;
const MAX_JOIN_LENGTH = 4_194_304;
const MAX_ACCESS_STEPS = 16;
const MAX_SCHEMA_NAME_LENGTH = 64;
const MAX_META_KEY_LENGTH = 128;
const MAX_SCHEMA_PATH_LENGTH = 12;
const MAX_PROMPT_LENGTH = 1024;

const chunk = /(loop\.(?:index0|index|first|last|length)(?![A-Za-z0-9_.-])|[A-Za-z_][A-Za-z0-9_-]*)|([+-]?(?:0|[1-9]\d*)(?:\.\d+)?(?:e[+-]?\d+)?)|(\?\?|\|\||&&|==|!=|<=|>=|[!<>|:(),.\[\]])/iy;
const escapes = new Map([['\\', '\\'], ['"', '"'], ["'", "'"], ['n', '\n'], ['r', '\r'], ['t', '\t']]);
const comparisons = new Set(['==', '!=', '<', '<=', '>', '>=', 'contains']);
const selectorBoundary = /[?!<|)]|&&|==|>=/y;
const selectorWordBoundary = /(?:contains|and|or)(?=\s|\(|[!'"]|$)/y;
const attributeName = /[A-Za-z_][A-Za-z0-9_.:-]*/y;
const metaReference = /(name|property|itemprop):([A-Za-z0-9_.:-]+)/y;
const schemaType = /[A-Za-z][A-Za-z0-9_-]*/y;
const schemaField = /@?[A-Za-z_][A-Za-z0-9_-]*/y;
const schemaIndex = /(?:0|[1-9][0-9]*)/y;
const prototypeNames = new Set([...Object.getOwnPropertyNames(Object.prototype), 'prototype']);
const mapField = Map.prototype.get;
const mapSize = Object.getOwnPropertyDescriptor(Map.prototype, 'size').get;

function syntaxError() {
  return new Error('模板表达式语法无效。');
}

function readString(source, start) {
  const quote = source[start];
  let value = '';
  let index = start + 1;
  while (index < source.length) {
    const character = source[index++];
    if (character === quote) {
      if (/[\u0000\uD800-\uDFFF]/u.test(value)) throw new Error('模板字符串含有无效字符。');
      return { value, end: index };
    }
    if (character !== '\\') {
      if (/[\u0000-\u001f\u007f]/u.test(character)) throw syntaxError();
      value += character;
      continue;
    }
    const escape = source[index++];
    if (escape === 'u') {
      const code = source.slice(index, index + 4);
      if (!/^[0-9a-f]{4}$/iu.test(code)) throw syntaxError();
      value += String.fromCharCode(Number.parseInt(code, 16));
      index += 4;
    } else {
      const decoded = escapes.get(escape);
      if (decoded === undefined) throw syntaxError();
      value += decoded;
    }
  }
  throw new Error('模板表达式中的字符串未闭合。');
}

function selectorError() {
  return new Error('模板 CSS 选择器或属性语法无效。');
}

function scanCss(source, start, unquoted) {
  const brackets = [];
  let quote;
  let index = start;
  for (; index < source.length; index++) {
    const character = source[index];
    if (character === '\\') {
      if (index + 1 >= source.length) throw selectorError();
      index++;
      continue;
    }
    if (quote) {
      if (character === quote) quote = undefined;
      continue;
    }
    if (unquoted && brackets.length === 0) {
      selectorBoundary.lastIndex = index;
      if (selectorBoundary.test(source)) break;
      if (/\s/u.test(character)) {
        const whitespaceStart = index;
        while (index < source.length && /\s/u.test(source[index])) index++;
        selectorWordBoundary.lastIndex = index;
        if (selectorWordBoundary.test(source)) return whitespaceStart;
        index--;
        continue;
      }
    }
    if (character === '"' || character === "'") {
      if (!brackets.length) throw selectorError();
      quote = character;
    } else if (character === '(' || character === '[') {
      if (brackets.length >= MAX_DEPTH) throw selectorError();
      brackets.push(character === '(' ? ')' : ']');
    } else if (character === ')' || character === ']') {
      if (brackets.pop() !== character) throw selectorError();
    }
  }
  if (quote || brackets.length) throw selectorError();
  return index;
}

function readSelector(source, start, format) {
  let end = start;
  while (end < source.length && /\s/u.test(source[end])) end++;
  let css;
  if (source[end] === '"' || source[end] === "'") {
    const quoted = readString(source, end);
    css = quoted.value.trim();
    scanCss(css, 0, false);
    end = quoted.end;
    while (end < source.length && /\s/u.test(source[end])) end++;
  } else {
    const cssStart = end;
    end = scanCss(source, cssStart, true);
    css = source.slice(cssStart, end).trim();
  }
  if (!css || css.length > MAX_SELECTOR_LENGTH || /[\u0000-\u0008\u000B\u000E-\u001F\u007F\uD800-\uDFFF]/u.test(css)) throw selectorError();
  const selector = { css, format };
  if (source[end] === '?' && source[end + 1] !== '?') {
    if (format !== 'text') throw selectorError();
    attributeName.lastIndex = end + 1;
    const attribute = attributeName.exec(source)?.[0];
    if (!attribute || attribute.length > MAX_ATTRIBUTE_LENGTH) throw selectorError();
    selector.attribute = attribute;
    end = attributeName.lastIndex;
  }
  return { selector, end };
}

function validMember(name) {
  return typeof name === 'string' && name.length > 0 && name.length <= MAX_SCHEMA_NAME_LENGTH && !prototypeNames.has(name);
}

function metadataError() {
  return new Error('模板元数据名称或路径无效。');
}

function readMeta(source, start) {
  metaReference.lastIndex = start;
  const match = metaReference.exec(source);
  if (!match) throw metadataError();
  const [, attribute, key] = match;
  if (key.length > MAX_META_KEY_LENGTH || key.split(':').some((segment) => !segment)) throw metadataError();
  return { request: { kind: 'meta', attribute, key }, end: metaReference.lastIndex };
}

function readSchema(source, start) {
  let end = start;
  let type;
  if (source[end] === '@') {
    schemaType.lastIndex = end + 1;
    type = schemaType.exec(source)?.[0];
    if (!validMember(type) || source[schemaType.lastIndex] !== ':') throw metadataError();
    end = schemaType.lastIndex + 1;
  }
  const path = [];
  const appendField = () => {
    schemaField.lastIndex = end;
    const name = schemaField.exec(source)?.[0];
    if (!validMember(name)) throw metadataError();
    path.push(name);
    end = schemaField.lastIndex;
  };
  appendField();
  while (source[end] === '.' || source[end] === '[') {
    if (path.length >= MAX_SCHEMA_PATH_LENGTH) throw new Error('模板元数据路径过深。');
    if (source[end++] === '.') {
      appendField();
      continue;
    }
    let member = null;
    if (source[end] === '*') {
      end++;
    } else {
      schemaIndex.lastIndex = end;
      const index = schemaIndex.exec(source)?.[0];
      if (index === undefined || !Number.isSafeInteger(Number(index))) throw metadataError();
      member = Number(index);
      end = schemaIndex.lastIndex;
    }
    if (source[end++] !== ']') throw metadataError();
    path.push(member);
  }
  return { request: { kind: 'schema', ...(type ? { type } : {}), path }, end };
}

function decimal(value) {
  if (value.length > 128) return undefined;
  const text = value.trim();
  if (!/^[+-]?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/iu.test(text)) return undefined;
  const number = Number(text);
  if (!Number.isFinite(number) || (Number.isInteger(number) && !Number.isSafeInteger(number))) return undefined;
  // 拒绝下溢和超出精度的十进制文本，避免不同文本被悄悄比较为相同数字。
  const digits = text.split(/[eE]/u, 1)[0].replace(/[+.\-]/gu, '').replace(/^0+|0+$/gu, '');
  if ((number === 0 && digits) || (digits.length > 15 && /[.eE]/u.test(text))) return undefined;
  return number;
}

function tokenize(source) {
  if (typeof source !== 'string' || source.length > MAX_EXPRESSION_LENGTH) throw new Error('模板表达式超过长度限制。');
  const tokens = [];
  let offset = 0;
  while (offset < source.length) {
    const character = source[offset];
    if (/\s/u.test(character)) {
      offset++;
      continue;
    }
    if (tokens.length >= MAX_TOKENS) throw new Error('模板表达式超过语法项数量限制。');
    if (character === '"' || character === "'") {
      const { value, end } = readString(source, offset);
      tokens.push({ kind: 'string', text: value, value });
      offset = end;
      continue;
    }
    chunk.lastIndex = offset;
    const found = chunk.exec(source);
    if (!found) throw syntaxError();
    const [text, name, number] = found;
    offset = chunk.lastIndex;
    if ((name === 'selector' || name === 'selectorHtml') && source[offset] === ':') {
      const { selector, end } = readSelector(source, offset + 1, name === 'selector' ? 'text' : 'markdown');
      tokens.push({ kind: 'selector', request: selector });
      offset = end;
      continue;
    }
    if ((name === 'meta' || name === 'schema') && source[offset] === ':') {
      const { request, end } = name === 'meta' ? readMeta(source, offset + 1) : readSchema(source, offset + 1);
      tokens.push({ kind: 'metadata', request });
      offset = end;
      continue;
    }
    if (number !== undefined) {
      const value = decimal(number);
      if (value === undefined) throw new Error('模板数字超出可比较范围。');
      tokens.push({ kind: 'number', text, value });
    } else if (name === 'true' || name === 'false') {
      tokens.push({ kind: 'boolean', text, value: name === 'true' });
    } else {
      tokens.push({ kind: name ? 'name' : 'symbol', text });
    }
  }
  return tokens;
}

function valuePresent(result, spend) {
  const { value, boolean, numeric } = result;
  const items = ownValue(result, 'items');
  if (Array.isArray(items)) return items.length > 0;
  const fields = ownValue(result, 'fields');
  if (fields instanceof Map) return mapSize.call(fields) > 0;
  if (boolean !== undefined) return boolean;
  if (numeric) return Number(value) !== 0;
  spend?.(value.length);
  return /\S/u.test(value);
}

function truth(node, values, spend) {
  const result = node.evaluate(values, spend);
  return node.kind === 'predicate' ? result : valuePresent(result, spend);
}

function valueNode(evaluate) {
  return { kind: 'value', evaluate };
}

function predicateNode(evaluate) {
  return { kind: 'predicate', evaluate };
}

function requireValue(node) {
  if (node.kind !== 'value') throw new Error('模板表达式此处需要文本或数字。');
  return node;
}

function textValue(value, variable) {
  return variable === undefined ? { value } : { value, variable };
}

function ownValue(object, name) {
  return object && Object.getOwnPropertyDescriptor(object, name)?.value;
}

function isEvaluated(result) {
  return result && typeof result === 'object' && typeof ownValue(result, 'value') === 'string';
}

function storedValue(values, name) {
  const stored = ownValue(values, name);
  if (typeof stored === 'string') return textValue(stored, name);
  return isEvaluated(stored) ? stored : undefined;
}

function recordMember(result, key) {
  const fields = ownValue(result, 'fields');
  return fields instanceof Map ? mapField.call(fields, key) : undefined;
}

function arrayMember(result, index) {
  if (!Number.isSafeInteger(index) || index < 0) return undefined;
  const items = ownValue(result, 'items');
  return Array.isArray(items) ? ownValue(items, index) : undefined;
}

function compileJoin(args) {
  const delimiter = args[0] ?? ',';
  if (args.length > 1 || typeof delimiter !== 'string') throw new Error('模板 join 筛选器只接受一个文本分隔符。');
  return ({ items, variable }, spend) => {
    if (!Array.isArray(items)) throw new Error('模板 join 筛选器需要数组。');
    let length = Math.max(0, items.length - 1) * delimiter.length;
    const parts = [];
    for (const item of items) {
      length += item.value.length;
      if (length > MAX_JOIN_LENGTH) throw new Error('模板输出过大。');
      spend?.(1 + item.value.length + delimiter.length);
      parts.push(item.value);
    }
    return textValue(parts.join(delimiter), variable);
  };
}

function scalarFilter(apply) {
  return ({ value, variable }, spend) => {
    spend?.(value.length);
    return textValue(apply(value), variable);
  };
}

function compare(operator, left, right, spend) {
  if (operator === 'contains' && Array.isArray(left.items)) {
    return left.items.some((item) => {
      spend?.(1 + item.value.length + right.value.length);
      return item.value === right.value;
    });
  }
  spend?.(left.value.length + right.value.length);
  if (operator === 'contains') return left.value.includes(right.value);
  let a = left.value;
  let b = right.value;
  if (left.numeric || right.numeric) {
    const numericLeft = decimal(a);
    const numericRight = decimal(b);
    if (numericLeft !== undefined && numericRight !== undefined) {
      a = numericLeft;
      b = numericRight;
    }
  }
  switch (operator) {
    case '==': return a === b;
    case '!=': return a !== b;
    case '<': return a < b;
    case '<=': return a <= b;
    case '>': return a > b;
    case '>=': return a >= b;
    default: throw syntaxError();
  }
}

class ExpressionParser {
  constructor(source, variables, compileFilter, conditions, options) {
    this.tokens = tokenize(source);
    this.variables = variables;
    this.compileFilter = compileFilter;
    this.conditions = conditions;
    this.registerSelector = options?.registerSelector;
    this.registerMetadata = options?.registerMetadata;
    this.registerPrompt = conditions ? undefined : options?.registerPrompt;
    this.implicitPrompts = !conditions && options?.implicitPrompts === true;
    this.offset = 0;
  }

  peek() {
    const token = this.tokens[this.offset];
    return token?.kind === 'name' || token?.kind === 'symbol' ? token.text : undefined;
  }

  accept(...choices) {
    if (!choices.includes(this.peek())) return false;
    this.offset++;
    return true;
  }

  expect(symbol) {
    if (!this.accept(symbol)) throw syntaxError();
  }

  parse() {
    const node = this.expression(0);
    if (this.offset !== this.tokens.length) throw syntaxError();
    return node;
  }

  expression(depth) {
    return this.conditions ? this.or(depth) : this.fallback(depth);
  }

  or(depth) {
    const first = this.and(depth);
    if (!this.accept('or', '||')) return first;
    const terms = [first];
    do { terms.push(this.and(depth)); } while (this.accept('or', '||'));
    return predicateNode((values, spend) => terms.some((term) => truth(term, values, spend)));
  }

  and(depth) {
    const first = this.not(depth);
    if (!this.accept('and', '&&')) return first;
    const terms = [first];
    do { terms.push(this.not(depth)); } while (this.accept('and', '&&'));
    return predicateNode((values, spend) => terms.every((term) => truth(term, values, spend)));
  }

  not(depth) {
    let count = 0;
    while (this.accept('not', '!')) count++;
    const node = this.comparison(depth);
    if (!count) return node;
    return predicateNode((values, spend) => (count % 2 === 1) !== truth(node, values, spend));
  }

  comparison(depth) {
    const left = this.fallback(depth);
    const operator = this.peek();
    if (!comparisons.has(operator)) return left;
    this.offset++;
    requireValue(left);
    const right = requireValue(this.fallback(depth));
    return predicateNode((values, spend) => compare(operator, left.evaluate(values, spend), right.evaluate(values, spend), spend));
  }

  fallback(depth) {
    const first = this.pipeline(depth);
    if (!this.accept('??')) return first;
    const choices = [requireValue(first)];
    do { choices.push(requireValue(this.pipeline(depth))); } while (this.accept('??'));
    const last = choices.pop();
    return valueNode((values, spend) => {
      for (const choice of choices) {
        const result = choice.evaluate(values, spend);
        if (valuePresent(result, spend)) return result;
      }
      return last.evaluate(values, spend);
    });
  }

  pipeline(depth) {
    const base = this.memberPath(depth);
    if (!this.accept('|')) return base;
    requireValue(base);
    const filters = [];
    do {
      const name = this.tokens[this.offset++];
      if (name?.kind !== 'name') throw new Error('模板筛选器名称无效。');
      if (name.text === 'prompt') throw new Error('模板 AI 提问只能直接使用带引号的问题。');
      const args = this.filterArgs();
      filters.push(name.text === 'join' ? compileJoin(args) : scalarFilter(this.compileFilter(name.text, args)));
    } while (this.accept('|'));
    return valueNode((values, spend) => {
      let result = base.evaluate(values, spend);
      for (const filter of filters) {
        result = filter(result, spend);
      }
      return result;
    });
  }

  filterArgs() {
    if (!this.accept(':')) return [];
    const tuple = this.accept('(');
    if (tuple && this.accept(')')) return [];
    const argumentsList = [];
    do {
      if (argumentsList.length >= MAX_FILTER_ARGS) throw new Error('模板筛选器参数过多。');
      const token = this.tokens[this.offset++];
      if (!token || !['string', 'number', 'boolean'].includes(token.kind)) throw new Error('模板筛选器参数必须为字面值。');
      argumentsList.push(token.value);
    } while (this.accept(tuple ? ',' : ':'));
    if (tuple) this.expect(')');
    return argumentsList;
  }

  memberPath(depth) {
    const base = this.primary(depth);
    if (this.peek() !== '.' && this.peek() !== '[') return base;
    requireValue(base);
    const steps = [];
    do {
      if (steps.length >= MAX_ACCESS_STEPS) throw new Error('模板成员路径过深。');
      if (this.accept('.')) {
        const token = this.tokens[this.offset++];
        if ((token?.kind !== 'name' && token?.kind !== 'boolean') || !validMember(token.text) || token.text.includes('.')) {
          throw new Error('模板成员名称无效。');
        }
        steps.push((result) => recordMember(result, token.text));
      } else {
        this.expect('[');
        const indexOf = this.index();
        this.expect(']');
        steps.push((result, values) => arrayMember(result, indexOf(values)));
      }
    } while (this.peek() === '.' || this.peek() === '[');
    return valueNode((values, spend) => {
      let result = base.evaluate(values, spend);
      for (const access of steps) {
        spend?.(1);
        result = access(result, values);
        if (!isEvaluated(result)) return { value: '' };
      }
      return result;
    });
  }

  index() {
    const token = this.tokens[this.offset++];
    if (token?.kind === 'number' && Number.isSafeInteger(token.value) && token.value >= 0) {
      return () => token.value;
    }
    if (token?.kind === 'name' && (token.text === 'loop.index0' || token.text === 'loop.index') && this.variables.has(token.text)) {
      return (values) => decimal(storedValue(values, token.text)?.value ?? '');
    }
    throw new Error('模板数组索引须为非负整数或循环索引。');
  }

  prompt(token) {
    if (typeof this.registerPrompt !== 'function') throw new Error('模板 AI 提问只能用于标题或正文的插值。');
    if (token?.kind !== 'string' || token.value.length > MAX_PROMPT_LENGTH || !token.value.trim()) {
      throw new Error('模板 AI 提问需要非空的带引号问题，最多 1,024 个字符。');
    }
    const key = this.registerPrompt(token.value);
    if (typeof key !== 'string' || !key) throw new Error('模板 AI 提问无法注册。');
    return valueNode((values) => textValue(storedValue(values, key)?.value ?? '', '@prompt'));
  }

  primary(depth) {
    if (this.accept('(')) {
      if (depth >= MAX_DEPTH) throw new Error('模板表达式嵌套过深。');
      const node = this.expression(depth + 1);
      this.expect(')');
      return node;
    }
    const token = this.tokens[this.offset++];
    if (!token) throw syntaxError();
    switch (token.kind) {
      case 'string': {
        const filter = this.tokens[this.offset + 1];
        if (this.peek() === '|' && filter?.kind === 'name' && filter.text === 'prompt') {
          this.offset += 2;
          if (this.peek() === ':') throw new Error('模板 AI 提问不能接受筛选器参数。');
          return this.prompt(token);
        }
        // 只有插值开头的字符串可以隐式提问，回退值与括号里的字面值保持普通文本。
        if (this.implicitPrompts && this.offset === 1) return this.prompt(token);
        return valueNode(() => ({ value: token.value }));
      }
      case 'number': return valueNode(() => ({ value: token.text, numeric: true }));
      case 'boolean': return valueNode(() => ({ value: token.text, boolean: token.value }));
      case 'selector':
      case 'metadata': {
        const selector = token.kind === 'selector';
        const register = selector ? this.registerSelector : this.registerMetadata;
        if (typeof register !== 'function') throw new Error(selector ? '此模板位置无法读取网页选择器。' : '此模板位置无法读取网页元数据。');
        const key = register(token.request);
        if (typeof key !== 'string' || !key) throw (selector ? selectorError() : metadataError());
        return valueNode((values) => storedValue(values, key) ?? (selector ? { value: '', items: [] } : { value: '' }));
      }
      case 'name': {
        const variable = token.text;
        if (variable === 'prompt' && this.accept(':')) return this.prompt(this.tokens[this.offset++]);
        if (!this.variables.has(variable)) throw new Error('模板包含未知的变量。');
        return valueNode((values) => storedValue(values, variable) ?? textValue('', variable));
      }
      default: throw syntaxError();
    }
  }
}

export function compileClipValue(source, variables, compileFilter, options) {
  const node = requireValue(new ExpressionParser(source, variables, compileFilter, false, options).parse());
  if (options?.detailed) return node.evaluate;
  return (values, spend) => {
    const { value, variable } = node.evaluate(values, spend);
    return textValue(value, variable);
  };
}

export function compileClipCondition(source, variables, compileFilter, options) {
  const node = new ExpressionParser(source, variables, compileFilter, true, options).parse();
  return (values, spend) => truth(node, values, spend);
}
