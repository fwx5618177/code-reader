import { normalizeVaultPath } from '@code-reader/reading-formats/vault-path';
import parseJson from 'core-js-pure/actual/json/parse.js';
import rawJson from 'core-js-pure/actual/json/raw-json.js';
import stringifyJson from 'core-js-pure/actual/json/stringify.js';

export const EMPTY_CANVAS = '{\n  "nodes": [],\n  "edges": []\n}\n';
export type CanvasNodeKind = 'text' | 'file' | 'link' | 'group';
export type CanvasSide = 'top' | 'right' | 'bottom' | 'left';
export const CANVAS_SIDES: readonly CanvasSide[] = ['top', 'right', 'bottom', 'left'];

/** 兼容第三方写入的属性和节点类型，编辑时原样保留其数据。 */
export interface CanvasNode extends Record<string, unknown> {
  id: string;
  type: string;
  x: number;
  y: number;
  width: number;
  height: number;
  color?: string;
  text?: string;
  file?: string;
  subpath?: string;
  url?: string;
  label?: string;
  background?: string;
  backgroundStyle?: string;
}

export interface CanvasEdge extends Record<string, unknown> {
  id: string;
  fromNode: string;
  toNode: string;
  fromSide?: string;
  toSide?: string;
  fromEnd?: string;
  toEnd?: string;
  color?: string;
  label?: string;
}

export interface CanvasDocument extends Record<string, unknown> {
  nodes: CanvasNode[];
  edges: CanvasEdge[];
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function uniqueEntries(value: unknown, label: string): Record<string, unknown>[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(`${label}必须是数组`);
  const ids = new Set<string>();
  return value.map((entry: unknown) => {
    if (!record(entry) || typeof entry.id !== 'string' || !entry.id) throw new Error(`${label}缺少有效 ID`);
    if (ids.has(entry.id)) throw new Error(`${label}含有重复 ID「${entry.id}」`);
    ids.add(entry.id);
    return entry;
  });
}

function optionalStrings(entry: Record<string, unknown>, fields: string[], label: string): void {
  if (fields.some((field) => entry[field] !== undefined && typeof entry[field] !== 'string')) {
    throw new Error(`${label}的字符串属性无效`);
  }
}

/** 坐标允许用指数或小数形式表示整数，扩展字段中的数字则保留字面精度。 */
function canvasCoordinate(value: unknown, rawNumbers: WeakMap<object, string>): number | undefined {
  if (typeof value === 'number') return Number.isSafeInteger(value) ? value : undefined;
  const source = record(value) ? rawNumbers.get(value) : undefined;
  if (!source) return undefined;
  const parsed = Number(source);
  if (!Number.isSafeInteger(parsed)) return undefined;
  const parts = /^-?(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(source);
  if (!parts) return undefined;
  const fraction = parts[2] ?? '';
  const digits = parts[1] + fraction;
  const shift = Number(parts[3] ?? 0) - fraction.length;
  if (shift >= 0 || /^0+$/.test(digits) || (digits.match(/0+$/)?.[0].length ?? 0) >= -shift) return parsed;
  return undefined;
}

export function parseCanvas(source: string): CanvasDocument {
  const rawNumbers = new WeakMap<object, string>();
  const value = parseJson(source.replace(/^\uFEFF/, ''), (_key, entry, context) => {
    if (typeof entry !== 'number') return entry;
    const raw = context?.source;
    if (raw === String(entry) || (!raw && Number.isSafeInteger(entry))) return entry;
    if (!raw) throw new Error('运行环境无法无损读取此画布的数字属性');
    const preserved = rawJson(raw);
    rawNumbers.set(preserved, raw);
    return preserved;
  });
  if (!record(value)) throw new Error('画布文件必须包含一个 JSON 对象');
  const nodes = uniqueEntries(value.nodes, '卡片');
  for (const node of nodes) {
    if (typeof node.type !== 'string') throw new Error('卡片缺少类型');
    const x = canvasCoordinate(node.x, rawNumbers);
    const y = canvasCoordinate(node.y, rawNumbers);
    const width = canvasCoordinate(node.width, rawNumbers);
    const height = canvasCoordinate(node.height, rawNumbers);
    if (x === undefined || y === undefined || width === undefined || height === undefined || width <= 0 || height <= 0) {
      throw new Error('卡片的位置或尺寸无效');
    }
    Object.assign(node, { x, y, width, height });
    optionalStrings(node, ['color', 'text', 'file', 'subpath', 'url', 'label', 'background', 'backgroundStyle'], '卡片');
    if ((node.type === 'text' && typeof node.text !== 'string') ||
        (node.type === 'file' && typeof node.file !== 'string') ||
        (node.type === 'link' && typeof node.url !== 'string')) throw new Error('卡片缺少内容');
  }
  const edges = uniqueEntries(value.edges, '连线');
  for (const edge of edges) {
    if (typeof edge.fromNode !== 'string' || typeof edge.toNode !== 'string') throw new Error('连线缺少起点或终点');
    optionalStrings(edge, ['fromSide', 'toSide', 'fromEnd', 'toEnd', 'color', 'label'], '连线');
  }
  return { ...value, nodes: nodes as CanvasNode[], edges: edges as CanvasEdge[] };
}

export function serializeCanvas(board: CanvasDocument, source: string): string {
  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  const bom = source.startsWith('\uFEFF') ? '\uFEFF' : '';
  return bom + stringifyJson(board, null, 2).split('\n').join(eol) + eol;
}

export function removeNode(board: CanvasDocument, id: string): CanvasDocument {
  return {
    ...board,
    nodes: board.nodes.filter((node) => node.id !== id),
    edges: board.edges.filter((edge) => edge.fromNode !== id && edge.toNode !== id),
  };
}

/** 导入或导出处理路径变化时保留卡片的标题、块定位和未知属性。 */
export function rewriteCanvasFilePaths(source: string, resolve: (path: string) => string | undefined): string {
  let board: CanvasDocument;
  try {
    board = parseCanvas(source);
  } catch {
    return source;
  }
  let changed = false;
  const nodes = board.nodes.map((node) => {
    const field = node.type === 'file' ? 'file' : node.type === 'group' ? 'background' : null;
    if (!field) return node;
    const path = node[field];
    const next = path && resolve(path);
    if (!next || next === path) return node;
    changed = true;
    return { ...node, [field]: next };
  });
  return changed ? serializeCanvas({ ...board, nodes }, source) : source;
}

export function canvasFilePath(path: string): string | null {
  if (!path || path.startsWith('//') || /^[a-z][\w+.-]*:\/\/|^[a-z]:\/|[\\\u0000]/i.test(path)) return null;
  return normalizeVaultPath(path) || null;
}
