import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SearchCommand, SearchResponse } from './search-message.js';
import type { CachedNote } from './vault-search.js';

const storeHooks = vi.hoisted(() => ({ beforeGet: vi.fn(async () => {}) }));

vi.mock('./search-storage.js', () => ({
  openSearchStore: () => {
    const rows = new Map<string, CachedNote>();
    return {
      metadata: async () => [],
      get: async (paths: string[]) => {
        await storeHooks.beforeGet();
        return paths.map((path) => { const row = rows.get(path); return row && { content: row.content }; });
      },
      write: async (entries: CachedNote[]) => { for (const row of entries) rows.set(row.path, row); },
      writeMarkdown: async () => new Set(),
      remove: async (paths: string[]) => { for (const path of paths) rows.delete(path); },
    };
  },
}));

beforeEach(() => {
  vi.resetModules();
  storeHooks.beforeGet.mockReset().mockImplementation(async () => {});
});
afterEach(() => { vi.unstubAllGlobals(); });

async function worker() {
  const messages: SearchResponse[] = [];
  const bridge = {
    onmessage: (_event: { data: SearchCommand }) => {},
    postMessage: (message: SearchResponse) => messages.push(message),
  };
  vi.stubGlobal('self', bridge);
  await import('./search.worker.js');

  const send = (data: SearchCommand) => bridge.onmessage({ data });
  const catalog = (generation: number, paths: string[]) => send({
    type: 'catalog', generation, files: paths.map((path) => ({ path, size: 10, modified: 1 })), drafts: [], changed: [], force: false,
  });
  const results = () => messages.filter((message) => message.type === 'result');
  const reads = () => messages.filter((message) => message.type === 'read');
  const source = async (documents: Record<string, string>) => {
    const paths = Object.keys(documents);
    const find = () => reads().find((read) => paths.every((path) => read.paths.includes(path)));
    await vi.waitFor(() => expect(find()).toBeDefined());
    const { id } = find()!;
    send({ type: 'source', id, documents: Object.entries(documents).map(([path, content]) => ({ path, content })) });
    return id;
  };
  const result = (channel: number) => results().filter((item) => item.channel === channel).at(-1);
  send({ type: 'open', folderId: 'folder' });
  return { send, catalog, reads, source, results, result };
}

it('目录空闲时延迟索引，资料库和内嵌查询共享一次原文读取及独立分页', async () => {
  const { send, catalog, reads, source, result, results } = await worker();
  catalog(1, ['A.md', 'B.md', 'C.md']);
  await Promise.resolve();
  expect(reads()).toEqual([]);

  send({ type: 'query', channel: 0, id: 1, text: 'content:needle', limit: 1 });
  send({ type: 'query', channel: 7, id: 1, text: 'content:embed', limit: 1 });
  await source({ 'A.md': 'needle embed', 'B.md': 'needle', 'C.md': 'embed' });
  await vi.waitFor(() => {
    expect(result(0)).toMatchObject({ generation: 1, id: 1, total: 2, hits: [{ path: 'A.md' }] });
    expect(result(7)).toMatchObject({ generation: 1, id: 1, total: 2, hits: [{ path: 'A.md' }] });
  });

  const count = results().filter(({ channel }) => channel === 0).length;
  send({ type: 'limit', channel: 7, generation: 1, limit: 2 });
  expect(result(7)).toMatchObject({ total: 2, hits: [{ path: 'A.md' }, { path: 'C.md' }] });
  expect(results().filter(({ channel }) => channel === 0)).toHaveLength(count);
  send({ type: 'query', channel: 0, id: 2, text: 'content:embed', limit: 2 });
  await vi.waitFor(() => expect(result(0)).toMatchObject({ id: 2, total: 2 }));
  expect(reads()).toHaveLength(1);
});

it('索引进行中把查询结果标记为未完成，完成后同一订阅才得到最终命中', async () => {
  const { send, catalog, source, result, reads } = await worker();
  const paths = Array.from({ length: 21 }, (_, index) => `笔记${index}.md`);
  catalog(1, paths);
  send({ type: 'query', channel: 7, id: 1, text: 'content:准确预算', limit: 10 });
  await vi.waitFor(() => expect(reads()[0]?.paths.length).toBe(20));
  await source(Object.fromEntries(reads()[0]!.paths.map((path) => [path, '无关笔记'])));
  await vi.waitFor(() => expect(result(7)).toMatchObject({ complete: false, total: 0 }));
  await vi.waitFor(() => expect(reads()[1]?.paths.length).toBe(1));
  const path = reads()[1]!.paths[0]!;
  await source({ [path]: '项目的准确预算为 80 万元' });
  await vi.waitFor(() => expect(result(7)).toMatchObject({ complete: true, total: 1, hits: [{ path }] }));
});

it('请求同路径文件的独立正文标识，并在结果中保留各自的标识与原路径', async () => {
  const { send, reads, source, result } = await worker();
  const path = '目录/笔记.md';
  send({
    type: 'catalog', generation: 1, drafts: [], changed: [], force: false,
    files: ['first', 'second'].map((key) => ({ path, key, size: 32, modified: 1 })),
  });
  send({ type: 'query', channel: 0, id: 1, text: 'path:目录/笔记.md content:测试', limit: 10 });
  await source({ first: '测试甲', second: '第二份\n测试乙' });
  expect(reads().map(({ paths }) => paths)).toEqual([['first', 'second']]);
  await vi.waitFor(() => expect(result(0)).toMatchObject({ total: 2, hits: [
    { path, key: 'first', location: { line: 1 } }, { path, key: 'second', location: { line: 2 } },
  ] }));
});

it('取消和替换频道时先执行已排队的其他查询', async () => {
  const { send, catalog, reads, source, results } = await worker();
  let resume = () => {};
  const paused = new Promise<void>((resolve) => { resume = resolve; });
  storeHooks.beforeGet.mockImplementationOnce(() => paused);
  catalog(1, ['A.md']);
  send({ type: 'query', channel: 0, id: 1, text: 'content:needle', limit: 20 });
  await source({ 'A.md': 'needle' });
  await vi.waitFor(() => expect(storeHooks.beforeGet).toHaveBeenCalledOnce());
  const published = results().length;
  send({ type: 'query', channel: 7, id: 1, text: 'file:A', limit: 20 });
  send({ type: 'query', channel: 8, id: 1, text: 'file:A', limit: 20 });
  send({ type: 'cancel', channel: 8 });
  send({ type: 'query', channel: 0, id: 2, text: 'file:A', limit: 20 });
  try {
    await vi.waitFor(() => expect(results().slice(published).map(({ channel, id }) => [channel, id])).toEqual([[7, 1], [0, 2]]));
  } finally {
    resume();
  }
  expect(reads()).toHaveLength(1);
});

it('目录变更屏蔽旧分页与原文回包并重跑未取消的查询', async () => {
  const { send, catalog, source, result, results, reads } = await worker();
  catalog(1, ['A.md']);
  send({ type: 'query', channel: 0, id: 1, text: 'content:needle', limit: 20 });
  send({ type: 'query', channel: 7, id: 1, text: 'content:needle', limit: 20 });
  const oldRead = await source({ 'A.md': 'needle' });
  await vi.waitFor(() => expect(result(7)).toMatchObject({ generation: 1, total: 1 }));

  const published = results().length;
  send({ type: 'cancel', channel: 7 });
  catalog(2, ['B.md', 'D.md']);
  catalog(1, ['C.md']);
  send({ type: 'limit', channel: 0, generation: 1, limit: 1 });
  send({ type: 'limit', channel: 7, generation: 2, limit: 40 });
  send({ type: 'source', id: oldRead, documents: [{ path: 'A.md', content: 'needle' }] });
  expect(results()).toHaveLength(published);
  await source({ 'B.md': 'needle', 'D.md': 'needle' });
  await vi.waitFor(() => expect(result(0)).toMatchObject({ generation: 2, total: 2, hits: [{ path: 'B.md' }, { path: 'D.md' }] }));
  expect(results().slice(published).every(({ generation, channel, hits }) =>
    generation === 2 && channel === 0 && hits.every(({ path }) => path !== 'A.md'))).toBe(true);
  expect(reads()).toHaveLength(2);
});

it('语法错误保留在自己的频道和代次内，并且不启动索引', async () => {
  const { send, catalog, reads, source, result } = await worker();
  send({ type: 'query', channel: 7, id: 2, text: 'content:"', limit: 20 });
  expect(result(7)).toMatchObject({ id: 2, total: 0, error: '短语缺少结束引号' });
  catalog(1, ['A.md']);
  expect(reads()).toEqual([]);
  expect(result(7)).toMatchObject({ generation: 1, id: 2, error: '短语缺少结束引号' });
  send({ type: 'query', channel: 0, id: 2, text: 'content:needle', limit: 20 });
  await source({ 'A.md': 'needle' });
  await vi.waitFor(() => expect(result(0)).toMatchObject({ generation: 1, hits: [{ path: 'A.md' }] }));
  expect(result(0)?.error).toBeUndefined();
});

it('保留目录前收到的查询，并忽略旧扫描迟到的原文', async () => {
  const { send, catalog, reads, source, results, result } = await worker();
  send({ type: 'query', channel: 7, id: 1, text: 'content:needle', limit: 20 });
  catalog(1, ['A.md']);
  await vi.waitFor(() => expect(reads()[0]?.paths).toEqual(['A.md']));
  const published = results().length;
  catalog(2, ['B.md']);
  await source({ 'A.md': 'needle' });
  await source({ 'B.md': 'needle' });
  await vi.waitFor(() => expect(result(7)).toMatchObject({ generation: 2, hits: [{ path: 'B.md' }] }));
  expect(results().slice(published).every(({ generation, hits }) =>
    generation === 2 && hits.every(({ path }) => path !== 'A.md'))).toBe(true);
});
