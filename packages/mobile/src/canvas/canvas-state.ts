import {
  serializeCanvas, type CanvasDocument, type CanvasNode,
} from '@code-reader/vault-views/canvas-document';
import { zoomCamera, type Camera, type Point } from '@code-reader/vault-views/canvas-layout';

const HISTORY_LIMIT = 64;

export interface CanvasHistory {
  current: string;
  undo: readonly string[];
  redo: readonly string[];
}

export function createCanvasHistory(source: string): CanvasHistory {
  return { current: source, undo: [], redo: [] };
}

export function receiveCanvasSource(history: CanvasHistory, source: string): CanvasHistory {
  return source === history.current ? history : createCanvasHistory(source);
}

export function commitCanvas(history: CanvasHistory, document: CanvasDocument): CanvasHistory {
  const current = serializeCanvas(document, history.current);
  if (current === history.current) return history;
  return { current, undo: [...history.undo.slice(-HISTORY_LIMIT + 1), history.current], redo: [] };
}

export function historyStep(history: CanvasHistory, direction: 'undo' | 'redo'): CanvasHistory {
  const current = history[direction][history[direction].length - 1];
  if (current === undefined) return history;
  const opposite = direction === 'undo' ? 'redo' : 'undo';
  return {
    ...history, current,
    [direction]: history[direction].slice(0, -1),
    [opposite]: [...history[opposite], history.current],
  };
}

export function movableCanvasNodes(nodes: readonly CanvasNode[], node: CanvasNode): ReadonlySet<string> {
  const members = node.type === 'group' ? nodes.filter((card) =>
    card.x >= node.x && card.y >= node.y &&
    card.x + card.width <= node.x + node.width && card.y + card.height <= node.y + node.height) : [node];
  return new Set(members.map(({ id }) => id));
}

export function moveCanvasNodes(document: CanvasDocument, ids: ReadonlySet<string>, delta: Point): CanvasDocument {
  const x = Math.round(delta.x);
  const y = Math.round(delta.y);
  if (!x && !y) return document;
  const nodes = document.nodes.map((node) => ids.has(node.id) ? { ...node, x: node.x + x, y: node.y + y } : node);
  return nodes.every((node) => Number.isSafeInteger(node.x) && Number.isSafeInteger(node.y)) ? { ...document, nodes } : document;
}

export function resizeCanvasNode(document: CanvasDocument, id: string, delta: Point): CanvasDocument {
  const node = document.nodes.find((item) => item.id === id);
  if (!node) return document;
  const width = Math.max(Math.min(116, node.width), node.width + Math.round(delta.x));
  const height = Math.max(Math.min(70, node.height), node.height + Math.round(delta.y));
  if ((!Number.isSafeInteger(width) || !Number.isSafeInteger(height)) || (width === node.width && height === node.height)) return document;
  return { ...document, nodes: document.nodes.map((item) => item.id === id ? { ...item, width, height } : item) };
}

export function pinchCanvas(camera: Camera, from: readonly [Point, Point], to: readonly [Point, Point]): Camera {
  const center = (points: readonly [Point, Point]): Point =>
    ({ x: (points[0].x + points[1].x) / 2, y: (points[0].y + points[1].y) / 2 });
  const distance = (points: readonly [Point, Point]) => Math.hypot(points[0].x - points[1].x, points[0].y - points[1].y);
  const before = center(from);
  const after = center(to);
  const zoomed = zoomCamera(camera, camera.zoom * distance(to) / Math.max(distance(from), 1), before);
  return { ...zoomed, x: zoomed.x + after.x - before.x, y: zoomed.y + after.y - before.y };
}

export function safeCanvasUrl(source: string): string | null {
  try {
    const url = new URL(source);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
  } catch {
    return null;
  }
}
