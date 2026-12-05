import { useLayoutEffect, useRef } from 'react';
import { canvasColor, pointOnCurve, type Camera, type EdgeCurve, type Point, type Viewport } from '@code-reader/vault-views/canvas-layout';
import { appearanceEvent } from '../appearance';
import styles from './MobileCanvas.module.scss';

function arrow(context: CanvasRenderingContext2D, tip: Point, control: Point) {
  const angle = Math.atan2(tip.y - control.y, tip.x - control.x);
  context.beginPath();
  context.moveTo(tip.x, tip.y);
  context.lineTo(tip.x - 9 * Math.cos(angle - 0.45), tip.y - 9 * Math.sin(angle - 0.45));
  context.lineTo(tip.x - 9 * Math.cos(angle + 0.45), tip.y - 9 * Math.sin(angle + 0.45));
  context.closePath();
  context.fill();
}

export function CanvasConnections({ curves, camera, viewport, selected }: {
  curves: readonly EdgeCurve[]; camera: Camera; viewport: Viewport; selected?: string;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  useLayoutEffect(() => {
    const canvas = ref.current;
    const context = canvas?.getContext('2d');
    if (!canvas || !context || !viewport.width || !viewport.height) return;
    const draw = () => {
      const scale = window.devicePixelRatio || 1;
      const width = Math.max(1, Math.round(viewport.width * scale));
      const height = Math.max(1, Math.round(viewport.height * scale));
      if (canvas.width !== width) canvas.width = width;
      if (canvas.height !== height) canvas.height = height;
      const theme = getComputedStyle(canvas);
      const project = (point: Point): Point => ({ x: point.x * camera.zoom + camera.x, y: point.y * camera.zoom + camera.y });
      const accent = theme.getPropertyValue('--accent').trim();
      const surface = theme.getPropertyValue('--surface').trim();
      context.setTransform(scale, 0, 0, scale, 0, 0);
      context.clearRect(0, 0, viewport.width, viewport.height);
      context.lineCap = 'round';
      context.font = `600 11px ${theme.fontFamily}`;
      context.textAlign = 'center';
      context.textBaseline = 'middle';
      for (const curve of curves) {
        const { edge } = curve;
        const start = project(curve.start);
        const startControl = project(curve.startControl);
        const endControl = project(curve.endControl);
        const end = project(curve.end);
        const points = [start, startControl, endControl, end];
        if (points.every(({ x }) => x < -24) || points.every(({ x }) => x > viewport.width + 24) ||
            points.every(({ y }) => y < -24) || points.every(({ y }) => y > viewport.height + 24)) continue;
        const selectedEdge = selected === edge.id;
        const color = selectedEdge ? accent : canvasColor(edge.color) ?? theme.color;
        context.strokeStyle = color;
        context.fillStyle = color;
        context.lineWidth = selectedEdge ? 3 : 1.7;
        context.beginPath();
        context.moveTo(start.x, start.y);
        context.bezierCurveTo(startControl.x, startControl.y, endControl.x, endControl.y, end.x, end.y);
        context.stroke();
        if (edge.fromEnd === 'arrow') arrow(context, start, startControl);
        if (edge.toEnd !== 'none') arrow(context, end, endControl);
        if (edge.label) {
          const point = project(pointOnCurve(curve, 0.5));
          const label = edge.label.length > 35 ? `${edge.label.slice(0, 34)}…` : edge.label;
          const labelWidth = context.measureText(label).width + 12;
          context.fillStyle = surface;
          context.fillRect(point.x - labelWidth / 2, point.y - 9, labelWidth, 18);
          context.fillStyle = color;
          context.fillText(label, point.x, point.y + 0.5);
        }
      }
    };
    draw();
    window.addEventListener(appearanceEvent, draw);
    return () => window.removeEventListener(appearanceEvent, draw);
  }, [camera, curves, selected, viewport]);
  return <canvas className={styles.connections} ref={ref} aria-hidden="true" />;
}
