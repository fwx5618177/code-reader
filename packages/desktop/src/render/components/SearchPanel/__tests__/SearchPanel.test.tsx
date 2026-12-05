// ================================
// 全局搜索测试：结果合并分组、摘要高亮拆分、过期响应丢弃、精确查找
// ================================

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { SubscribeQuery } from '@code-reader/vault-search/react';
import type { HybridSearchResult } from '../../../types/electron';
import type { DocumentSearchResult } from '../../../lib/writing';
import { VaultQueryContext } from '../../../lib/vault-query/context';
import { mergeSearchResults } from '../search-results';
import { Snippet } from '../Snippet';
import { highlight } from '../../../../shared/search-highlight';
import { lineSegments } from '../exact-search';
import { DocumentEditorManager, getEditorManager } from '../../../lib/core/editor-model/editor-manager';
import SearchPanel from '..';

const searchDocuments = vi.fn();
vi.mock('../../../lib/writing', () => ({ useWritingService: () => ({ search: searchDocuments }) }));

const databaseAll = vi.fn();
vi.mock('../../../services/database', () => ({ databaseService: { all: (...args: unknown[]) => databaseAll(...args) } }));

const doc = (id: string, title: string, snippet = ''): DocumentSearchResult => ({
  id,
  documentId: id,
  title,
  snippet,
  highlights: [],
  score: 1,
});

const hit = (itemId: string, type: string, title = itemId, snippet?: string): HybridSearchResult => ({
  itemId,
  type,
  title,
  snippet,
  similarity: 0,
  combinedScore: 1,
  createdAt: '',
});

describe('mergeSearchResults', () => {
  it('写作结果在前，混合检索中的笔记补入文档组并去重，其余类型归入知识条目', () => {
    const groups = mergeSearchResults(
      [doc('d1', '写作一', '<mark>关键</mark>词')],
      [hit('d1', 'note'), hit('n2', 'note', '另一篇'), hit('w1', 'webpage', '剪藏', '摘要'), hit('a1', 'audio')]
    );
    expect(groups.documents.map((h) => h.id)).toEqual(['d1', 'n2']);
    expect(groups.documents[0]).toMatchObject({ title: '写作一', type: 'note', group: 'documents' });
    expect(groups.knowledge).toEqual([
      { id: 'w1', title: '剪藏', type: 'webpage', snippet: '摘要', group: 'knowledge' },
      { id: 'a1', title: 'a1', type: 'audio', snippet: '', group: 'knowledge' },
    ]);
  });

  it('空标题显示为“无标题”，未知类型按文件展示', () => {
    const groups = mergeSearchResults([doc('d1', '')], [hit('x', 'unknown', '')]);
    expect(groups.documents[0].title).toBe('无标题');
    expect(groups.knowledge[0]).toMatchObject({ title: '无标题', type: 'file' });
  });
});

describe('Snippet', () => {
  it('高亮片段渲染为 <mark>，正文里的尖括号按文字显示、不会被当成标记或 HTML', () => {
    const { container } = render(
      <Snippet snippet={`前${highlight('命中')} <mark>原文</mark>\n<img src=x onerror=alert(1)> ${highlight('再次')}`} />
    );
    expect([...container.querySelectorAll('mark')].map((mark) => mark.textContent)).toEqual(['命中', '再次']);
    expect(container.textContent).toBe('前命中 <mark>原文</mark> <img src=x onerror=alert(1)> 再次');
    expect(container.querySelector('img')).toBeNull();
  });
});

describe('SearchPanel', () => {
  const hybrid = vi.fn();

  beforeEach(() => {
    vi.useFakeTimers();
    Element.prototype.scrollIntoView = vi.fn();
    Object.defineProperty(window, 'electron', { configurable: true, value: { search: { hybrid } } });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function renderPanel() {
    const props = {
      isOpen: true,
      onClose: vi.fn(),
      onOpenItem: vi.fn(),
    };
    render(<SearchPanel {...props} />);
    return props;
  }

  it('在全局搜索面板提供知识库查询入口和语法提示', () => {
    renderPanel();
    fireEvent.click(screen.getByRole('tab', { name: '知识库查询' }));
    expect(screen.getByText('查询语法')).toBeTruthy();
    expect(screen.queryByTitle('按类型筛选')).toBeNull();
  });

  function renderVaultPanel() {
    const requests: Array<{
      receive: Parameters<SubscribeQuery>[2];
      close: ReturnType<typeof vi.fn>;
      setLimit: ReturnType<typeof vi.fn>;
    }> = [];
    const subscribe = vi.fn((_query: string, _limit: number, receive: Parameters<SubscribeQuery>[2]) => {
      const request = { receive, close: vi.fn(), setLimit: vi.fn() };
      requests.push(request);
      return request;
    });
    const open = vi.fn();
    const describeResult = vi.fn((path: string) => ({
      id: path, title: path.slice(path.lastIndexOf('/') + 1), type: 'webpage' as const,
    }));
    const props = { isOpen: true, onClose: vi.fn(), onOpenItem: vi.fn() };
    const context = {
      subscribe,
      describe: describeResult,
      open,
    };
    const panel = (isOpen: boolean) => <VaultQueryContext.Provider value={context}>
      <SearchPanel {...props} isOpen={isOpen} />
    </VaultQueryContext.Provider>;
    const renderResult = render(panel(true));
    return { subscribe, open, props, requests, renderResult, panel, describeResult };
  }

  it('查询结果显示路径、源码行和高亮，并按页加载及键盘打开', async () => {
    const { subscribe, requests, open, props, renderResult } = renderVaultPanel();
    const input = screen.getByLabelText('搜索');
    fireEvent.click(screen.getByTitle('按类型筛选'));
    fireEvent.click(screen.getByRole('button', { name: '笔记' }));
    fireEvent.change(input, { target: { value: 'tag:#研究' } });
    fireEvent.click(screen.getByRole('tab', { name: '知识库查询' }));
    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(subscribe).toHaveBeenCalledWith('tag:#研究', expect.any(Number), expect.any(Function));
    expect(hybrid).not.toHaveBeenCalled();
    expect(databaseAll).not.toHaveBeenCalled();

    const location = { from: 7, to: 9, line: 3, term: '研究' };
    const hits = [
      { path: '项目/甲.md', location, excerpt: { text: '待办 研究 <img src=x>', from: 3, to: 5 } },
      { path: '项目/乙.md', location },
    ];
    act(() => requests[0]!.receive({ hits, total: 3 }));
    expect(screen.getByText('项目/甲.md')).toBeTruthy();
    expect(screen.getAllByText('第 3 行')).toHaveLength(2);
    expect(renderResult.container.querySelector('mark')?.textContent).toBe('研究');
    expect(renderResult.container.querySelector('img')).toBeNull();

    fireEvent.keyDown(input, { key: 'ArrowDown' });
    const more = screen.getByRole('button', { name: '显示更多' });
    more.focus();
    fireEvent.click(more);
    expect(document.activeElement).toBe(input);
    expect(requests[0]!.setLimit).toHaveBeenCalledWith(3);
    expect(subscribe).toHaveBeenCalledTimes(1);
    act(() => requests[0]!.receive({ hits: [...hits, { path: '项目/丙.md' }], total: 3 }));
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(open).toHaveBeenCalledWith('项目/乙.md', location);
    expect(props.onOpenItem).not.toHaveBeenCalled();
    expect(props.onClose).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: '清空' }));
    expect(screen.getByRole('button', { name: 'tag:#研究' })).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: '全文' }));
    expect(screen.getByRole('button', { name: '清除筛选' })).toBeTruthy();
  });

  it('托管库同路径命中各自保留身份并独立打开', async () => {
    const { requests, open, describeResult } = renderVaultPanel();
    describeResult.mockImplementation((id) => ({ id, title: `条目 ${id}`, type: 'webpage' }));
    fireEvent.click(screen.getByRole('tab', { name: '知识库查询' }));
    const input = screen.getByLabelText('搜索');
    fireEvent.change(input, { target: { value: '研究' } });
    await act(async () => vi.advanceTimersByTimeAsync(300));

    const path = '项目/重名.md';
    const first = { key: 'managed-1', path, location: { from: 1, to: 3, term: '研究', line: 2 } };
    const second = { key: 'managed-2', path, location: { from: 4, to: 6, term: '研究', line: 4 } };
    act(() => requests[0]!.receive({ hits: [first, second], total: 2 }));
    expect(screen.getAllByText(path)).toHaveLength(2);
    const firstTitle = screen.getByText('条目 managed-1');
    act(() => requests[0]!.receive({ hits: [second, first], total: 2 }));
    expect(screen.getByText('条目 managed-1')).toBe(firstTitle);

    fireEvent.click(firstTitle);
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(open.mock.calls).toEqual([[first.key, first.location], [second.key, second.location]]);
  });

  it('文本变化和关闭面板后取消订阅，语法错误不被旧结果覆盖', async () => {
    const { subscribe, requests, renderResult, panel } = renderVaultPanel();
    const input = screen.getByLabelText('搜索');
    fireEvent.click(screen.getByRole('tab', { name: '知识库查询' }));
    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(subscribe).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: 'old' } });
    await act(async () => vi.advanceTimersByTimeAsync(300));
    fireEvent.change(input, { target: { value: 'content:"' } });
    expect(requests[0]!.close).toHaveBeenCalledOnce();
    await act(async () => vi.advanceTimersByTimeAsync(300));
    act(() => requests[1]!.receive({ hits: [], total: 0, error: '短语缺少结束引号' }));
    act(() => requests[0]!.receive({ hits: [{ path: '旧结果.md' }], total: 1 }));
    expect(screen.getByRole('alert').textContent).toBe('短语缺少结束引号');
    expect(screen.queryByText('旧结果.md')).toBeNull();

    renderResult.rerender(panel(false));
    expect(requests[1]!.close).toHaveBeenCalledOnce();
    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(subscribe).toHaveBeenCalledTimes(2);
  });

  it('输入法组词期间不订阅也不处理回车或退出键', async () => {
    const { subscribe, requests, open, props } = renderVaultPanel();
    const input = screen.getByLabelText('搜索');
    fireEvent.click(screen.getByRole('tab', { name: '知识库查询' }));
    fireEvent.compositionStart(input);
    fireEvent.change(input, { target: { value: 'tag:#yanjiu' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.keyDown(input, { key: 'Escape' });
    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(subscribe).not.toHaveBeenCalled();
    expect(props.onClose).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: 'tag:#研究' } });
    fireEvent.compositionEnd(input);
    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(subscribe).toHaveBeenCalledWith('tag:#研究', expect.any(Number), expect.any(Function));
    act(() => requests[0]!.receive({ hits: [{ path: '项目/甲.md' }], total: 1 }));
    fireEvent.click(within(screen.getByRole('listbox', { name: '知识库查询结果' })).getByRole('option'));
    expect(open).toHaveBeenCalledWith('项目/甲.md', undefined);
  });

  it('防抖后同时搜索两路，分组展示，打开时交由调用方按条目类型路由', async () => {
    searchDocuments.mockResolvedValue([doc('d1', '写作文档A')]);
    hybrid.mockResolvedValue([hit('w1', 'webpage', '网页B'), hit('p1', 'document', '论文C')]);
    const props = renderPanel();

    fireEvent.change(screen.getByLabelText('搜索'), { target: { value: 'react' } });
    expect(hybrid).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(searchDocuments).toHaveBeenCalledTimes(1);
    expect(hybrid).toHaveBeenCalledWith('react', { limit: 30 });

    expect(screen.getByRole('group', { name: '写作文档' }).textContent).toContain('写作文档A');
    // PDF 等文档附件不是写作文档
    expect(screen.getByRole('group', { name: '写作文档' }).textContent).not.toContain('论文C');
    expect(screen.getByRole('group', { name: '知识条目' }).textContent).toContain('网页B');

    fireEvent.click(screen.getByText('网页B'));
    expect(props.onOpenItem).toHaveBeenCalledWith('w1', undefined);
    expect(props.onClose).toHaveBeenCalled();

    // 键盘：第一项为写作文档
    fireEvent.keyDown(screen.getByLabelText('搜索'), { key: 'Enter' });
    expect(props.onOpenItem).toHaveBeenLastCalledWith('d1', undefined);
  });

  it('知识库搜索失败时仍展示写作文档结果', async () => {
    searchDocuments.mockResolvedValue([doc('d1', '写作文档A')]);
    hybrid.mockRejectedValue(new Error('db'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    renderPanel();

    fireEvent.change(screen.getByLabelText('搜索'), { target: { value: 'x' } });
    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(screen.getByText('写作文档A')).toBeTruthy();
  });

  it('丢弃过期响应：先发出的慢请求不会覆盖新查询的结果', async () => {
    searchDocuments.mockResolvedValue([]);
    let resolveSlow: (value: HybridSearchResult[]) => void = () => {};
    hybrid
      .mockImplementationOnce(() => new Promise((resolve) => (resolveSlow = resolve)))
      .mockResolvedValueOnce([hit('new', 'webpage', '新结果')]);
    renderPanel();

    const input = screen.getByLabelText('搜索');
    fireEvent.change(input, { target: { value: 'old' } });
    await act(async () => vi.advanceTimersByTimeAsync(300));
    fireEvent.change(input, { target: { value: 'new' } });
    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(screen.getByText('新结果')).toBeTruthy();

    await act(async () => resolveSlow([hit('old', 'webpage', '旧结果')]));
    expect(screen.queryByText('旧结果')).toBeNull();
    expect(screen.getByText('新结果')).toBeTruthy();
  });

  describe('精确查找', () => {
    const ROWS = [
      { id: 'n1', title: '笔记.md', type: 'note', content: '# 标题\n\nTODO: 第一处\n\n```js\nconst todo = 1;\n```' },
      { id: 'w1', title: '剪藏', type: 'webpage', content: '网页正文 TODO' },
      { id: 't1', title: '记录.txt', type: 'note', content: '一\n二 TODO' },
    ];

    async function exactSearchFor(query: string) {
      fireEvent.click(screen.getByRole('tab', { name: '精确' }));
      fireEvent.change(screen.getByLabelText('搜索'), { target: { value: query } });
      await act(async () => vi.advanceTimersByTimeAsync(300));
    }

    it('逐行列出命中，打开时带上源码行与顶层块；全文检索不运行', async () => {
      databaseAll.mockResolvedValue(ROWS);
      const props = renderPanel();
      await exactSearchFor('todo');

      expect(hybrid).not.toHaveBeenCalled();
      const note = screen.getByRole('group', { name: '笔记' });
      expect(note.querySelectorAll('[role="option"]')).toHaveLength(2);
      expect(note.querySelector('mark')?.textContent).toBe('TODO');

      fireEvent.click(screen.getByText('const', { exact: false }));
      expect(props.onOpenItem).toHaveBeenCalledWith('n1', { line: 6, block: 2 });

      // 纯文本笔记一行一段；键盘回车打开第一行命中
      fireEvent.keyDown(screen.getByLabelText('搜索'), { key: 'Enter' });
      expect(props.onOpenItem).toHaveBeenLastCalledWith('n1', { line: 3, block: 1 });
      expect(screen.getByRole('group', { name: '记录' }).textContent).toContain('二 TODO');
    });

    it('区分大小写开关生效；无效正则显示错误提示', async () => {
      databaseAll.mockResolvedValue(ROWS);
      renderPanel();
      await exactSearchFor('todo');
      fireEvent.click(screen.getByRole('button', { name: '区分大小写' }));
      await act(async () => vi.advanceTimersByTimeAsync(300));
      expect(screen.getAllByRole('option')).toHaveLength(1);

      fireEvent.click(screen.getByRole('button', { name: '正则表达式' }));
      fireEvent.change(screen.getByLabelText('搜索'), { target: { value: '(todo' } });
      await act(async () => vi.advanceTimersByTimeAsync(300));
      expect(screen.getByRole('alert').textContent).toContain('无效的正则表达式');
    });

    it('编辑中尚未保存的内容参与查找：覆盖数据库中的旧正文，数据库正文为空的条目也能找到', async () => {
      const executor = { save: vi.fn(async () => ({ success: true }) as never) };
      const manager = getEditorManager();
      manager.acquire('n1', { initialTitle: '笔记.md', initialContent: ROWS[0].content, executor, autoSaveEnabled: false }).instance.model.updateContent('已改写为 UNSAVED');
      manager.acquire('e1', { initialTitle: '新建.md', initialContent: '', executor, autoSaveEnabled: false }).instance.model.updateContent('草稿 UNSAVED');
      databaseAll.mockImplementation(async (sql: string) =>
        sql.includes('id IN') ? [{ id: 'e1', title: '新建.md', type: 'note' }] : ROWS
      );
      try {
        renderPanel();
        await exactSearchFor('unsaved');
        expect(screen.getByRole('group', { name: '笔记' }).textContent).toContain('已改写为 UNSAVED');
        expect(screen.getByRole('group', { name: '新建' }).textContent).toContain('草稿 UNSAVED');
        expect(screen.queryByText('第一处', { exact: false })).toBeNull();
      } finally {
        DocumentEditorManager.resetInstance();
      }
    });

    it('lineSegments：长行截取命中附近，命中部分高亮', () => {
      const text = 'x'.repeat(300) + 'HIT' + 'y'.repeat(300);
      const segments = lineSegments(text, [{ start: 300, end: 303, matchedText: 'HIT' }], 100);
      expect(segments[0]).toEqual({ text: '…', highlight: false });
      expect(segments.find((segment) => segment.highlight)?.text).toBe('HIT');
      expect(segments.at(-1)).toEqual({ text: '…', highlight: false });
    });
  });
});
