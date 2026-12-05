import { describe, expect, it } from 'vitest';
import { parseCanvas, removeNode } from '@code-reader/vault-views/canvas-document';
import {
  commitCanvas, createCanvasHistory, historyStep, moveCanvasNodes, movableCanvasNodes, pinchCanvas,
  receiveCanvasSource, resizeCanvasNode, safeCanvasUrl,
} from './canvas-state';
import { canvasEntryLookup } from '../canvas-links';

const original = '﻿{\r\n  "extension":{"owner":"另一个工具","counter":900719925474099312345},\r\n  "nodes":[' +
  '{"id":"group","type":"group","x":0,"y":0,"width":400,"height":300,"backgroundStyle":"repeat"},' +
  '{"id":"text","type":"text","x":20,"y":30,"width":150,"height":100,"text":"# 卡片","extra":{"flag":true}},' +
  '{"id":"other","type":"atlas.custom","x":390,"y":250,"width":100,"height":100,"payload":["保留"]}' +
  '],\r\n  "edges":[{"id":"edge","fromNode":"text","toNode":"other","label":"原始连线","extra":"线"}]\r\n}\r\n';

describe('移动 JSON Canvas 编辑', () => {
  it('移动分组时只移动完整包含的卡片并保留扩展字段和原格式标记', () => {
    const document = parseCanvas(original);
    const ids = movableCanvasNodes(document.nodes, document.nodes[0]!);
    const moved = moveCanvasNodes(document, ids, { x: 30, y: -20 });
    const history = commitCanvas(createCanvasHistory(original), moved);
    expect(history.current.startsWith('﻿')).toBe(true);
    expect(history.current.replace(/\r\n/g, '')).not.toContain('\n');
    const result = parseCanvas(history.current);
    expect(result.extension).toHaveProperty('owner', '另一个工具');
    expect(history.current).toContain('"counter": 900719925474099312345');
    expect(result.nodes).toEqual([
      { ...document.nodes[0], x: 30, y: -20 },
      { ...document.nodes[1], x: 50, y: 10 },
      document.nodes[2],
    ]);
    expect(result.edges).toEqual(document.edges);
  });

  it('接受父层回流而保留撤销重做，撤销恢复原始 JSON', () => {
    const document = parseCanvas(original);
    const resized = resizeCanvasNode(document, 'text', { x: 12, y: 40 });
    const edited = commitCanvas(createCanvasHistory(original), resized);
    expect(receiveCanvasSource(edited, edited.current)).toBe(edited);
    const undo = historyStep(edited, 'undo');
    expect(undo.current).toBe(original);
    expect(historyStep(undo, 'redo').current).toBe(edited.current);
    expect(receiveCanvasSource(edited, '{"nodes":[],"edges":[]}').undo).toEqual([]);
  });

  it('移除节点时只移除相关边，撤销恢复原始节点和线属性', () => {
    const document = parseCanvas(original);
    const edited = commitCanvas(createCanvasHistory(original), removeNode(document, 'text'));
    expect(parseCanvas(edited.current).edges).toEqual([]);
    expect(parseCanvas(historyStep(edited, 'undo').current).edges).toEqual(document.edges);
  });

  it('文件引用按库根查找原路径，对歧义路径和外部 URL 不回退', () => {
    const paths = ['图册/图%1.png', '项目/案卷.md', 'notes/Case.md', 'notes/case.md'];
    const resolve = canvasEntryLookup(paths);
    expect(resolve('图册/图%1.png')).toBe('图册/图%1.png');
    expect(resolve('项目/案卷.md')).toBe('项目/案卷.md');
    expect(resolve('notes/CASE.md')).toBeUndefined();
    expect(resolve('../项目/案卷.md')).toBeUndefined();
    expect(resolve('https://example.test/a.md')).toBeUndefined();
    expect(safeCanvasUrl('javascript:alert(1)')).toBeNull();
    expect(safeCanvasUrl('https://example.test/')).toBe('https://example.test/');
  });

  it('捏合缩放时保持双指中心对应的画布位置并跟随平移', () => {
    const before = { x: 40, y: 36, zoom: 1 };
    const after = pinchCanvas(before, [{ x: 70, y: 100 }, { x: 130, y: 100 }],
      [{ x: 65, y: 114 }, { x: 185, y: 114 }]);
    expect(after.zoom).toBe(2);
    expect([after.x, after.y]).toEqual([5, -14]);
  });
});
