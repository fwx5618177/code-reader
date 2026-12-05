// @vitest-environment jsdom
import { act } from 'react';
import { Capacitor } from '@capacitor/core';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { QueryResults } from '@code-reader/vault-search/react';
import { AiWorkbench } from '../AiWorkbench';
import { AiServiceSettings } from '../AiServiceSettings';

const { mobileAi } = vi.hoisted(() => ({ mobileAi: {
  getConfig: vi.fn(), saveConfig: vi.fn(), clearConfig: vi.fn(), complete: vi.fn(), cancel: vi.fn(),
} }));
vi.mock('../native-ai', () => ({ mobileAi }));

const folder = { id: 'qa-vault', name: '测试知识库' };
const config = { baseUrl: 'https://example.test/v1', model: 'fixture-model', hasApiKey: true };
const first = { path: '工作/预算.md', location: { from: 0, to: 2, term: '预算', line: 1 }, excerpt: { text: '预算是 80 万元', from: 0, to: 2 } };
const second = { path: '参考/预算旧稿.md', location: { from: 2, to: 4, term: '预算', line: 4 }, excerpt: { text: '旧预算 50 万元', from: 1, to: 3 } };

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.resetAllMocks();
  mobileAi.getConfig.mockResolvedValue({ config });
  mobileAi.complete.mockResolvedValue({ text: '预算是 80 万元。[1]' });
  mobileAi.cancel.mockResolvedValue(undefined);
});

it('iOS Safari 剪藏 AI 默认未授权，明确保存复选项后才能启用或撤销', async () => {
  const platform = vi.spyOn(Capacitor, 'getPlatform').mockReturnValue('ios');
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const done = vi.fn();
  try {
    await act(async () => root.render(<AiServiceSettings current={config} done={done} back={() => {}} setBusy={() => {}} />));
    const toggle = [...host.querySelectorAll('label')].find((label) => label.textContent?.includes('允许 Safari 剪藏使用当前 AI'))!
      .querySelector<HTMLInputElement>('input')!;
    expect(toggle.checked).toBe(false);
    expect(mobileAi.saveConfig).not.toHaveBeenCalled();
    mobileAi.saveConfig.mockResolvedValue({ config: { ...config, safariClipperEnabled: true } });
    await act(async () => toggle.click());
    expect(mobileAi.saveConfig).not.toHaveBeenCalled();
    await act(async () => button(host, '保存设置').click());
    expect(mobileAi.saveConfig).toHaveBeenLastCalledWith({ baseUrl: config.baseUrl, model: config.model, safariClipperEnabled: true });
    await act(async () => toggle.click());
    mobileAi.saveConfig.mockResolvedValue({ config: { ...config, safariClipperEnabled: false } });
    await act(async () => button(host, '保存设置').click());
    expect(mobileAi.saveConfig).toHaveBeenLastCalledWith({ baseUrl: config.baseUrl, model: config.model, safariClipperEnabled: false });
  } finally {
    platform.mockRestore();
    await act(async () => root.unmount());
    host.remove();
  }
});
afterEach(() => { vi.unstubAllGlobals(); });

function button(host: HTMLElement, label: string) {
  const result = [...host.querySelectorAll('button')].find((element) => (element.getAttribute('aria-label') ?? element.textContent?.trim()) === label);
  if (!result) throw new Error(`缺少按钮「${label}」`);
  return result;
}

function enter(input: HTMLTextAreaElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function workbench(intent: Parameters<typeof AiWorkbench>[0]['intent']) {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const openSource = vi.fn();
  const save = vi.fn();
  const stopSearch = vi.fn();
  let receive: ((results: QueryResults | undefined) => void) | undefined;
  const subscribe = vi.fn((_query, _limit, next: typeof receive) => {
    receive = next;
    return { close: stopSearch, setLimit: vi.fn() };
  });
  return {
    host, openSource, save, stopSearch, subscribe,
    mount: (active = true) => act(async () => root.render(<AiWorkbench folder={folder} intent={intent} directory="工作" active={active}
      subscribe={subscribe} close={() => {}} openSource={openSource} saved={save} />)),
    deliver: (results: QueryResults) => act(async () => receive?.(results)),
    unmount: async () => { await act(async () => root.unmount()); host.remove(); },
  };
}

it('等待正文索引完成，用户检查并勾选来源后才发送问题和片段', async () => {
  const view = workbench({ kind: 'ask' });
  try {
    await view.mount();
    await act(async () => enter(view.host.querySelector<HTMLTextAreaElement>('textarea[aria-label="问题"]')!, '项目预算是多少？'));
    await act(async () => button(view.host, '查找来源').click());
    await view.deliver({ complete: false, hits: [], total: 0 });
    expect(view.stopSearch).not.toHaveBeenCalled();
    expect(mobileAi.complete).not.toHaveBeenCalled();
    await view.deliver({ complete: true, hits: [first, second], total: 2 });
    expect(view.host.textContent).toContain('预算是 80 万元');
    expect(view.host.textContent).toContain('旧预算 50 万元');
    const firstCheckbox = view.host.querySelector<HTMLInputElement>('input[aria-label="使用来源 工作/预算.md"]')!;
    const extraCheckbox = view.host.querySelector<HTMLInputElement>('input[aria-label="使用来源 参考/预算旧稿.md"]')!;
    expect(firstCheckbox.closest('details')?.open).toBe(true);
    expect(firstCheckbox.checked).toBe(true);
    expect(extraCheckbox.closest('details')?.open).toBe(false);
    expect(extraCheckbox.checked).toBe(false);
    await act(async () => button(view.host, '生成回答').click());
    const [{ messages }] = mobileAi.complete.mock.calls[0]!;
    const request = JSON.stringify(messages);
    expect(request).toContain('预算是 80 万元');
    expect(request).not.toContain('旧预算 50 万元');
    expect(view.host.querySelector('[aria-label="回答正文"]')?.textContent).toContain('预算是 80 万元');
    await act(async () => button(view.host, '打开来源 工作/预算.md').click());
    expect(view.openSource).toHaveBeenCalledWith(expect.objectContaining({ path: first.path, location: first.location }));
    await view.mount(false);
    expect(view.host.querySelector('dialog')).toBeNull();
    await view.mount(true);
    expect(view.host.querySelector('[aria-label="回答正文"]')?.textContent).toContain('预算是 80 万元');
    expect(button(view.host, '另存为笔记').disabled).toBe(false);
    expect(mobileAi.complete).toHaveBeenCalledOnce();
  } finally { await view.unmount(); }
});

it('摘要请求可以停止，晚到的回复不覆盖工作台', async () => {
  let resolve: (result: { text: string }) => void = () => {};
  mobileAi.complete.mockImplementationOnce(() => new Promise<{ text: string }>((finish) => { resolve = finish; }));
  const view = workbench({ kind: 'summary', path: '工作/日志.md', text: '记录里有三个阶段' });
  try {
    await view.mount();
    await act(async () => button(view.host, '生成摘要').click());
    expect(mobileAi.complete).toHaveBeenCalledOnce();
    const [{ requestId, messages }] = mobileAi.complete.mock.calls[0]!;
    expect(JSON.stringify(messages)).toContain('记录里有三个阶段');
    await act(async () => button(view.host, '停止').click());
    expect(mobileAi.cancel).toHaveBeenCalledWith({ requestId });
    await act(async () => resolve({ text: '这份回复不应显示' }));
    expect(view.host.querySelector('[aria-label="回答正文"]')).toBeNull();
  } finally { await view.unmount(); }
});
