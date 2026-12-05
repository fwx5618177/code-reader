// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { NotePreview } from '../NotePreview';
import { QueryPreviewContext } from '../search/query-preview-context';
import type { SearchCommand, SearchResponse } from '@code-reader/vault-search/protocol';
import { useVaultSearch, type QueryResults, type SearchTransport, type SubscribeQuery } from '@code-reader/vault-search/react';

it('把查询围栏渲染为可分页结果，打开原文位置，换查询后清理旧订阅', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('IntersectionObserver', undefined);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const open = vi.fn();
  const close = vi.fn();
  const setLimit = vi.fn();
  let receive: Parameters<SubscribeQuery>[2] | undefined;
  const subscribe = vi.fn<Parameters<SubscribeQuery>, ReturnType<SubscribeQuery>>((_text, _limit, listener) => {
    receive = listener;
    return { close, setLimit };
  });
  const context = { subscribe, open };
  const onLink = vi.fn();
  const onExternal = vi.fn();
  const render = (source: string) => root.render(<QueryPreviewContext.Provider value={context}>
    <NotePreview source={source} folderId="qa" path="概览.md" attachmentPaths={[]} heading={null} onLink={onLink} onExternal={onExternal} />
  </QueryPreviewContext.Provider>);
  try {
    await act(async () => render('```query\ntag:#研发\n```'));
    expect(subscribe).toHaveBeenCalledWith('tag:#研发', 12, expect.any(Function));
    const location = { from: 12, to: 16, line: 4, term: '本周任务' };
    const result: QueryResults = {
      hits: [{ path: '研发/计划.md', location, excerpt: { text: '项目 本周任务 状态', from: 3, to: 7 } }],
      total: 30,
    };
    await act(async () => receive?.(result));
    expect(host.querySelector('mark')?.textContent).toBe('本周任务');
    host.querySelector<HTMLButtonElement>('[aria-label="打开搜索结果 研发/计划.md"]')?.click();
    expect(open).toHaveBeenCalledWith('研发/计划.md', location);
    const more = [...host.querySelectorAll('button')].find((button) => button.textContent === '显示更多搜索结果');
    more?.click();
    expect(setLimit).toHaveBeenCalledWith(24);
    await act(async () => render('```query\nfile:另一个\n```'));
    expect(close).toHaveBeenCalledTimes(1);
    expect(subscribe).toHaveBeenLastCalledWith('file:另一个', 12, expect.any(Function));
    expect(host.querySelector('mark')).toBeNull();
  } finally {
    await act(async () => { root.unmount(); });
    host.remove();
    vi.unstubAllGlobals();
  }
});

it('相同查询分别分页，后分页的预览立即收到已缓存的结果', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const commands: SearchCommand[] = [];
  let worker: TestWorker | undefined;
  class TestWorker {
    onmessage?: (event: { data: SearchResponse }) => void;
    constructor() { worker = this; }
    postMessage(message: SearchCommand) { commands.push(message); }
    terminate() {}
  }
  vi.stubGlobal('Worker', TestWorker);
  const root = createRoot(document.createElement('div'));
  const files: [] = [];
  const drafts: [] = [];
  const changed: [] = [];
  const documents = [{ path: '一.md', content: '测试正文' }];
  const transport: SearchTransport = { createWorker: vi.fn(() => new Worker('search.worker')), read: vi.fn(async () => ({ documents })) };
  let subscribe: SubscribeQuery | undefined;
  function Harness() {
    subscribe = useVaultSearch('qa', files, drafts, '', 80, 0, changed, { ...transport }).subscribe;
    return null;
  }
  try {
    await act(async () => root.render(<Harness />));
    await act(async () => root.render(<Harness />));
    expect(transport.createWorker).toHaveBeenCalledOnce();
    const firstReceive = vi.fn();
    const secondReceive = vi.fn();
    const first = subscribe!('file:计划', 1, firstReceive);
    const second = subscribe!('file:计划', 1, secondReceive);
    const query = commands.find((command) => command.type === 'query' && command.text === 'file:计划');
    const catalog = commands.find((command) => command.type === 'catalog');
    if (!query || query.type !== 'query' || !catalog) throw new Error('查询和目录应先发给 Worker');
    await act(async () => worker?.onmessage?.({ data: { type: 'read', id: 8, paths: ['一.md'] } }));
    expect(transport.read).toHaveBeenCalledWith('qa', ['一.md']);
    expect(commands).toContainEqual({ type: 'source', id: 8, documents });
    first.setLimit(2);
    const hits = [{ path: '一.md' }, { path: '二.md' }];
    worker?.onmessage?.({ data: { type: 'result', generation: catalog.generation, channel: query.channel, id: query.id, hits, total: 3 } });
    expect(firstReceive).toHaveBeenLastCalledWith(expect.objectContaining({ hits }));
    expect(secondReceive).toHaveBeenLastCalledWith(expect.objectContaining({ hits: hits.slice(0, 1) }));
    second.setLimit(2);
    expect(secondReceive).toHaveBeenLastCalledWith(expect.objectContaining({ hits }));
    expect(commands.filter((message) => message.type === 'limit' && message.channel === query.channel)).toHaveLength(1);
    first.close();
    second.close();
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
