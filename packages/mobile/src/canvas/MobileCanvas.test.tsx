// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseCanvas } from '@code-reader/vault-views/canvas-document';
import MobileCanvas from './MobileCanvas';

const source = JSON.stringify({
  nodes: [
    { id: 'group', type: 'group', x: 0, y: 0, width: 360, height: 270, label: '资料组' },
    { id: 'text', type: 'text', x: 15, y: 80, width: 160, height: 100, text: '# 原文', plugin: { kept: true } },
    { id: 'file', type: 'file', x: 190, y: 80, width: 160, height: 100, file: '附件/手册.pdf', subpath: '#第 3 页' },
    { id: 'web', type: 'link', x: 390, y: 50, width: 160, height: 100, url: 'https://example.test/读书' },
  ],
  edges: [],
});
const files = [{ path: '附件/手册.pdf', size: 12, modified: 1 }];

describe('移动画布交互', () => {
  let root: Root;
  let host: HTMLDivElement;
  let updated: string;
  const open = vi.fn();
  const external = vi.fn();

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    vi.stubGlobal('matchMedia', () => ({ addEventListener() {}, removeEventListener() {} }));
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(390);
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(640);
    Object.defineProperty(HTMLElement.prototype, 'setPointerCapture', { configurable: true, value: () => undefined });
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    open.mockClear();
    external.mockClear();
    updated = source;
    function Mount() {
      const [current, setCurrent] = useState(source);
      return <MobileCanvas source={current} path="图.canvas" folderId="vault" files={files} onOpen={open} onExternal={external}
        onReference={() => undefined}
        onChange={(value) => { updated = value; setCurrent(value); }} />;
    }
    act(() => { root.render(<Mount />); });
  });

  afterEach(() => {
    act(() => { root.unmount(); });
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    Reflect.deleteProperty(HTMLElement.prototype, 'setPointerCapture');
  });

  function click(label: string) {
    const button = [...host.querySelectorAll('button')].find((item) => item.getAttribute('aria-label') === label || item.textContent === label);
    if (!button) throw new Error(`找不到操作 ${label}`);
    act(() => { button.click(); });
  }

  function pointer(target: Element, type: string, pointerId: number, x: number, y: number) {
    const event = new MouseEvent(type, { bubbles: true, clientX: x, clientY: y, button: 0 });
    Object.defineProperty(event, 'pointerId', { value: pointerId });
    act(() => { target.dispatchEvent(event); });
  }

  function tap(id: string) {
    const target = host.querySelector(`[data-canvas-node="${id}"] [data-canvas-handle="move"]`)!;
    pointer(target, 'pointerdown', 1, 50, 50);
    pointer(target, 'pointerup', 1, 50, 50);
  }

  function change(input: HTMLInputElement | HTMLTextAreaElement, value: string) {
    const prototype = input instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
    act(() => {
      Object.getOwnPropertyDescriptor(prototype, 'value')?.set?.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  it('触屏拖动分组后含有卡片同步移动，父层回流后仍可撤销', () => {
    const handle = host.querySelector('[data-canvas-node="group"] [data-canvas-handle="move"]')!;
    pointer(handle, 'pointerdown', 1, 50, 50);
    pointer(handle, 'pointermove', 1, 72, 63);
    pointer(handle, 'pointerup', 1, 72, 63);
    const [group, text, file, outside] = parseCanvas(updated).nodes;
    expect(group?.x).toBeGreaterThan(0);
    expect(text?.x).toBe(group!.x + 15);
    expect(file?.x).toBe(group!.x + 190);
    expect(outside?.x).toBe(390);
    click('撤销');
    expect(updated).toBe(source);
    click('重做');
    expect(parseCanvas(updated).nodes[0]?.x).toBe(group!.x);
  });

  it('通过触屏选择连接端点和编辑标签，并打开文件引用', () => {
    tap('text');
    click('从此卡片连线');
    tap('file');
    expect(parseCanvas(updated).edges[0]).toMatchObject({ fromNode: 'text', toNode: 'file' });
    click('编辑连线');
    change(host.querySelector<HTMLInputElement>('[role="dialog"] input')!, '资料说明');
    click('应用修改');
    expect(parseCanvas(updated).edges[0]?.label).toBe('资料说明');
    click('附件/手册.pdf#第 3 页');
    expect(open).toHaveBeenCalledWith('附件/手册.pdf', '第 3 页');
    expect(host.querySelector('iframe')).toBeNull();
    expect(external).not.toHaveBeenCalled();
    click(new URL('https://example.test/读书').href);
    expect(external).toHaveBeenCalledWith(new URL('https://example.test/读书').href);
  });

  it('双指缩放后可用手柄调整卡片尺寸', () => {
    const canvas = host.querySelector('[aria-label="画布视口"]')!;
    const zoom = () => host.querySelector('[aria-label="当前缩放"]')?.textContent;
    const prior = zoom();
    pointer(canvas, 'pointerdown', 1, 130, 120);
    pointer(canvas, 'pointerdown', 2, 230, 120);
    pointer(canvas, 'pointermove', 2, 260, 120);
    pointer(canvas, 'pointerup', 2, 260, 120);
    pointer(canvas, 'pointerup', 1, 130, 120);
    expect(zoom()).not.toBe(prior);
    click('适配画布视图');
    tap('text');
    const handle = host.querySelector('[data-canvas-node="text"] [data-canvas-handle="resize"]')!;
    pointer(handle, 'pointerdown', 1, 50, 50);
    pointer(handle, 'pointermove', 1, 70, 68);
    pointer(handle, 'pointerup', 1, 70, 68);
    expect(parseCanvas(updated).nodes.find(({ id }) => id === 'text')?.width).toBeGreaterThan(160);
  });

  it('新增和修改文本时保留原始 Markdown，预览不会请求外部图片', () => {
    click('添加卡片');
    click('文本');
    const originalText = '# 新卡片\n\n![远程](https://example.test/track.png)';
    change(host.querySelector<HTMLTextAreaElement>('[role="dialog"] textarea')!, originalText);
    const submit = host.querySelector<HTMLButtonElement>('[role="dialog"] [type="submit"]')!;
    act(() => { submit.click(); });
    const card = parseCanvas(updated).nodes.find((node) => node.text === originalText);
    expect(card?.type).toBe('text');
    expect(host.querySelector('img[src^="https://example.test"]')).toBeNull();
    click('编辑卡片');
    change(host.querySelector<HTMLTextAreaElement>('[role="dialog"] textarea')!, '改后的正文');
    click('应用修改');
    expect(parseCanvas(updated).nodes.find(({ id }) => id === card?.id)?.text).toBe('改后的正文');
  });
});
