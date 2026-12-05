import type { GraphData, GraphNode } from './vault-link-index';
import { appearanceEvent } from '../appearance';

interface Point { x: number; y: number }
type NodeType = GraphNode['type'];
const nodeColors: Record<NodeType, string> = {
  note: '--accent', canvas: '--graph-canvas', base: '--graph-base', attachment: '--muted', unresolved: '--warning',
};

export class GraphViewport {
  private context: CanvasRenderingContext2D;
  private readonly resize: ResizeObserver;
  private readonly pointers = new Map<number, Point>();
  private down: Point | null = null;
  private frame = 0;
  private width = 0;
  private height = 0;
  private dpr = 1;
  private scale = 1;
  private origin: Point = { x: 0, y: 0 };
  private autoFit = true;
  private coordinates: Float32Array | null = null;
  private readonly edges: [number, number][];
  private readonly indices: Map<string, number>;
  private selected: string | undefined;
  private focusId: string | undefined;
  private matches: ReadonlySet<string> | null = null;
  private colors = new Map<string, string>();

  constructor(private readonly canvas: HTMLCanvasElement, private readonly data: GraphData,
    private readonly pick: (id: string | undefined) => void) {
    const context = canvas.getContext('2d');
    if (!context) throw new Error('当前设备无法绘制图谱');
    this.context = context;
    this.indices = new Map(data.nodes.map(({ id }, index) => [id, index]));
    this.edges = data.edges.map(({ source, target }) => [this.indices.get(source)!, this.indices.get(target)!]);
    this.resize = new ResizeObserver(this.fitSize);
    this.resize.observe(canvas);
    this.readTheme();
    this.fitSize();
    window.addEventListener(appearanceEvent, this.readTheme);
    canvas.addEventListener('pointerdown', this.pointerDown);
    canvas.addEventListener('pointermove', this.pointerMove);
    canvas.addEventListener('pointerup', this.pointerUp);
    canvas.addEventListener('pointercancel', this.cancelPointer);
    canvas.addEventListener('lostpointercapture', this.cancelPointer);
    canvas.addEventListener('wheel', this.wheel, { passive: false });
  }

  destroy() {
    cancelAnimationFrame(this.frame);
    this.resize.disconnect();
    window.removeEventListener(appearanceEvent, this.readTheme);
    this.canvas.removeEventListener('pointerdown', this.pointerDown);
    this.canvas.removeEventListener('pointermove', this.pointerMove);
    this.canvas.removeEventListener('pointerup', this.pointerUp);
    this.canvas.removeEventListener('pointercancel', this.cancelPointer);
    this.canvas.removeEventListener('lostpointercapture', this.cancelPointer);
    this.canvas.removeEventListener('wheel', this.wheel);
  }

  update(coordinates: Float32Array) {
    this.coordinates = coordinates;
    if (this.autoFit) this.fit();
    this.redraw();
  }

  highlight(selected: string | undefined, focus: string | undefined, matches: ReadonlySet<string> | null) {
    this.selected = selected;
    this.focusId = focus;
    this.matches = matches;
    this.redraw();
  }

  center(id: string) {
    const index = this.indices.get(id);
    if (index === undefined || !this.coordinates) return;
    const point = this.at(index);
    this.autoFit = false;
    this.scale = Math.max(1, this.scale);
    this.origin = { x: this.width / 2 - point.x * this.scale, y: this.height / 2 - point.y * this.scale };
    this.redraw();
  }

  fit = () => {
    this.autoFit = true;
    const coords = this.coordinates;
    if (!coords?.length) return;
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (let i = 0; i < coords.length; i += 2) {
      const x = coords[i]!, y = coords[i + 1]!;
      x0 = Math.min(x0, x); x1 = Math.max(x1, x);
      y0 = Math.min(y0, y); y1 = Math.max(y1, y);
    }
    this.scale = Math.min(2.4, (this.width - 40) / Math.max(1, x1 - x0), (this.height - 40) / Math.max(1, y1 - y0));
    this.scale = Math.max(0.005, this.scale);
    this.origin = { x: this.width / 2 - (x0 + x1) / 2 * this.scale, y: this.height / 2 - (y0 + y1) / 2 * this.scale };
    this.redraw();
  };

  zoom(factor: number) {
    this.zoomAt(factor, { x: this.width / 2, y: this.height / 2 });
  }

  private zoomAt(factor: number, at: Point, after = at) {
    this.autoFit = false;
    const next = Math.max(0.005, Math.min(this.scale * factor, 12));
    const ratio = next / this.scale;
    this.origin = { x: after.x - (at.x - this.origin.x) * ratio, y: after.y - (at.y - this.origin.y) * ratio };
    this.scale = next;
    this.redraw();
  }

  private at(index: number): Point {
    return { x: this.coordinates![2 * index]!, y: this.coordinates![2 * index + 1]! };
  }

  private project(index: number): Point {
    const { x, y } = this.at(index);
    return { x: this.origin.x + x * this.scale, y: this.origin.y + y * this.scale };
  }

  private fitSize = () => {
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) return;
    const oldWidth = this.width, oldHeight = this.height;
    this.width = rect.width;
    this.height = rect.height;
    this.dpr = Math.min(devicePixelRatio || 1, 2);
    this.canvas.width = Math.round(this.width * this.dpr);
    this.canvas.height = Math.round(this.height * this.dpr);
    this.context.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    if (this.autoFit) this.fit();
    else {
      this.origin.x += (this.width - oldWidth) / 2;
      this.origin.y += (this.height - oldHeight) / 2;
    }
    this.redraw();
  };

  private readTheme = () => {
    const style = getComputedStyle(this.canvas);
    for (const name of [...Object.values(nodeColors), '--text', '--surface', '--graph-edge', '--line']) {
      this.colors.set(name, style.getPropertyValue(name).trim());
    }
    this.redraw();
  };

  private redraw() {
    if (this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      this.paint();
    });
  }

  private paint() {
    const ctx = this.context;
    const { width, height } = this;
    ctx.clearRect(0, 0, width, height);
    if (!this.coordinates) return;
    const points = this.data.nodes.map((_, index) => this.project(index));
    ctx.beginPath();
    ctx.strokeStyle = this.colors.get('--graph-edge')!;
    ctx.lineWidth = 0.85;
    for (const [a, b] of this.edges) {
      const p = points[a]!, q = points[b]!;
      if (Math.max(p.x, q.x) < 0 || Math.min(p.x, q.x) > width || Math.max(p.y, q.y) < 0 || Math.min(p.y, q.y) > height) continue;
      ctx.moveTo(p.x, p.y);
      ctx.lineTo(q.x, q.y);
    }
    ctx.stroke();
    const labels: { node: GraphNode; point: Point; radius: number; emphasized: boolean }[] = [];
    for (const [i, node] of this.data.nodes.entries()) {
      const point = points[i]!;
      if (point.x < -18 || point.x > width + 18 || point.y < -18 || point.y > height + 18) continue;
      const emphasized = node.id === this.selected || node.id === this.focusId;
      const match = this.matches?.has(node.id);
      const radius = this.radius(node, emphasized);
      ctx.globalAlpha = this.matches && !match && !emphasized ? 0.24 : 1;
      ctx.fillStyle = this.colors.get(nodeColors[node.type])!;
      ctx.beginPath();
      ctx.arc(point.x, point.y, radius, 0, Math.PI * 2);
      if (node.type === 'unresolved') {
        ctx.strokeStyle = ctx.fillStyle;
        ctx.lineWidth = 1.5;
        ctx.stroke();
      } else ctx.fill();
      if (emphasized) {
        ctx.beginPath();
        ctx.arc(point.x, point.y, radius + 4, 0, Math.PI * 2);
        ctx.strokeStyle = this.colors.get('--text')!;
        ctx.lineWidth = 1.5;
        ctx.stroke();
      }
      if (emphasized || match || (!this.matches && (this.scale >= 0.75 || points.length < 18))) {
        labels.push({ node, point, radius, emphasized: emphasized || Boolean(match) });
      }
    }
    ctx.globalAlpha = 1;
    ctx.font = '12px system-ui';
    ctx.textAlign = 'center';
    ctx.lineJoin = 'round';
    ctx.strokeStyle = this.colors.get('--surface')!;
    ctx.fillStyle = this.colors.get('--text')!;
    ctx.lineWidth = 3;
    const occupied: { left: number; right: number; bottom: number }[] = [];
    labels.sort((a, b) => Number(b.emphasized) - Number(a.emphasized) || b.node.degree - a.node.degree);
    for (const { node, point, radius } of labels) {
      const text = node.title;
      const half = Math.min(54, ctx.measureText(text).width / 2) + 3;
      const bottom = point.y + radius + 16;
      const left = point.x - half, right = point.x + half;
      if (left < 0 || right > width || bottom > height) continue;
      if (occupied.some((box) => box.left < right && box.right > left && Math.abs(box.bottom - bottom) < 16)) continue;
      ctx.strokeText(text, point.x, bottom, 108);
      ctx.fillText(text, point.x, bottom, 108);
      occupied.push({ left, right, bottom });
      if (occupied.length >= 36) break;
    }
  }

  private radius(node: GraphNode, emphasized: boolean) {
    return (emphasized ? 6 : 3.6) + Math.min(5, Math.sqrt(node.degree) * 0.65);
  }

  private location(event: MouseEvent): Point {
    const rect = this.canvas.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }

  private pointerDown = (event: PointerEvent) => {
    if (event.button !== 0) return;
    const point = this.location(event);
    this.pointers.set(event.pointerId, point);
    this.down = this.pointers.size === 1 ? point : null;
    this.canvas.setPointerCapture(event.pointerId);
  };

  private pointerMove = (event: PointerEvent) => {
    const before = this.pointers.get(event.pointerId);
    if (!before) return;
    const current = this.location(event);
    this.pointers.set(event.pointerId, current);
    if (this.down && distance(this.down, current) < 7) return;
    this.down = null;
    const other = [...this.pointers.entries()].find(([id]) => id !== event.pointerId)?.[1];
    if (other) {
      this.zoomAt(distance(current, other) / Math.max(1, distance(before, other)), midpoint(before, other), midpoint(current, other));
    } else {
      this.autoFit = false;
      this.origin = { x: this.origin.x + current.x - before.x, y: this.origin.y + current.y - before.y };
      this.redraw();
    }
  };

  private pointerUp = (event: PointerEvent) => {
    const tap = this.down;
    this.cancelPointer(event);
    if (!tap || !this.coordinates || distance(tap, this.location(event)) >= 7) return;
    let nearest = 22;
    let target: string | undefined;
    for (const [index, node] of this.data.nodes.entries()) {
      const gap = distance(tap, this.project(index));
      if (gap >= nearest) continue;
      nearest = gap;
      target = node.id;
    }
    this.pick(target);
  };

  private cancelPointer = (event: PointerEvent) => {
    this.pointers.delete(event.pointerId);
    this.down = null;
  };

  private wheel = (event: WheelEvent) => {
    event.preventDefault();
    this.zoomAt(Math.exp(-Math.min(150, Math.max(-150, event.deltaY)) * 0.004), this.location(event));
  };
}

const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
const midpoint = (a: Point, b: Point): Point => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
