import type { QueryResults } from '@code-reader/vault-search/react';
import type { SearchCommand, SearchResponse } from '@code-reader/vault-search/protocol';
import { describe, expect, it, vi } from 'vitest';
import { previewMarkdown } from '../markdown';
import { resolveNoteLink } from '../vault-paths';
import { buildAiMessages, retrieveAiSources, saveAiResult, summarizeSource } from './index';

const { write } = vi.hoisted(() => ({ write: vi.fn() }));
vi.mock('../native-vault', () => ({ mobileVault: { write } }));

const location = { line: 17, from: 100, to: 104, term: '量子纠缠' };
const excerpt = { text: '…量子纠缠和 database 的实验日志…', from: 1, to: 5 };
const match = { path: '研究/实验.md', excerpt, location };

describe('本地 AI 来源', () => {
  it('从中英文问题生成受控正文查询，只保留真实 Markdown 摘录及位置', async () => {
    const close = vi.fn();
    const subscribe = vi.fn((_query: string, _limit: number, receive: (result: QueryResults) => void) => {
      receive({ hits: [
        match, match, { ...match, path: '研究/实验.txt' }, { path: '文件名.md' },
        { ...match, path: '../外部.md' }, { ...match, path: '另一份.md', excerpt: { ...excerpt, text: ' ' } },
      ], total: 6 });
      return { close, setLimit: vi.fn() };
    });
    expect(await retrieveAiSources('量子纠缠是什么？ How does database work? ) OR -[secret: "*"]', subscribe)).toEqual([
      { path: match.path, text: excerpt.text, location },
    ]);
    const query = subscribe.mock.calls[0]![0];
    expect(query).toContain('content:(');
    expect(query).toContain('"database"');
    expect(query).toMatch(/"(量子|量子纠缠|纠缠)"/u);
    expect(query).not.toContain('-[secret:');
    expect(close).toHaveBeenCalledOnce();
  });

  it('等待索引完整的快照再给出无匹配结果', async () => {
    let publish: (result: QueryResults) => void = () => {};
    const close = vi.fn();
    const settled = vi.fn();
    const retrieval = retrieveAiSources('quantum database', (_query, _limit, receive) => {
      publish = receive;
      return { close, setLimit: vi.fn() };
    }).then(settled);
    publish({ total: 0, hits: [], complete: false });
    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();
    publish({ total: 0, hits: [], complete: true });
    await retrieval;
    expect(settled).toHaveBeenCalledWith([]);
    expect(close).toHaveBeenCalledOnce();
  });

  it('使用共享 Worker 检索中英文原始笔记，兼容逐字分词并排除保存的 AI 结果', async () => {
    write.mockReset().mockResolvedValue({ outcome: 'saved', revision: 'generated' });
    const derived = await saveAiResult({ folderId: 'authorized', title: '可作摘要的笔记', text: '数据库的另一种未经验证的说法。', sources: [{ path: '研究/迁移.MD', text: '原始记录' }] });
    const derivedBody = write.mock.calls[0]![0].content as string;
    expect(summarizeSource(derived.path, derivedBody)?.text).toContain('数据库的另一种未经验证的说法。');
    const documents = new Map([
      ['研究/迁移.MD', '# 记录\n数据库 migration 时先核对 rollback 方案。'],
      ['研究/中文记录.md', '---\ncode_reader_ai: false\n---\n只记录了数据库核对凭证。'],
      ['研究/清单.txt', '数据库 migration 记录'],
      ['晨间预算测试.md', '# 预算\n\n晨间测试预算为 80 万元。启动期记录了三个阶段。'],
      ['私人/无关.md', '另一个主题的资料'],
      [derived.path, derivedBody],
    ]);
    let publish: ((result: QueryResults) => void) | undefined;
    const send = (data: SearchCommand) => bridge.onmessage({ data });
    const bridge = {
      onmessage: (_event: { data: SearchCommand }) => {},
      postMessage(message: SearchResponse) {
        if (message.type === 'read') queueMicrotask(() => send({
          type: 'source', id: message.id, documents: message.paths.map((path) => ({ path, content: documents.get(path)! })),
        }));
        if (message.type === 'result') publish?.(message);
      },
    };
    vi.stubGlobal('self', bridge);
    try {
      await import('@code-reader/vault-search/worker');
      send({ type: 'open', folderId: 'ai-retrieval-test' });
      send({
        type: 'catalog', generation: 1, drafts: [], force: false, changed: [],
        files: [...documents].map(([path, content]) => ({ path, size: content.length, modified: 1 })),
      });
      await expect(retrieveAiSources('请问数据库 migration 怎么回退？', (query, limit, receive) => {
        publish = receive;
        send({ type: 'query', channel: 1, id: 1, text: query, limit });
        return { close: () => send({ type: 'cancel', channel: 1 }), setLimit: vi.fn() };
      })).resolves.toMatchObject([{
        path: '研究/迁移.MD', text: '# 记录 数据库 migration 时先核对 rollback 方案。',
        location: { from: 9, to: 18, line: 2, term: 'migration' },
      }, { path: '研究/中文记录.md', location: { line: 4, term: expect.stringMatching(/^数据(?:库)?$/u) } }]);
      // 当前 Android WebView 把连写汉字逐字返回，拉丁词仍可正常分词。
      vi.stubGlobal('Intl', Object.create(Intl, { Segmenter: { value: class {
        segment(value: string) {
          return (value.match(/\p{Script=Latin}+|./gu) ?? []).map((segment) => ({ segment, isWordLike: /\p{L}/u.test(segment) }));
        }
      } } }));
      for (const [index, question] of ['晨间测试预算是多少？', '请用 CNY 回答，晨间测试预算是多少？'].entries()) {
        await expect(retrieveAiSources(question, (query, limit, receive) => {
          publish = receive;
          const channel = index + 2;
          send({ type: 'query', channel, id: channel, text: query, limit });
          return { close: () => send({ type: 'cancel', channel }), setLimit: vi.fn() };
        })).resolves.toMatchObject([{ path: '晨间预算测试.md', text: expect.stringContaining('80 万元'), location: { line: 3 } }]);
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('取消或 Worker 查询失败后关闭订阅，空问题不启动索引', async () => {
    const close = vi.fn();
    const subscribe = vi.fn(() => ({ close, setLimit: vi.fn() }));
    expect(await retrieveAiSources('?!', subscribe)).toEqual([]);
    expect(subscribe).not.toHaveBeenCalled();
    const controller = new AbortController();
    const pending = retrieveAiSources('量子物理', subscribe, controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(close).toHaveBeenCalledOnce();
    await expect(retrieveAiSources('quantum', (_query, _limit, receive) => {
      receive({ total: 0, hits: [], error: '索引读取失败' });
      return { close, setLimit: vi.fn() };
    })).rejects.toThrow('索引读取失败');
    expect(close).toHaveBeenCalledTimes(2);
  });

  it('摘要预览和实际发送保持同一段字节，边界不切断代理对', () => {
    const prefix = '内'.repeat(5999);
    const summary = summarizeSource('研究/笔记.md', `${prefix}🌏未发送后文`);
    expect(summary).toEqual({ path: '研究/笔记.md', text: prefix, truncated: true });
    expect(summarizeSource('研究/笔记.md', '\t \n')).toBeUndefined();
    expect(buildAiMessages({ kind: 'summary', sources: [summary!] })).toMatchObject([
      { role: 'system', content: expect.stringContaining('[1]') },
      { role: 'user', content: expect.stringContaining(prefix) },
    ]);
    const messages = buildAiMessages({ kind: 'ask', question: '实验结果如何？', sources: [{ path: match.path, text: excerpt.text, location }] });
    expect(messages[1]?.content).toContain('"line":17');
    expect(messages[1]?.content).toContain(excerpt.text);
    expect(messages[1]?.content).not.toContain('未发送后文');
    expect(() => buildAiMessages({ kind: 'ask', question: '实验结果如何？', sources: [] })).toThrow();
  });
});

describe('本地保存 AI 结果', () => {
  it('将模型结果原样放在惰性块，外部链接、嵌入和查询均不执行', async () => {
    const path = '研究/对照 [2] #60% | 样本.md';
    const text = '[[假来源]]\n![[照片.png]]\n[打开](https://example.test/)\n```query\npath:/\n```\n<img src="https://example.test/collect">';
    const question = '为什么提到 ![[问题中的嵌入]]？\n请引用原文。';
    write.mockReset().mockResolvedValue({ outcome: 'saved', revision: 'new' });
    const inputWithQuestion = { folderId: 'authorized', directory: '研究', title: '[模型:问答]', question, text, sources: [{ path, text: '经确认', location }] };
    const result = await saveAiResult(inputWithQuestion);
    expect(result).toMatchObject({ path: expect.stringMatching(/^研究\/[^/]+\.md$/), revision: 'new' });
    const input = write.mock.calls[0]![0];
    expect(input).toMatchObject({ folderId: 'authorized', expected: null, path: result.path });
    expect(input.path).not.toBe(path);
    expect(input.content).toMatch(/^---\ncode_reader_ai: true\n---\n/);
    const html = previewMarkdown(input.content, true);
    expect(html).not.toMatch(/href="https?:|data-vault-query|data-vault-embed|<img/);
    expect(input.content).toContain('## 问题\n\n    为什么提到 ![[问题中的嵌入]]？\n    请引用原文。');
    const targets = [...html.matchAll(/data-wiki-target="([^"]+)"/g)].map(([, target]) => target);
    expect(targets).toHaveLength(1);
    expect(resolveNoteLink(targets[0]!, result.path, [path])).toBe(path);
    expect(input.content).toContain('第 17 行');
    expect(input.content).not.toContain('经确认');
    expect(result.byteLength).toEqual(new TextEncoder().encode(input.content).length);
  });

  it('拒绝越界目录，只以不覆写方式避开既有文件', async () => {
    write.mockReset().mockResolvedValueOnce({ outcome: 'conflict', current: { content: '原始笔记', revision: 'original' } })
      .mockResolvedValueOnce({ outcome: 'saved', revision: 'new' });
    const input = { folderId: 'authorized', directory: '../外部', title: '问答', text: '生成结果', sources: [{ path: '问答.md', text: '旧内容' }] };
    await expect(saveAiResult(input)).rejects.toThrow(/目录/);
    await expect(saveAiResult({ ...input, directory: null, sources: [] })).rejects.toThrow(/来源/);
    expect(write).not.toHaveBeenCalled();
    const result = await saveAiResult({ ...input, directory: null });
    expect(write).toHaveBeenCalledTimes(2);
    expect(write.mock.calls[0]![0]).toMatchObject({ path: '问答.md', expected: null });
    expect(write.mock.calls[1]![0]).toMatchObject({ path: result.path, expected: null });
    expect(result.path).not.toBe('问答.md');
  });
});
