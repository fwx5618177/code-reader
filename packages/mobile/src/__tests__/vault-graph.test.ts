import { describe, expect, it, vi } from 'vitest';
import { VaultLinkIndex, graphView } from '../graph/vault-link-index';
import type { VaultEntry } from '../native-vault';
import { createVaultFileResolver } from '../reading-links';

const board = JSON.stringify({ nodes: [
  { id: 'a', type: 'file', file: '工作/甲.md', x: 0, y: 0, width: 100, height: 100 },
  { id: 'b', type: 'text', text: '[[B]]', x: 0, y: 0, width: 100, height: 100 },
], edges: [] });

function fixture(documents: Record<string, string>) {
  const entries = Object.keys(documents).map((path): VaultEntry => ({ path, modified: 1, size: 8 }));
  const read = vi.fn(async ({ path }: { folderId: string; path: string }) => {
    if (documents[path] === undefined) throw new Error('文件已移走');
    return { content: documents[path], revision: '0' };
  });
  return { entries, read, index: new VaultLinkIndex('folder', read) };
}

describe('移动图谱和反向链接索引', () => {
  it('用同一组解析结果连接别名、相对 Markdown、画布和附件，忽略代码与外链', async () => {
    const { entries, index, read } = fixture({
      '工作/甲.md': '[[B|乙]] [[. /无]] [[缺页]] [乙](../乙.md#section) ![附图](../图.png) `[[代码]]` [网页](https://example.org)',
      '乙.md': '---\naliases: ["B"]\n---\n[[工作/甲]]',
      '画布/计划.canvas': board,
      '独立.md': '# 独立',
      '图.png': '',
    });
    const snapshot = await index.update(entries, new AbortController().signal);
    expect(snapshot.incoming.get('乙.md')).toEqual(['工作/甲.md', '画布/计划.canvas']);
    expect(snapshot.incoming.get('工作/甲.md')).toEqual(['乙.md', '画布/计划.canvas']);
    expect(snapshot.resolve('B', '工作/甲.md')).toBe('乙.md');
    expect(snapshot.incoming.get('图.png')).toEqual(['工作/甲.md']);
    expect(read.mock.calls.some(([input]) => input.path === '图.png')).toBe(false);
    const graph = graphView(snapshot, { attachments: false, orphans: false, unresolved: true });
    expect(graph.nodes.map(({ title }) => title)).toEqual(expect.arrayContaining(['甲', '乙', '计划', '缺页']));
    for (const hidden of ['代码', '独立', '图.png', 'https://example.org']) {
      expect(graph.nodes.map(({ title }) => title)).not.toContain(hidden);
    }
    expect(graph.edges.filter(({ source, target }) => [source, target].every((id) => ['工作/甲.md', '乙.md'].includes(id)))).toHaveLength(1);
  });

  it('在过滤后的图上按双向距离裁剪并重算连接数', async () => {
    const { entries, index } = fixture({
      'A.md': '# A', 'B.md': '[[A]]', 'C.md': '[[B]]', 'D.md': '[[C]]', '孤点.md': '# 孤点',
    });
    const snapshot = await index.update(entries, new AbortController().signal);
    const options = { attachments: false, orphans: false, unresolved: false, focus: 'A.md' };
    expect(graphView(snapshot, { ...options, depth: 1 }).nodes.map(({ id, degree }) => [id, degree])).toEqual([['A.md', 1], ['B.md', 1]]);
    expect(graphView(snapshot, { ...options, depth: 2 }).nodes.map(({ id, degree }) => [id, degree])).toEqual([['A.md', 1], ['B.md', 2], ['C.md', 1]]);
    expect(graphView(snapshot, { ...options, focus: '孤点.md' }).nodes.map(({ id }) => id)).toEqual(['孤点.md']);
  });

  it('显式的附件地址、画布原文件路径及带 YAML 注释的别名和打开文件使用同一解析结果', async () => {
    const { entries, index } = fixture({
      'A.md': '[[cover.png]] [[Other Name]]',
      'cover.png.md': '# 同名笔记',
      'cover.png': '',
      'B.md': '---\naliases:\n  - Other Name # 我的备注\n---\n# B',
      '画布.canvas': JSON.stringify({ nodes: [
        { id: 'b', type: 'file', file: 'B', x: 0, y: 0, width: 100, height: 100 },
      ], edges: [] }),
    });
    const links = await index.update(entries, new AbortController().signal);
    const resolveFile = createVaultFileResolver(entries.map(({ path }) => path));
    expect(resolveFile('cover.png', 'A.md')).toBe('cover.png');
    expect(links.incoming.get('cover.png')).toEqual(['A.md']);
    expect(links.incoming.get('cover.png.md')).toBeUndefined();
    expect(links.incoming.get('B.md')).toEqual(['A.md']);
    expect(links.resolve('Other Name', 'A.md')).toBe('B.md');
  });

  it('重用未变文件，只读回编辑过的文件，目标新增或移走后重新解析', async () => {
    const data = { 'A.md': '[[B]]', 'C.md': '# C', 'B.md': '# B' };
    const { entries, index, read } = fixture(data);
    const signal = new AbortController().signal;
    const withoutB = entries.slice(0, 2);
    expect((await index.update(withoutB, signal)).incoming.get('B.md')).toBeUndefined();
    expect((await index.update(entries, signal)).incoming.get('B.md')).toEqual(['A.md']);
    data['A.md'] = '[[C]]';
    const updated = await index.update([{ ...entries[0]!, modified: 2 }, entries[1]!], signal);
    expect(updated.incoming.get('C.md')).toEqual(['A.md']);
    expect(updated.incoming.get('B.md')).toBeUndefined();
    expect(read.mock.calls.map(([{ path }]) => path)).toEqual(['A.md', 'C.md', 'B.md', 'A.md']);
  });

  it('用户刷新和应用内保存能够识别时间戳及大小都没有变化的内容', async () => {
    const data = { 'A.md': '[[B]]', 'B.md': '', 'C.md': '' };
    const { entries, index } = fixture(data);
    const signal = new AbortController().signal;
    expect((await index.update(entries, signal)).incoming.get('B.md')).toEqual(['A.md']);
    data['A.md'] = '[[C]]';
    index.invalidate('A.md');
    expect((await index.update(entries, signal)).incoming.get('C.md')).toEqual(['A.md']);
    data['B.md'] = '[[A]]';
    index.invalidate();
    expect((await index.update(entries, signal)).incoming.get('A.md')).toEqual(['B.md']);
  });

  it('中止旧目录的扫描时保留新扫描结果，暂时无法读取的文件在下次扫描重试', async () => {
    const entries = [{ path: 'A.md', modified: 1, size: 1 }, { path: 'B.md', modified: 1, size: 1 }];
    let release = () => {};
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    const read = vi.fn()
      .mockImplementationOnce(async () => { await waiting; return { content: '[[过期]]', revision: '0' }; })
      .mockRejectedValueOnce(new Error('移走'))
      .mockResolvedValue({ content: '[[A]]', revision: '1' });
    const index = new VaultLinkIndex('folder', read);
    const old = new AbortController();
    Object.defineProperty(old.signal, 'throwIfAborted', { value: undefined });
    const first = expect(index.update(entries.slice(0, 1), old.signal)).rejects.toMatchObject({ name: 'AbortError' });
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
    old.abort();
    const signal = new AbortController().signal;
    expect((await index.update(entries, signal)).unreadable).toEqual(['A.md']);
    release();
    await first;
    expect((await index.update(entries, signal)).unreadable).toEqual([]);
    expect(read).toHaveBeenCalledTimes(4);
  });
});
