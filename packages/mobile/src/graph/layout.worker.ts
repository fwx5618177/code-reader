import { ForceLayout } from '@code-reader/vault-views/force-layout';
import type { GraphData } from './vault-link-index';

export type LayoutRequest = GraphData & { reduceMotion: boolean };
export interface LayoutFrame {
  coordinates: Float32Array;
  done: boolean;
}

self.onmessage = ({ data }: MessageEvent<LayoutRequest>) => {
  const layout = new ForceLayout();
  layout.setGraph(data.nodes, data.edges);
  const publish = (done: boolean) => {
    const coordinates = new Float32Array(layout.nodes.length * 2);
    for (const [index, node] of layout.nodes.entries()) {
      coordinates[2 * index] = node.x;
      coordinates[2 * index + 1] = node.y;
    }
    const frame: LayoutFrame = { coordinates, done };
    self.postMessage(frame, { transfer: [coordinates.buffer] });
  };
  if (layout.nodes.length < 2) { publish(true); return; }
  publish(false);
  let lastUpdate = performance.now();
  const run = () => {
    const until = performance.now() + 10;
    do { layout.tick(); } while (layout.active && performance.now() < until);
    if (!layout.active) { publish(true); return; }
    if (!data.reduceMotion && performance.now() - lastUpdate >= 80) {
      publish(false);
      lastUpdate = performance.now();
    }
    setTimeout(run, 0);
  };
  run();
};
