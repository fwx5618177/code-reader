import { compileClipCondition, compileClipValue } from './clip-template-expression.js';

const MAX_BLOCK_DEPTH = 24;
const MAX_RENDER_STEPS = 100_000;
const MAX_LOOP_ITERATIONS = 4_096;
const LOOP_FIELDS = ['loop.index', 'loop.index0', 'loop.first', 'loop.last', 'loop.length'];
const LOCAL_NAME = '[A-Za-z][A-Za-z0-9_]{0,63}';
const ASSIGNMENT = new RegExp(`^(${LOCAL_NAME})\\s*=\\s*([\\s\\S]+)$`, 'u');
const ITERATION = new RegExp(`^(${LOCAL_NAME})\\s+in\\s+([\\s\\S]+)$`, 'u');
const RESERVED_NAMES = new Set(['loop', 'true', 'false', 'if', 'else', 'elseif', 'endif', 'set', 'for', 'endfor',
  'in', 'not', 'and', 'or', 'contains', 'selector', 'selectorHtml', 'schema', 'meta']);

function findMarkerEnd(source, start, endMarker) {
  let quote;
  for (let position = start; position < source.length; position += 1) {
    const character = source[position];
    if (character === '\\') {
      position += 1;
    } else if (quote) {
      if (character === quote) quote = undefined;
    } else if (source.startsWith(endMarker, position)) {
      return position;
    } else if (character === '"' || character === "'") {
      quote = character;
    }
  }
  throw new Error('模板含有未闭合的变量或条件标记。');
}

function controlLine(source, start, end, cursor) {
  let lineStart = start;
  while (lineStart > cursor && /[ \t]/u.test(source[lineStart - 1])) lineStart -= 1;
  if (lineStart > 0 && !/[\r\n]/u.test(source[lineStart - 1])) return [start, end];

  let lineEnd = end;
  while (lineEnd < source.length && /[ \t]/u.test(source[lineEnd])) lineEnd += 1;
  if (lineEnd === source.length) return [lineStart, lineEnd];
  if (source.startsWith('\r\n', lineEnd)) return [lineStart, lineEnd + 2];
  if (/[\r\n]/u.test(source[lineEnd])) return [lineStart, lineEnd + 1];
  return [start, end];
}

function countStep(budget) {
  budget.steps -= 1;
  if (budget.steps < 0) throw new Error('模板运行步骤过多，请缩小循环或减少嵌套。');
}

function* renderLoop(loop, values, spend, budget) {
  const { items = [] } = loop.source(values, spend);
  const number = (value) => ({ value: String(value), numeric: true });
  const flag = (value) => ({ value: String(value), boolean: value });
  for (const [index, item] of items.entries()) {
    if (--budget.iterations < 0) throw new Error('模板循环次数过多，请缩小选择器范围。');
    const scope = Object.assign(Object.create(null), values, {
      [loop.name]: item,
      [loop.name + '_index']: number(index),
      'loop.index': number(index + 1),
      'loop.index0': number(index),
      'loop.first': flag(index === 0),
      'loop.last': flag(index === items.length - 1),
      'loop.length': number(items.length),
    });
    yield* renderParts(loop.parts, scope, spend, budget);
  }
}

function* renderParts(parts, values, spend, budget) {
  for (const part of parts) {
    countStep(budget);
    if (part.expression) {
      yield part.expression(values, spend);
    } else if (part.assignment) {
      values[part.assignment.name] = part.assignment.source(values, spend);
    } else if (part.loop) {
      yield* renderLoop(part.loop, values, spend, budget);
    } else if (part.branches) {
      const branch = part.branches.find(({ test }) => !test || test(values, spend));
      if (branch) yield* renderParts(branch.parts, values, spend, budget);
    } else {
      yield part;
    }
  }
}

export function compileClipTemplate(source, variables, compileFilter, expressionOptions) {
  const opener = /\{\{|\{%(?=\s*(?:if|elseif|else|endif|set|for|endfor)\b)/gu;
  const root = [];
  const blocks = [];
  const controlOptions = { registerSelector: expressionOptions?.registerSelector, registerMetadata: expressionOptions?.registerMetadata };
  const detailedOptions = { ...controlOptions, detailed: true };
  let names = new Set(variables);
  let parts = root;
  let cursor = 0;
  for (let marker = opener.exec(source); marker; marker = opener.exec(source)) {
    const expressionStart = marker.index + 2;
    const control = marker[0] === '{%';
    const expressionEnd = findMarkerEnd(source, expressionStart, control ? '%}' : '}}');
    const expression = source.slice(expressionStart, expressionEnd).trim();
    const [start, end] = control
      ? controlLine(source, marker.index, expressionEnd + 2, cursor)
      : [marker.index, expressionEnd + 2];
    if (start > cursor) parts.push({ literal: source.slice(cursor, start) });
    cursor = end;
    opener.lastIndex = cursor;

    if (!control) {
      parts.push({ expression: compileClipValue(expression, names, compileFilter, expressionOptions) });
      continue;
    }

    const command = /^(if|elseif|else|endif|set|for|endfor)(?:\s+([\s\S]+))?$/u.exec(expression);
    if (!command) throw new Error('模板逻辑标记无效。');
    const [, kind, predicate] = command;

    if (kind === 'set' || kind === 'for') {
      const binding = (kind === 'set' ? ASSIGNMENT : ITERATION).exec(predicate ?? '');
      if (!binding || RESERVED_NAMES.has(binding[1])) throw new Error('模板变量赋值或循环声明无效。');
      const [, name, value] = binding;
      const evaluate = compileClipValue(value, names, compileFilter, detailedOptions);
      if (kind === 'set') {
        parts.push({ assignment: { name, source: evaluate } });
        names.add(name);
      } else {
        if (blocks.length >= MAX_BLOCK_DEPTH) throw new Error('模板条件或循环嵌套过深。');
        const loop = { name, source: evaluate, parts: [] };
        blocks.push({ kind, parent: parts, names });
        names = new Set([...names, name, name + '_index', ...LOOP_FIELDS]);
        parts.push({ loop });
        parts = loop.parts;
      }
      continue;
    }

    if (kind === 'if') {
      if (blocks.length >= MAX_BLOCK_DEPTH) throw new Error('模板条件或循环嵌套过深。');
      const branch = { test: compileClipCondition(predicate ?? '', names, compileFilter, controlOptions), parts: [] };
      const branches = [branch];
      blocks.push({ kind, parent: parts, branches });
      parts.push({ branches });
      parts = branch.parts;
      continue;
    }

    const block = blocks.at(-1);
    if (kind === 'endfor') {
      if (predicate || block?.kind !== 'for') throw new Error('模板 endfor 缺少对应的 for 或包含多余文字。');
      blocks.pop();
      names = block.names;
      parts = block.parent;
      continue;
    }
    if (block?.kind !== 'if') throw new Error('模板条件标记缺少对应的 if。');
    if (kind === 'endif') {
      if (predicate) throw new Error('模板 endif 后不能包含表达式。');
      blocks.pop();
      parts = block.parent;
      continue;
    }
    if (!block.branches.at(-1).test) throw new Error('模板 else 必须是条件块的最后一个分支。');
    if (kind === 'else' && predicate) throw new Error('模板 else 后不能包含表达式。');
    const branch = {
      test: kind === 'elseif' ? compileClipCondition(predicate ?? '', names, compileFilter, controlOptions) : undefined,
      parts: [],
    };
    block.branches.push(branch);
    parts = branch.parts;
  }
  if (blocks.length) throw new Error(blocks.at(-1).kind === 'for' ? '模板循环缺少 endfor。' : '模板条件块缺少 endif。');
  if (cursor < source.length) root.push({ literal: source.slice(cursor) });
  return (values, spend) => renderParts(root, Object.assign(Object.create(null), values), spend,
    { iterations: MAX_LOOP_ITERATIONS, steps: MAX_RENDER_STEPS });
}
