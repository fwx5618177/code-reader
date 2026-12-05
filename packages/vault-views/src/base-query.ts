import { isAlias, isMap, isNode, isScalar, isSeq } from 'yaml';
import { normalizeVaultPath } from '@code-reader/reading-formats/vault-path';
import {
  BaseLink, baseEmpty, baseFileTarget, baseText, compareBaseValues, compileBaseExpression, decodeBasePath, equalBaseValues, existingBaseLink,
  type BaseExpression, type BaseRow, type BaseScope,
} from './base-expression.js';
import { checkedYaml, patchYamlMap, patchYamlSequence, propertyMap, readBaseYaml, yamlPatchFormat } from './base-properties.js';

export type { BaseRow } from './base-expression.js';

export type SortDirection = 'ASC' | 'DESC';
export interface BaseSort {
  property: string;
  direction: SortDirection;
}

export interface BaseView {
  type: string;
  name: string;
  index: number;
  columns: string[];
  sort: BaseSort[];
  groupBy?: BaseSort;
  groupOrder?: unknown[];
  limit?: number;
  image?: string;
  imageFit?: string;
  options?: ReadonlyMap<string, unknown>;
  summaries: Map<string, string>;
  filter: BaseExpression;
}

export interface BaseDocument {
  views: BaseView[];
  labels: Map<string, string>;
  formulaNames: string[];
  formulas: Map<string, BaseExpression>;
  summaries: Map<string, BaseExpression>;
  filter: BaseExpression;
}

export const BASE_LAYOUT_ROLES = ['coordinates', 'markerIcon', 'markerColor', 'markerSize', 'title', 'groupBy', 'image'] as const;
export type BaseLayoutRoles = Partial<Record<(typeof BASE_LAYOUT_ROLES)[number], string>>;

/** 布局声明只影响当前求值与显示，写入仍引用原始视图及其索引。 */
export function applyBaseLayout(view: BaseView, type: string, roles?: BaseLayoutRoles): BaseView {
  const options = new Map(view.options);
  for (const name of BASE_LAYOUT_ROLES) {
    if (name === 'groupBy' || name === 'image') continue;
    const property = roles?.[name];
    if (property && !options.has(name)) options.set(name, property);
  }
  const title = options.get('title');
  return {
    ...view,
    type,
    options,
    groupBy: view.groupBy ?? (!options.has('groupBy') && roles?.groupBy
      ? { property: roles.groupBy, direction: 'ASC' } : undefined),
    image: view.image ?? (!options.has('image') ? roles?.image : undefined),
    columns: typeof title === 'string' && title ? [title, ...view.columns.filter((column) => column !== title)] : view.columns,
  };
}

export function withBaseLayout(base: BaseDocument, view: BaseView): BaseDocument {
  if (base.views[view.index] === view) return base;
  return { ...base, views: base.views.map((candidate, index) => index === view.index ? view : candidate) };
}

export interface BaseResultRow {
  row: BaseRow;
  values: ReadonlyMap<string, unknown>;
}

export interface BaseGroup {
  key: unknown;
  rows: BaseResultRow[];
  summary: Map<string, unknown>;
}

export interface BaseResult {
  groups: BaseGroup[];
  availableGroups?: unknown[];
  matched: number;
  shown: number;
  mapCenter?: unknown;
}

export const EMPTY_BASE = 'views:\n  - type: table\n    name: 表格\n    order:\n      - file.name\n';

function namedValues<T>(source: unknown, convert: (value: unknown, key: string) => T | undefined): Map<string, T> {
  const result = new Map<string, T>();
  for (const [name, value] of propertyMap(source)) {
    const parsed = convert(value, name);
    if (parsed !== undefined) result.set(name, parsed);
  }
  return result;
}

function filters(source: unknown, depth = 0): BaseExpression {
  if (source === undefined || source === null || source === '') return () => true;
  if (depth > 64) throw new Error('筛选条件嵌套过深');
  if (typeof source === 'string') return compileBaseExpression(source);
  if (typeof source === 'boolean') return () => source;
  const group = propertyMap(source);
  const pair = [...group.entries()][0];
  if (group.size !== 1 || !pair) throw new Error('筛选组必须包含 and、or 或 not 之一');
  const [kind, raw] = pair;
  if (!Array.isArray(raw)) throw new Error('筛选组的内容必须是列表');
  const checks = raw.map((entry) => filters(entry, depth + 1));
  if (kind === 'and') return (scope) => checks.every((check) => check(scope));
  if (kind === 'or') return (scope) => checks.some((check) => check(scope));
  if (kind === 'not') return (scope) => !checks.some((check) => check(scope));
  throw new Error(`不支持筛选组 ${kind}`);
}

function sortBy(source: unknown): BaseSort | undefined {
  if (source === undefined || source === null) return undefined;
  const data = propertyMap(source);
  const property = data.get('property');
  if (typeof property !== 'string' || !property) throw new Error('排序或分组必须指定属性');
  return { property, direction: baseText(data.get('direction')).toUpperCase() === 'DESC' ? 'DESC' : 'ASC' };
}

function textList(source: unknown): string[] {
  if (source === undefined) return [];
  if (!Array.isArray(source) || source.some((entry) => typeof entry !== 'string')) throw new Error('显示列必须是属性名列表');
  return [...new Set(source)];
}

function parseView(view: unknown, index: number): BaseView {
  const data = propertyMap(view);
  const type = data.get('type');
  const name = data.get('name');
  const order = textList(data.get('order'));
  const rawSort = data.get('sort');
  const limit = Number(data.get('limit'));
  const image = data.get('image');
  const fit = data.get('imageFit');
  const groupOrder = data.get('groupOrder');
  if (rawSort !== undefined && !Array.isArray(rawSort)) throw new Error('排序必须是列表');
  if (groupOrder !== undefined && !Array.isArray(groupOrder)) throw new Error('分组顺序必须是列表');
  return {
    type: typeof type === 'string' ? type : 'table',
    name: typeof name === 'string' && name ? name : `视图 ${index + 1}`,
    index, columns: order.length ? order : ['file.name'],
    sort: (rawSort ?? []).flatMap((entry) => sortBy(entry) ?? []),
    groupBy: sortBy(data.get('groupBy')),
    groupOrder,
    limit: Number.isSafeInteger(limit) && limit > 0 ? limit : undefined,
    image: typeof image === 'string' ? image : undefined,
    imageFit: typeof fit === 'string' ? fit : undefined,
    options: data,
    summaries: namedValues(data.get('summaries'), (value) => typeof value === 'string' ? value : undefined),
    filter: filters(data.get('filters')),
  };
}

function parseNamedExpression(value: unknown, name: string): BaseExpression {
  if (typeof value !== 'string') throw new Error(`「${name}」的表达式必须是文本`);
  try {
    return compileBaseExpression(value);
  } catch (error) {
    throw new Error(`「${name}」：${error instanceof Error ? error.message : String(error)}`);
  }
}

export function parseBase(source: string): BaseDocument {
  const config = propertyMap(readBaseYaml(source));
  const raw = config.get('views');
  if (raw !== undefined && !Array.isArray(raw)) throw new Error('views 必须是列表');
  const views = raw?.length ? raw.map(parseView) : [parseView(new Map([['name', '表格']]), 0)];
  const formulas = namedValues(config.get('formulas'), parseNamedExpression);
  return {
    views,
    labels: namedValues(config.get('properties'), (value) => {
      const label = propertyMap(value).get('displayName');
      return typeof label === 'string' ? label : undefined;
    }),
    formulas,
    formulaNames: [...formulas.keys()],
    summaries: namedValues(config.get('summaries'), parseNamedExpression),
    filter: filters(config.get('filters')),
  };
}

export function notePropertyName(column: string): string | null {
  if (column.startsWith('file.') || column.startsWith('formula.')) return null;
  return column.replace(/^note\./, '') || null;
}

export function baseColumnTitle(base: BaseDocument, column: string): string {
  return base.labels.get(column) ?? base.labels.get(column.replace(/^note\./, '')) ??
    base.labels.get(`note.${column}`) ?? (column === 'file.name' ? '文件' : column.replace(/^(note|formula)\./, ''));
}

function rowProperties(base: BaseDocument, row: BaseRow, source?: BaseRow, resolveFile?: BaseScope['resolveFile']) {
  const cache = new Map<string, unknown>();
  const active = new Set<string>();
  const scope: BaseScope = { row, source, resolveFile, formula: (name) => {
    if (cache.has(name)) return cache.get(name);
    if (active.has(name)) throw new Error(`公式「${name}」循环引用`);
    active.add(name);
    try {
      const value = base.formulas.get(name)?.(scope);
      cache.set(name, value);
      return value;
    } finally {
      active.delete(name);
    }
  } };
  return {
    scope,
    get: (property: string): unknown => {
      if (property.startsWith('file.')) return row.file.get(property.slice(5));
      if (property.startsWith('formula.')) return scope.formula(property.slice(8));
      return row.note.get(notePropertyName(property) ?? '');
    },
  };
}

/** 公式只能沿库内链接读取已加载的文件属性，路径重名时遵循当前目录优先。 */
export function baseFileLookup(rows: readonly BaseRow[]) {
  const key = (path: string) => path.normalize('NFC').replace(/\.(?:md|markdown|mdown|mkd)$/iu, '').toLowerCase();
  const paths = new Map<string, BaseRow[]>();
  const names = new Map<string, BaseRow[]>();
  const add = (index: Map<string, BaseRow[]>, name: string, row: BaseRow) => {
    const entries = index.get(name);
    if (entries) { if (!entries.includes(row)) entries.push(row); }
    else index.set(name, [row]);
  };
  for (const row of rows) {
    const path = baseText(row.file.get('path'));
    if (!path) continue;
    add(paths, key(path), row);
    add(names, key(path.slice(path.lastIndexOf('/') + 1)), row);
    const alias = row.note.get('aliases');
    for (const value of (Array.isArray(alias) ? alias : [alias])) {
      if (typeof value === 'string' && value.trim()) add(names, key(value.trim()), row);
    }
  }
  const one = (matches: readonly BaseRow[] | undefined) => matches?.length === 1 ? matches[0] : undefined;
  return (value: unknown, origin: BaseRow): BaseRow | undefined => {
    if (value instanceof Map) {
      const canonical = baseFileTarget(value);
      return one(paths.get(key(canonical)));
    }
    const path = baseFileTarget(value);
    if (path.startsWith('#')) return origin;
    const target = decodeBasePath(path.split('#', 1)[0]!);
    if (!target || /^(?:[a-z][\w+.-]*:|\/\/)|[\\\u0000-\u001f]/iu.test(target)) return undefined;
    const folder = baseText(origin.file.get('folder'));
    const relative = normalizeVaultPath(folder ? `${folder}/${target}` : target);
    const root = normalizeVaultPath(target);
    return (!target.startsWith('/') && relative ? one(paths.get(key(relative))) : undefined) ??
      (root && !/^\.{1,2}\//u.test(target) ? one(paths.get(key(root))) : undefined) ??
      (!target.includes('/') ? one(names.get(key(target))) : undefined);
  };
}

function summaryValue(base: BaseDocument, label: string, values: unknown[], source?: BaseRow,
  resolveFile?: BaseScope['resolveFile']): unknown {
  const custom = base.summaries.get(label);
  const empty = { id: '', file: new Map(), note: new Map() };
  if (custom) return custom({ row: source ?? empty, source, resolveFile, formula: () => undefined, locals: new Map([['values', values]]) });
  const present = values.filter((value) => !baseEmpty(value));
  if (label === 'Empty') return values.length - present.length;
  if (label === 'Filled') return present.length;
  if (label === 'Unique') return new Set(present.map((value) => `${typeof value}:${baseText(value)}`)).size;
  if (label === 'Checked') return present.filter((value) => value === true).length;
  if (label === 'Unchecked') return present.filter((value) => value === false).length;
  if (label === 'Earliest' || label === 'Latest') {
    const dates = present.filter((value): value is Date => value instanceof Date).sort(compareBaseValues);
    return label === 'Earliest' ? dates[0] : dates[dates.length - 1];
  }
  const numbers = present.filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
  const sum = numbers.reduce((total, value) => total + value, 0);
  if (label === 'Sum') return sum;
  if (label === 'Average') return numbers.length ? sum / numbers.length : null;
  if (label === 'Stddev') return numbers.length ? Math.sqrt(numbers.reduce((total, value) => total + (value - sum / numbers.length) ** 2, 0) / numbers.length) : null;
  if (!['Min', 'Max', 'Range', 'Median'].includes(label)) throw new Error(`不支持汇总方式「${label}」`);
  if (!numbers.length) return null;
  numbers.sort((a, b) => a - b);
  const first = numbers[0]!;
  const last = numbers[numbers.length - 1]!;
  if (label === 'Min') return first;
  if (label === 'Max') return last;
  if (label === 'Range') return last - first;
  const middle = Math.floor(numbers.length / 2);
  return numbers.length % 2 ? numbers[middle] : (numbers[middle - 1]! + numbers[middle]!) / 2;
}

const sameGroup = (left: unknown, right: unknown): boolean => baseEmpty(left) && baseEmpty(right) || equalBaseValues(left, right);
const baseGroupKey = (value: unknown): string => baseEmpty(value) ? '' :
  value instanceof BaseLink ? `${value.type}:${value.target}` : `${typeof value}:${baseText(value)}`;

const searchText = (value: string): string => value.normalize('NFKC').toLowerCase();

function searchBaseValue(value: unknown): string {
  if (Array.isArray(value)) return value.map((entry) => baseText(entry) + ' ' + (existingBaseLink(entry)?.target ?? '')).join(' ');
  return baseText(value) + ' ' + (existingBaseLink(value)?.target ?? '');
}

export function evaluateBaseView(base: BaseDocument, index: number, rows: readonly BaseRow[], source?: BaseRow, search = ''): BaseResult {
  const view = base.views[index] ?? base.views[0]!;
  const terms = searchText(search.trim()).split(/\s+/u).filter(Boolean);
  const ordering = view.groupBy ? [view.groupBy, ...view.sort] : view.sort;
  const optionColumns = ['coordinates', 'latitude', 'longitude', 'markerIcon', 'markerColor', 'markerSize', 'title']
    .flatMap((key) => { const property = view.options?.get(key); return typeof property === 'string' && property ? [property] : []; });
  if (view.type === 'map' && !view.options?.get('coordinates')) optionColumns.push('note.coordinates', 'note.location');
  const columns = new Set([...view.columns, ...view.summaries.keys(), ...(view.image ? [view.image] : []),
    ...ordering.map(({ property }) => property), ...optionColumns]);
  let lookup: ReturnType<typeof baseFileLookup> | undefined;
  const resolve = (origin: BaseRow) => (value: unknown) => (lookup ??= baseFileLookup(rows))(value, origin)?.file;
  const matching: BaseResultRow[] = [];
  const groupProperty = view.groupBy?.property;
  const availableGroups = view.type === 'kanban' && groupProperty ? new Map<string, unknown>() : undefined;
  for (const row of rows) {
    const { get, scope } = rowProperties(base, row, source, resolve(row));
    if (!base.filter(scope) || !view.filter(scope)) continue;
    const values = new Map([...columns].map((property) => [property, get(property)]));
    if (groupProperty) {
      const group = values.get(groupProperty);
      availableGroups?.set(baseGroupKey(group), baseEmpty(group) ? null : group);
      if (view.groupOrder && !view.groupOrder.some((value) => sameGroup(value, group))) continue;
    }
    if (terms.length) {
      const searchable = searchText([baseText(row.file.get('path')), ...view.columns.map((property) => searchBaseValue(values.get(property))),
        ...optionColumns.map((property) => searchBaseValue(values.get(property))),
        groupProperty ? searchBaseValue(values.get(groupProperty)) : ''].join(' '));
      if (!terms.every((term) => searchable.includes(term))) continue;
    }
    matching.push({ row, values });
  }
  matching.sort((a, b) => {
    for (const { property, direction } of ordering) {
      const first = a.values.get(property);
      const second = b.values.get(property);
      if (view.groupBy?.property === property && view.groupOrder) {
        const rank = (value: unknown) => view.groupOrder!.findIndex((key) => sameGroup(key, value));
        const order = rank(first) - rank(second);
        if (order) return order;
      }
      const order = compareBaseValues(first, second);
      if (order) return baseEmpty(first) || baseEmpty(second) ? order : (direction === 'DESC' ? -order : order);
    }
    return compareBaseValues(a.row.file.get('path'), b.row.file.get('path'));
  });
  const shown = matching.slice(0, view.limit);
  const groups = new Map<string, BaseGroup>();
  for (const result of shown) {
    const value = view.groupBy ? result.values.get(view.groupBy.property) : undefined;
    const key = baseGroupKey(value);
    let group = groups.get(key);
    if (!group) {
      group = { key: value, rows: [], summary: new Map() };
      groups.set(key, group);
    }
    group.rows.push(result);
  }
  for (const group of groups.values()) {
    for (const [column, label] of view.summaries) {
      group.summary.set(column, summaryValue(base, label, group.rows.map(({ values }) => values.get(column)), source, source && resolve(source)));
    }
  }
  const center = view.type === 'map' ? view.options?.get('center') : undefined;
  let mapCenter = center;
  if (source && typeof center === 'string' && center.trim()) {
    try { mapCenter = compileBaseExpression(center)(rowProperties(base, source, source, resolve(source)).scope) ?? center; }
    catch { /* 地图中心也接受逗号分隔的坐标原文。 */ }
  }
  return { groups: [...groups.values()], availableGroups: availableGroups && [...availableGroups.values()],
    matched: matching.length, shown: shown.length, mapCenter };
}

function baseCsvCell(value: unknown): string {
  const raw = value instanceof Date && Number.isFinite(value.getTime()) ? value.toISOString() : baseText(value);
  // 在电子表格中保留文本属性的字面值，避免被解释为公式。
  const text = typeof value !== 'number' && /^[\s\uFEFF]*[=+\-@]|^[\t\r\n]/u.test(raw) ? "'" + raw : raw;
  return '"' + text.replaceAll('"', '""') + '"';
}

export function baseResultCsv(base: BaseDocument, view: BaseView, result: BaseResult): string {
  const columns = view.columns.some((column) => ['file.name', 'file.basename', 'file.path'].includes(column))
    ? view.columns : ['file.name', ...view.columns];
  const header = columns.map((column) => baseCsvCell(baseColumnTitle(base, column))).join(',');
  const rows = result.groups.flatMap((group) => group.rows.map(({ row, values }) =>
    columns.map((column) => baseCsvCell(values.get(column) ?? (column === 'file.name' ? row.file.get('name') : undefined))).join(',')));
  return '\uFEFF' + [header, ...rows].join('\r\n') + '\r\n';
}

export function baseCsvFileName(view: BaseView): string {
  const title = view.name.replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/gu, '-').replace(/^[. ]+|[. ]+$/gu, '').slice(0, 70);
  return (title || 'Base') + '.csv';
}

export function downloadBaseCsv(name: string, csv: string): void {
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function setBaseViewProperty(source: string, index: number, key: string | null, value: unknown): string {
  if (!Number.isSafeInteger(index) || index < 0) throw new Error('无效的 Base 视图索引');
  const document = checkedYaml(source);
  const root = document.contents;
  if (!isMap(root) && root !== null && !(isScalar(root) && root.value === null && root.range?.[0] === root.range?.[1])) {
    throw new Error('Base 配置必须是 YAML 映射');
  }
  const map = isMap(root) ? root : null;
  const views = map?.get('views', true);
  const view = isSeq(views) ? views.items[index] : undefined;
  for (const container of [root, views, view]) {
    if (isAlias(container)) throw new Error('此视图由 YAML 别名定义，请在源码中修改');
    if (isNode(container) && (('anchor' in container && container.anchor) || ('tag' in container && container.tag))) {
      throw new Error('此视图包含 YAML 锚点或类型标签，请在源码中修改');
    }
  }
  const hasMerge = (entry: unknown) => isMap(entry) && entry.items.some(({ key }) =>
    isScalar(key) && typeof key.value === 'symbol' && key.source === '<<');
  if ((views === undefined && hasMerge(root)) || hasMerge(view)) {
    throw new Error('此视图由 YAML 别名合并，请在源码中修改');
  }
  if (views !== undefined && !isSeq(views)) throw new Error('views 必须是列表');
  const format = yamlPatchFormat(document.schema, source.includes('\r\n') ? '\r\n' : '\n');
  let output: string;
  if (key !== null && isMap(view)) {
    output = patchYamlMap(source, view, key, value, format);
    if (key === 'groupBy' && view.has('groupOrder')) {
      const previous = view.get('groupBy', true);
      const property = isMap(previous) ? previous.get('property') : undefined;
      const next = value instanceof Map ? value.get('property') : value && typeof value === 'object' && 'property' in value ? value.property : undefined;
      if (property !== next) {
        const nextView = checkedYaml(output).getIn(['views', index], true);
        if (!isMap(nextView)) throw new Error('无法定位 Base 视图');
        output = patchYamlMap(output, nextView, 'groupOrder', undefined, format);
      }
    }
  } else {
    if (key !== null && value === undefined) return source;
    if (key !== null && view != null && !(isScalar(view) && view.value === null)) throw new Error('Base 视图必须是 YAML 映射');
    const count = views?.items.length ?? 0;
    const defaults = { type: 'table', name: '表格', order: ['file.name'] };
    const next = key === null ? value : { ...defaults, [key]: value };
    const fillDefault = index === 1 && count === 0;
    const additions = value === undefined ? [] : fillDefault ? [defaults, next] : [next];
    if (!additions.length && index >= count) return source;
    if (index > count && !fillDefault) throw new Error('无效的 Base 视图索引');
    output = views ? patchYamlSequence(source, views, fillDefault ? 0 : index, additions, format)
      : patchYamlMap(source, map, 'views', additions, format, { emptyAt: document.range?.[1] });
  }
  checkedYaml(output);
  return output;
}

export function addBaseViewFilter(source: string, index: number, expression: string): string {
  compileBaseExpression(expression);
  const config = propertyMap(readBaseYaml(source));
  const views = config.get('views');
  const existing = Array.isArray(views) ? propertyMap(views[index]).get('filters') : undefined;
  return setBaseViewProperty(source, index, 'filters',
    existing !== undefined && existing !== null && existing !== '' ? new Map([['and', [existing, expression]]]) : expression);
}
