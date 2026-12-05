// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseBase } from '@code-reader/vault-views/base-query';
import BasePreview from './BasePreview';
import MobileBase from './MobileBase';

const bridge = vi.hoisted(() => ({ read: vi.fn(), write: vi.fn() }));
vi.mock('../native-vault', () => ({ mobileVault: bridge }));

const source = `filters: file.ext == "md"
formulas:
  double: note.score * 2
properties:
  note.score: {displayName: 分值}
  formula.double: {displayName: 双倍}
views:
  - type: table
    name: 跟踪
    order: [file.name, note.score, formula.double]
`;
const note = '\uFEFF---\r\nscore: 3 # 原注释\r\nextra: keep\r\n---\r\n原文。\r\n';
const files = [{ path: '项目/甲.md', size: 52, modified: 100 }, { path: '项目/跟踪.base', size: 160, modified: 101 }];

describe('移动 Bases 交互', () => {
  let host: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    bridge.read.mockReset().mockImplementation(async ({ path }: { path: string }) =>
      ({ content: path.endsWith('.base') ? source : note, revision: 'original' }));
    bridge.write.mockReset().mockResolvedValue({ outcome: 'saved', revision: 'saved' });
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  function button(label: string): HTMLButtonElement {
    const target = [...host.querySelectorAll('button')].find((candidate) =>
      candidate.getAttribute('aria-label') === label || candidate.textContent?.trim() === label);
    if (!target) throw new Error(`找不到操作 ${label}`);
    return target;
  }

  it('表格可排序、打开文档并用修订号保存属性', async () => {
    let latest = source;
    const open = vi.fn();
    const saved = vi.fn();
    function Mount() {
      const [value, setValue] = useState(source);
      return <MobileBase folderId="main-test" path="项目/跟踪.base" files={files} source={value} onOpen={open}
        onSaved={saved} onSave={() => undefined} onChange={(next) => { latest = next; setValue(next); }} />;
    }
    await act(async () => root.render(<Mount />));
    act(() => button('分值').click());
    expect(parseBase(latest).views[0]?.sort).toEqual([{ property: 'note.score', direction: 'ASC' }]);
    act(() => button('甲.md').click());
    expect(open).toHaveBeenCalledWith('项目/甲.md');

    act(() => button('编辑分值 · 甲.md').click());
    const input = host.querySelector('[role="dialog"] textarea')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(input, '11');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => button('保存属性').click());
    const content = note.replace('score: 3', 'score: 11');
    expect(bridge.write).toHaveBeenCalledWith({ folderId: 'main-test', path: '项目/甲.md', content, expected: 'original' });
    expect(saved).toHaveBeenCalledWith('项目/甲.md', new TextEncoder().encode(content).length);
    expect(host.querySelector('[role="dialog"]')).toBeNull();
  });

  it('内嵌视图显示原始属性与计算值并共享同库读取', async () => {
    const open = vi.fn();
    await act(async () => root.render(<>
      <BasePreview folderId="embedded-test" path="项目/跟踪.base" files={files} origin="项目/甲.md" anchor="跟踪" label="进度" onOpen={open} />
      <BasePreview folderId="embedded-test" path="项目/跟踪.base" files={files} origin="项目/甲.md" onOpen={open} />
    </>));
    expect(host.textContent).toContain('进度 · 跟踪');
    expect(host.textContent).toContain('分值3');
    expect(host.textContent).toContain('双倍6');
    expect(bridge.read.mock.calls.filter(([address]) => address.path.endsWith('.md'))).toHaveLength(1);
    act(() => button('进度 · 跟踪').click());
    expect(open).toHaveBeenCalledOnce();
  });
});
