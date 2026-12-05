import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { parseCanvas, removeNode, rewriteCanvasFilePaths, serializeCanvas } from '@code-reader/vault-views/canvas-document';

describe('JSON Canvas 文档', () => {
  const shell = { x: -81, y: 24, width: 280, height: 110 };
  const text = { id: 'text', type: 'text', ...shell, text: '# 开始', customCard: { pinned: true } };
  const file = { id: 'file', type: 'file', ...shell, file: '资料/正文.md', subpath: '#章节' };
  const edge = { id: 'edge', fromNode: 'text', fromSide: 'right', toNode: 'file', toSide: 'left', label: '查阅' };

  it('重写只影响已知文件路径，保留未知字段、节点顺序、锚点、BOM 和换行', () => {
    const source = '\uFEFF' + JSON.stringify({
      extension: { version: 2 }, nodes: [text, file, { ...shell, id: 'custom', type: 'plugin', value: 42 }], edges: [edge],
    }, null, 2).replace(/\n/g, '\r\n') + '\r\n';
    const board = parseCanvas(source);
    const next = rewriteCanvasFilePaths(source, (path) => path === '资料/正文.md' ? '档案/正文.md' : undefined);
    expect(next).toMatch(/^\uFEFF\{\r\n/);
    expect(parseCanvas(next)).toEqual({
      ...board,
      nodes: [text, { ...file, file: '档案/正文.md' }, board.nodes[2]],
    });
    expect(rewriteCanvasFilePaths(source, () => undefined)).toBe(source);
  });

  it('删除卡片时一并删除关联的连线，不影响其他卡片', () => {
    const board = parseCanvas(JSON.stringify({ nodes: [text, file], edges: [edge, { ...edge, id: 'other', fromNode: 'file' }] }));
    expect(removeNode(board, 'text')).toEqual({ nodes: [file], edges: [{ ...edge, id: 'other', fromNode: 'file' }] });
  });

  it('文件路径改写不改变第三方属性的高精度数字', () => {
    const source = JSON.stringify({ nodes: [file], pluginValue: 'marker' })
      .replace('"marker"', '9007199254740993').replace('"x":-81', '"x":-8.1e1');
    const updated = rewriteCanvasFilePaths(source, () => '档案/正文.md');
    expect(updated).toContain('"pluginValue": 9007199254740993');
    expect(updated).toContain('"x": -81');
    expect(parseCanvas(updated).nodes[0]?.file).toBe('档案/正文.md');
  });

  it('旧版 WebView 也能编辑含精确小数、超大整数和同名扩展字段的画布', () => {
    const source = '{"nodes":[{"id":"a","type":"text","x":1.5e2,"y":-3,"width":200,"height":90,"text":"旧内容","plugin":{"isLosslessNumber":true,"time":9007199254740993,"score":0.1234567890123000001}}],"edges":[]}';
    // 在全新的 JS 进程加载共享包，验证 polyfill 使用旧版 JSON 接口。
    const output = execFileSync(process.execPath, ['--input-type=module', '--eval', `
      const nativeParse = JSON.parse;
      JSON.rawJSON = undefined;
      JSON.isRawJSON = undefined;
      JSON.parse = (source, reviver) => nativeParse(source, reviver ? (key, value) => reviver(key, value) : undefined);
      const { parseCanvas, serializeCanvas } = await import('@code-reader/vault-views/canvas-document');
      const source = process.argv[1];
      const board = parseCanvas(source);
      const edited = { ...board, nodes: board.nodes.map((node) => ({ ...node, text: '手机更新' })) };
      process.stdout.write(serializeCanvas(edited, source));
    `, source], { encoding: 'utf8' });
    expect(output).toContain('"time": 9007199254740993');
    expect(output).toContain('"score": 0.1234567890123000001');
    expect(parseCanvas(output).nodes[0]).toMatchObject({ x: 150, text: '手机更新', plugin: { isLosslessNumber: true } });
  });

  it('允许空画布，拒绝无法安全编辑的文件', () => {
    expect(serializeCanvas(parseCanvas('{}'), '')).toBe('{\n  "nodes": [],\n  "edges": []\n}\n');
    expect(() => parseCanvas('{"nodes":[]')).toThrow();
    expect(() => parseCanvas(JSON.stringify({ nodes: [{ ...text, width: 0 }] }))).toThrow(/尺寸/);
    expect(() => parseCanvas(JSON.stringify({ nodes: [text, text] }))).toThrow(/重复/);
  });
});
