import React, { useLayoutEffect, useRef } from 'react';
import { canvasColor, pointOnCurve, type Camera, type EdgeCurve, type Point, type Viewport } from '@code-reader/vault-views/canvas-layout';
import styles from './CanvasEditor.module.scss';

function arrow(ctx: CanvasRenderingContext2D, tip: Point, control: Point, size: number): void {
  const angle = Math.atan2(tip.y - control.y, tip.x - control.x);
  ctx.beginPath();
  ctx.moveTo(tip.x, tip.y);
  ctx.lineTo(tip.x - size * Math.cos(angle - 0.42), tip.y - size * Math.sin(angle - 0.42));
  ctx.lineTo(tip.x - size * Math.cos(angle + 0.42), tip.y - size * Math.sin(angle + 0.42));
  ctx.closePath();
  ctx.fill();
}

export function CanvasEdges({ curves, camera, viewport, selected }: {
  curves: readonly EdgeCurve[];
  camera: Camera;
  viewport: Viewport;
  selected?: string;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  useLayoutEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    const draw = () => {
      const dpr = window.devicePixelRatio || 1;
      const width = Math.max(1, Math.round(viewport.width * dpr));
      const height = Math.max(1, Math.round(viewport.height * dpr));
      if (canvas.width !== width) canvas.width = width;
      if (canvas.height !== height) canvas.height = height;
      const theme = getComputedStyle(canvas);
      const accent = theme.getPropertyValue('--accent-primary').trim();
      const muted = theme.color;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, width, height);
      const scale = dpr * camera.zoom;
      ctx.setTransform(scale, 0, 0, scale, camera.x * dpr, camera.y * dpr);
      ctx.lineCap = 'round';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.font = `${13 / Math.max(0.5, camera.zoom)}px ${theme.fontFamily}`;
      const left = -camera.x / camera.zoom;
      const top = -camera.y / camera.zoom;
      const right = left + viewport.width / camera.zoom;
      const bottom = top + viewport.height / camera.zoom;
      for (const { edge, start, startControl, endControl, end } of curves) {
        const points = [start, startControl, endControl, end];
        if (points.every((p) => p.x < left) || points.every((p) => p.x > right) ||
            points.every((p) => p.y < top) || points.every((p) => p.y > bottom)) continue;
        const color = edge.id === selected ? accent : canvasColor(edge.color) ?? muted;
        ctx.strokeStyle = color;
        ctx.fillStyle = color;
        ctx.lineWidth = (edge.id === selected ? 3 : 1.6) / camera.zoom;
        ctx.beginPath();
        ctx.moveTo(start.x, start.y);
        ctx.bezierCurveTo(startControl.x, startControl.y, endControl.x, endControl.y, end.x, end.y);
        ctx.stroke();
        const arrowSize = 11 / Math.max(0.5, camera.zoom);
        if (edge.fromEnd === 'arrow') arrow(ctx, start, startControl, arrowSize);
        if (edge.toEnd !== 'none') arrow(ctx, end, endControl, arrowSize);
        if (edge.label) {
          const { x, y } = pointOnCurve({ edge, start, startControl, endControl, end }, 0.5);
          ctx.strokeStyle = theme.getPropertyValue('--bg-primary').trim();
          ctx.lineWidth = 5 / camera.zoom;
          ctx.strokeText(edge.label, x, y);
          ctx.fillText(edge.label, x, y);
        }
      }
    };
    draw();
    const observer = new MutationObserver(draw);
    observer.observe(document.documentElement, { attributes: true });
    return () => observer.disconnect();
  }, [curves, camera, viewport, selected]);
  return <canvas ref={ref} className={styles.edges} aria-hidden="true" />;
}
