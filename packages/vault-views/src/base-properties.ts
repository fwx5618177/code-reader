import { isAlias, isMap, isNode, isScalar, isSeq, parseDocument, stringify, visit, type Node, type Pair, type Schema, type YAMLMap, type YAMLSeq } from 'yaml';
import { locateFrontmatter } from './markdown-frontmatter.js';
import { equalBaseValues } from './base-expression.js';

export type BaseProperties = ReadonlyMap<string, unknown>;

const yamlOptions = { intAsBigInt: true, keepSourceTokens: true };
const printOptions = {
  collectionStyle: 'flow', lineWidth: 0, defaultStringType: 'QUOTE_DOUBLE', doubleQuotedMinMultiLineLength: Infinity,
} as const;
const decodeOptions = { mapAsMap: true, maxAliasCount: 48, reviver: (_key: unknown, value: unknown) => {
  if (typeof value !== 'bigint') return value;
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : value;
} };

export function checkedYaml(source: string) {
  const document = parseDocument(source, yamlOptions);
  const error = document.errors[0];
  if (error) throw new Error(error.message);
  return document;
}

export function readBaseYaml(source: string): unknown {
  return checkedYaml(source).toJS(decodeOptions);
}

export function readBaseProperties(markdown: string): BaseProperties {
  const bounds = locateFrontmatter(markdown);
  return bounds ? propertyMap(readBaseYaml(markdown.slice(bounds.yamlStart, bounds.yamlEnd))) : new Map();
}

export interface LocatedProperty {
  name: string;
  value: unknown;
  key: { from: number; to: number };
  source?: { from: number; to: number };
  items?: Array<{ from: number; to: number } | undefined>;
}

/** 使用 YAML 语法树提供属性、值与列表项在原文中的位置。 */
export function readLocatedProperties(markdown: string): LocatedProperty[] {
  const bounds = locateFrontmatter(markdown);
  if (!bounds) return [];
  const { yamlStart, yamlEnd } = bounds;
  const document = checkedYaml(markdown.slice(yamlStart, yamlEnd));
  const values = document.toJS(decodeOptions);
  const map = document.contents;
  if (!isMap(map) || !(values instanceof Map)) return [];
  const position = (node: unknown) => isNode(node) && node.range
    ? { from: yamlStart + node.range[0], to: yamlStart + node.range[1] } : undefined;
  return map.items.flatMap(({ key, value }) => {
    if (!isScalar(key) || typeof key.value !== 'string') return [];
    const at = position(key);
    if (!at) return [];
    return [{
      name: key.value, value: values.get(key.value), key: at, source: position(value),
      items: isSeq(value) ? value.items.map(position) : undefined,
    }];
  });
}

export function propertyMap(input: unknown): Map<string, unknown> {
  if (input === null || input === undefined) return new Map();
  if (!(input instanceof Map) || [...input.keys()].some((key) => typeof key !== 'string')) {
    throw new Error('YAML 属性必须是以文本为键的映射');
  }
  return input;
}

export function parseBasePropertyValue(input: string): unknown {
  return checkedYaml(input).toJS({ ...decodeOptions, maxAliasCount: 0 });
}

export function formatBasePropertyInput(value: unknown): string {
  return value === undefined ? '' : stringify(value, printOptions).trimEnd();
}

function ensureEditableYaml(node: Node, allowAlias: boolean): void {
  visit(node, {
    Node(_key, item) {
      if (!allowAlias && isAlias(item)) throw new Error('此设置包含 YAML 别名，请在源码中修改');
      if (('anchor' in item && item.anchor) || ('tag' in item && item.tag)) {
        throw new Error('此属性包含 YAML 锚点或类型标签，请在笔记源码中修改');
      }
    },
  });
}

function afterLine(source: string, offset: number): number {
  if (!offset || source[offset - 1] === '\n') return offset;
  const next = source.indexOf('\n', offset);
  return next === -1 ? source.length : next + 1;
}

function entryText(key: string, value: unknown, schema?: Schema): string {
  return stringify({ [key]: value }, { schema, lineWidth: 0 });
}

function inlineValue(value: unknown, flow: boolean, schema: Schema): string {
  const quoted = { ...printOptions, schema };
  if (flow) return stringify(value, quoted).trimEnd();
  const output = stringify(value, { ...quoted, defaultStringType: 'PLAIN' }).trimEnd();
  if (!/[\r\n]/.test(output)) return output;
  return typeof value === 'string' ? JSON.stringify(value) : stringify(value, quoted).trimEnd();
}

function commaInGap(source: string, start: number, end: number): number {
  for (let index = start; index < end; index++) {
    if (source[index] === ',') return index;
    if (source[index] === '#') {
      const newline = source.indexOf('\n', index);
      if (newline === -1) return -1;
      index = newline;
    }
  }
  return -1;
}

function flowValueEnd(pair: Pair | undefined): number | undefined {
  const node = pair?.value;
  if (isNode(node) && node.range) return node.range[1];
  const key = pair?.key;
  return isNode(key) ? key.range?.[1] : undefined;
}

function flowKeyStart(pair: Pair | undefined): number | undefined {
  const key = pair?.key;
  return isNode(key) ? key.range?.[0] : undefined;
}

function insertFlow(yaml: string, last: number | undefined, closing: number, text: string): string {
  const separator = last !== undefined && commaInGap(yaml, last, closing) === -1 ? ', ' : '';
  return yaml.slice(0, closing) + separator + text + yaml.slice(closing);
}

function removeFlow(yaml: string, start: number, end: number, previous: number | undefined, next: number): string {
  const after = commaInGap(yaml, end, next);
  const comma = after !== -1 ? after : previous === undefined ? -1 : commaInGap(yaml, previous, start);
  if (comma >= end) return yaml.slice(0, start) + yaml.slice(end, comma) + yaml.slice(comma + 1);
  if (comma < 0) return yaml.slice(0, start) + yaml.slice(end);
  return yaml.slice(0, comma) + yaml.slice(comma + 1, start) + yaml.slice(end);
}

function changeFlowMap(yaml: string, items: readonly Pair[], closing: number, key: string, pair: Pair | undefined, value: unknown, schema: Schema): string {
  if (!pair) {
    return insertFlow(yaml, flowValueEnd(items[items.length - 1]), closing, inlineValue(key, true, schema) + ': ' + inlineValue(value, true, schema));
  }
  const index = items.indexOf(pair);
  const start = flowKeyStart(pair);
  const end = flowValueEnd(pair);
  if (start === undefined || end === undefined) throw new Error('无法定位此属性在 YAML 映射中的位置');
  return removeFlow(yaml, start, end, flowValueEnd(items[index - 1]), flowKeyStart(items[index + 1]) ?? closing);
}

const lineStart = (yaml: string, offset: number): number => offset === 0 ? 0 : yaml.lastIndexOf('\n', offset - 1) + 1;

function lineIndent(yaml: string, offset: number): string {
  const leading = /^\uFEFF?( *)(- +)?/.exec(yaml.slice(lineStart(yaml, offset), offset));
  return ' '.repeat((leading?.[1]?.length ?? 0) + (leading?.[2]?.length ?? 0));
}

function insertBlock(yaml: string, position: number, text: string, indent: string, eol: string): string {
  const newline = position > 0 && yaml[position - 1] !== '\n' && yaml.slice(0, position) !== '\uFEFF' ? eol : '';
  const lines = text.replace(/\n$/, '').split('\n').map((line) => line ? indent + line : line).join(eol);
  return yaml.slice(0, position) + newline + lines + eol + yaml.slice(position);
}

interface YamlFormat { eol: string; schema: Schema }

export function yamlPatchFormat(schema: Schema, eol: string): YamlFormat {
  // YAML 1.1 会把新增的 JavaScript Map 标记成有序映射，普通属性仍需以映射写出。
  const format = schema.clone();
  format.tags = format.tags.filter(({ tag }) => tag !== 'tag:yaml.org,2002:omap');
  return { schema: format, eol };
}

function replaceYamlValue(yaml: string, node: Node, value: unknown, flow: boolean, format: YamlFormat, keyStart?: number): string {
  if (!node.range) throw new Error('无法定位此属性在 YAML 中的范围');
  const [start, end] = node.range;
  const output = inlineValue(value, flow, format.schema);
  const newline = end > start && yaml[end - 1] === '\n' ? format.eol : '';
  const anchor = lineStart(yaml, start);
  const before = start === end && /[:-]/.test(yaml[start - 1] ?? '') ? ' '
    : keyStart !== undefined && /^ *$/.test(yaml.slice(anchor, start))
      && start - anchor <= lineIndent(yaml, keyStart).length ? '  ' : '';
  const blockComment = isScalar(node) && (node.type === 'BLOCK_LITERAL' || node.type === 'BLOCK_FOLDED')
    ? yaml.slice(start, afterLine(yaml, start)).match(/[ \t]+#[^\r\n]*/)?.[0] ?? '' : '';
  const after = start === end && yaml[start] === '#' ? ' ' : blockComment;
  return yaml.slice(0, start) + before + output + after + newline + yaml.slice(end);
}

/** 只增删或改写指定映射项，保留映射中其余原始字节。 */
export function patchYamlMap(yaml: string, map: YAMLMap | null, key: string, value: unknown, format: YamlFormat,
  { emptyAt = yaml.length, allowAlias = false } = {}): string {
  const { eol, schema } = format;
  const pair = map?.items.find(({ key: entry }) => isScalar(entry) && entry.value === key);
  const node = pair?.value;
  if (isNode(node)) ensureEditableYaml(node, allowAlias);
  if (value === undefined && isNode(pair?.key)) ensureEditableYaml(pair.key, allowAlias);
  if (!pair && value === undefined) return yaml;
  if (map?.flow && (!pair || value === undefined)) {
    if (!map.range) throw new Error('无法定位 YAML 映射');
    return changeFlowMap(yaml, map.items, map.range[1] - 1, key, pair, value, schema);
  }
  if (!pair) {
    const first = flowKeyStart(map?.items[0]);
    return insertBlock(yaml, map?.range?.[1] ?? emptyAt, entryText(key, value, schema), first === undefined ? '' : lineIndent(yaml, first), eol);
  }
  const keyStart = flowKeyStart(pair);
  if (value === undefined && isScalar(pair.key) && pair.key.range) {
    const start = lineStart(yaml, pair.key.range[0]);
    const dash = /^ *- +$/.test(yaml.slice(start, pair.key.range[0]));
    const prefix = dash ? yaml.slice(0, pair.key.range[0]).trimEnd() + (map?.items.length === 1 ? ' {}' : '') + eol : yaml.slice(0, start);
    return prefix + yaml.slice(afterLine(yaml, isNode(node) && node.range ? node.range[1] : pair.key.range[1]));
  }
  if (isNode(node)) return replaceYamlValue(yaml, node, value, !!map?.flow, format, keyStart);
  const keyEnd = flowValueEnd(pair);
  if (map?.flow && keyEnd !== undefined) return yaml.slice(0, keyEnd) + ': ' + inlineValue(value, true, schema) + yaml.slice(keyEnd);
  throw new Error('无法定位此属性在笔记中的范围');
}

/** 追加序列项，或局部替换、移除一个已有项。 */
export function patchYamlSequence(yaml: string, sequence: YAMLSeq, index: number, additions: readonly unknown[], format: YamlFormat): string {
  const { eol, schema } = format;
  if (!sequence.range) throw new Error('无法定位 YAML 序列');
  const node = sequence.items[index];
  if (isNode(node) && node.range) {
    ensureEditableYaml(node, false);
    if (additions.length) return replaceYamlValue(yaml, node, additions[0], !!sequence.flow, format);
    const [start, end] = node.range;
    if (sequence.flow) {
      const previous = sequence.items[index - 1];
      const next = sequence.items[index + 1];
      return removeFlow(yaml, start, end, isNode(previous) ? previous.range?.[1] : undefined,
        (isNode(next) ? next.range?.[0] : undefined) ?? sequence.range[1] - 1);
    }
    const token = sequence.srcToken;
    const dash = token?.type === 'block-seq' && token.items[index]?.start.find((entry) => entry.type === 'seq-item-ind');
    if (!dash) throw new Error('无法定位 YAML 序列项');
    const itemStart = lineStart(yaml, dash.offset);
    const empty = sequence.items.length === 1 ? lineIndent(yaml, dash.offset) + '[]' + eol : '';
    return yaml.slice(0, itemStart) + empty + yaml.slice(afterLine(yaml, end));
  }
  if (index !== sequence.items.length) throw new Error('无法定位 YAML 序列项');
  if (!additions.length) return yaml;
  if (sequence.flow) {
    const previous = sequence.items[index - 1];
    return insertFlow(yaml, isNode(previous) ? previous.range?.[1] : undefined, sequence.range[1] - 1,
      additions.map((value) => inlineValue(value, true, schema)).join(', '));
  }
  return insertBlock(yaml, sequence.range[1], stringify(additions, { schema, lineWidth: 0 }), lineIndent(yaml, sequence.range[0]), eol);
}

/** 用 YAML 节点位置改写单一顶层属性，保留注释、周边属性与正文原始字节。 */
export function writeBaseProperty(markdown: string, key: string, value: unknown): string {
  if (!key.trim()) throw new Error('属性名不能为空');
  const bounds = locateFrontmatter(markdown);
  if (!bounds) {
    if (/^\uFEFF?---[ \t]*(?:\r?\n|$)/.test(markdown)) throw new Error('笔记的 YAML 头部未闭合');
    if (value === undefined) return markdown;
    const eol = markdown.includes('\r\n') ? '\r\n' : '\n';
    const bom = markdown.startsWith('\uFEFF') ? '\uFEFF' : '';
    return bom + `---${eol}${entryText(key, value).replace(/\n/g, eol)}---${eol}` + markdown.slice(bom.length);
  }

  const yaml = markdown.slice(bounds.yamlStart, bounds.yamlEnd);
  const document = checkedYaml(yaml);
  if (document.contents !== null && !isMap(document.contents)) throw new Error('笔记的 YAML 头部不是属性映射');
  const previous = propertyMap(document.toJS(decodeOptions));
  const former = previous.get(key);
  if (value === undefined ? !previous.has(key) : previous.has(key) && equalBaseValues(former, value)) return markdown;
  const format = yamlPatchFormat(document.schema, bounds.eol);
  const node = document.contents?.items.find(({ key: entry }) => isScalar(entry) && entry.value === key)?.value;
  // 仅追加列表项时保留原有元素的写法与注释。
  const next = isSeq(node) && Array.isArray(former) && Array.isArray(value) && value.length > former.length
    && former.every((item, index) => equalBaseValues(item, value[index]))
    ? patchYamlSequence(yaml, node, node.items.length, value.slice(former.length), format)
    : patchYamlMap(yaml, document.contents, key, value, format, { allowAlias: true });
  const changed = propertyMap(readBaseYaml(next));
  if (value === undefined ? changed.has(key) : !changed.has(key) || !equalBaseValues(changed.get(key), value)) {
    throw new Error('无法按原值写入此 YAML 属性');
  }
  previous.delete(key);
  changed.delete(key);
  if (!equalBaseValues(previous, changed)) throw new Error('修改会影响其他 YAML 属性，请从笔记源码调整');
  return markdown.slice(0, bounds.yamlStart) + next + markdown.slice(bounds.yamlEnd);
}
