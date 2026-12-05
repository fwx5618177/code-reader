import { CANVAS_SIDES, type CanvasDocument, type CanvasEdge, type CanvasNode, type CanvasSide } from './canvas-document.js';

export interface Point { x: number; y: number }
export interface Camera extends Point { zoom: number }
export interface Viewport { width: number; height: number }
export interface EdgeCurve {
  edge: CanvasEdge;
  start: Point;
  startControl: Point;
  endControl: Point;
  end: Point;
}

export const INITIAL_CAMERA: Camera = { x: 48, y: 48, zoom: 1 };
export const MIN_ZOOM = 0.08;
export const MAX_ZOOM = 3;

export const SIDE_LABELS: Record<CanvasSide, string> = { top: '上', right: '右', bottom: '下', left: '左' };
const NORMAL: Record<CanvasSide, Point> = {
  top: { x: 0, y: -1 }, right: { x: 1, y: 0 }, bottom: { x: 0, y: 1 }, left: { x: -1, y: 0 },
};
const PALETTE: Record<string, string> = {
  '1': '#e97573', '2': '#eb9d65', '3': '#d8b64d', '4': '#65b98c', '5': '#56b4be', '6': '#a68bee',
};

export function canvasColor(value: string | undefined): string | undefined {
  if (!value) return undefined;
  return /^#(?:[\da-f]{3}|[\da-f]{6})$/i.test(value) ? value : PALETTE[value];
}

export function zoomCamera(camera: Camera, zoom: number, center: Point): Camera {
  const next = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, zoom));
  const ratio = next / camera.zoom;
  return { zoom: next, x: center.x - (center.x - camera.x) * ratio, y: center.y - (center.y - camera.y) * ratio };
}

export function fitCanvas(nodes: readonly CanvasNode[], viewport: Viewport): Camera {
  if (!nodes.length || viewport.width <= 0 || viewport.height <= 0) return INITIAL_CAMERA;
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const node of nodes) {
    left = Math.min(left, node.x);
    top = Math.min(top, node.y);
    right = Math.max(right, node.x + node.width);
    bottom = Math.max(bottom, node.y + node.height);
  }
  const zoom = Math.max(MIN_ZOOM, Math.min(1, (viewport.width - 72) / (right - left), (viewport.height - 72) / (bottom - top)));
  return {
    zoom,
    x: (viewport.width - (right + left) * zoom) / 2,
    y: (viewport.height - (top + bottom) * zoom) / 2,
  };
}

function validSide(value: string | undefined): value is CanvasSide {
  return CANVAS_SIDES.some((side) => side === value);
}

export function facingSides(from: CanvasNode, to: CanvasNode): { fromSide: CanvasSide; toSide: CanvasSide } {
  const dx = to.x + to.width / 2 - from.x - from.width / 2;
  const dy = to.y + to.height / 2 - from.y - from.height / 2;
  if (Math.abs(dx) >= Math.abs(dy)) return dx >= 0 ? { fromSide: 'right', toSide: 'left' } : { fromSide: 'left', toSide: 'right' };
  return dy >= 0 ? { fromSide: 'bottom', toSide: 'top' } : { fromSide: 'top', toSide: 'bottom' };
}

function anchor(node: CanvasNode, side: CanvasSide): Point {
  const direction = NORMAL[side];
  return { x: node.x + node.width * (1 + direction.x) / 2, y: node.y + node.height * (1 + direction.y) / 2 };
}

export function edgeCurves(board: CanvasDocument): EdgeCurve[] {
  const nodes = new Map(board.nodes.map((node) => [node.id, node]));
  return board.edges.flatMap((edge) => {
    const from = nodes.get(edge.fromNode);
    const to = nodes.get(edge.toNode);
    if (!from || !to) return [];
    const defaults = facingSides(from, to);
    const fromSide = validSide(edge.fromSide) ? edge.fromSide : defaults.fromSide;
    const toSide = validSide(edge.toSide) ? edge.toSide : defaults.toSide;
    const start = anchor(from, fromSide);
    const end = anchor(to, toSide);
    const span = Math.max(36, Math.min(240, Math.hypot(end.x - start.x, end.y - start.y) / 3));
    const control = (point: Point, side: CanvasSide): Point => ({
      x: point.x + NORMAL[side].x * span, y: point.y + NORMAL[side].y * span,
    });
    return [{ edge, start, startControl: control(start, fromSide), end, endControl: control(end, toSide) }];
  });
}

export function pointOnCurve(curve: EdgeCurve, t: number): Point {
  const s = 1 - t;
  const weights = [s ** 3, 3 * s * s * t, 3 * s * t * t, t ** 3];
  const points = [curve.start, curve.startControl, curve.endControl, curve.end];
  return points.reduce((sum, point, index) => ({
    x: sum.x + point.x * weights[index]!, y: sum.y + point.y * weights[index]!,
  }), { x: 0, y: 0 });
}

/** 按屏幕距离选择曲线，缩放后仍可用相同的点击范围。 */
export function clippedEdgeAt(curves: readonly EdgeCurve[], position: Point, camera: Camera): string | undefined {
  const x = (position.x - camera.x) / camera.zoom;
  const y = (position.y - camera.y) / camera.zoom;
  let bestDistance = 9 / camera.zoom;
  let best: string | undefined;
  for (const curve of curves) {
    let start = curve.start;
    for (let step = 1; step <= 24; step++) {
      const end = pointOnCurve(curve, step / 24);
      const dx = end.x - start.x;
      const dy = end.y - start.y;
      const projection = ((x - start.x) * dx + (y - start.y) * dy) / (dx * dx + dy * dy || 1);
      const t = Math.max(0, Math.min(1, projection));
      const distance = Math.hypot(x - start.x - t * dx, y - start.y - t * dy);
      if (distance < bestDistance) {
        bestDistance = distance;
        best = curve.edge.id;
      }
      start = end;
    }
  }
  return best;
}
