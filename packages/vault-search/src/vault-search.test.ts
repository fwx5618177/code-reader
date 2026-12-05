import { describe, expect, it, vi } from 'vitest';
import { VaultSearch, type CachedNote, type CachedSource, type IndexStore, type SearchFile } from './vault-search.js';
import { parseQuery } from './search-query.js';
import { locationAt, sourceMatch } from './search-text.js';
import { analyzeMarkdown } from './markdown-search.js';

function storage(): IndexStore {
  const entries = new Map<string, CachedNote>();
  const sources = new Map<string, CachedSource>();
  return {
    metadata: async () => Array.from(entries.values(), ({ content: _content, ...info }) => info),
    get: async (paths) => paths.map((path) => sources.get(path)),
    write: async (rows) => {
      for (const row of rows) {
        entries.set(row.path, row);
        sources.set(row.path, { content: row.content });
      }
    },
    writeMarkdown: async (rows) => {
      const saved = new Set<string>();
      for (const { path, content, markdown } of rows) {
        const entry = entries.get(path);
        if (entry?.content !== content) continue;
        entries.set(path, { ...entry, markdownFields: markdown.fields });
        sources.set(path, { content, markdown });
        saved.add(path);
      }
      return saved;
    },
    remove: async (paths) => {
      for (const path of paths) {
        entries.delete(path);
        sources.delete(path);
      }
    },
  };
}

const batchReader = (read: (path: string) => Promise<string>) => async (paths: readonly string[]) => {
  const documents = new Map<string, string>();
  for (const path of paths) {
    try { documents.set(path, await read(path)); } catch { /* 模拟文件提供方无法打开一个文件。 */ }
  }
  return documents;
};
const entry = (path: string, modified = 1): SearchFile => ({ path, modified, size: 10 });

describe('知识库正文索引', () => {
  it('用强版本区别时间和大小相同的托管原文，识别标为 Markdown 的无扩展名条目', async () => {
    const store = storage();
    const signal = new AbortController().signal;
    const file = { ...entry('项目/托管笔记'), markdown: true };
    const previous = new VaultSearch(store, batchReader(async () => '#old-tag'));
    await previous.update([{ ...file, revision: 'previous' }], [], false, signal);
    const read = vi.fn(async () => '#new-tag');
    const reopened = new VaultSearch(store, batchReader(read));
    await reopened.update([{ ...file, revision: 'next' }], [], false, signal);
    expect(read).toHaveBeenCalledOnce();
    expect(await reopened.find(parseQuery('tag:old-tag'), signal)).toEqual([]);
    expect((await reopened.find(parseQuery('tag:new-tag'), signal))[0]?.location?.term).toBe('#new-tag');
    read.mockClear();
    await new VaultSearch(store, batchReader(read)).update([{ ...file, revision: 'next' }], [], false, signal);
    expect(read).not.toHaveBeenCalled();
  });

  it('通过显式正文类型将没有扩展名的托管附件保留在名称搜索中', async () => {
    const signal = new AbortController().signal;
    const read = vi.fn(async () => '不应被索引');
    const index = new VaultSearch(storage(), batchReader(read));
    const progress = await index.update([{ ...entry('托管附件'), body: false }], [], false, signal);
    expect(progress.total).toBe(0);
    expect(await index.find(parseQuery('content:索引'), signal)).toEqual([]);
    expect(await index.find(parseQuery('file:附件'), signal)).toEqual([{ path: '托管附件' }]);
    expect(read).not.toHaveBeenCalled();
  });

  it('分别缓存与定位同路径条目，仍用原路径筛选', async () => {
    const store = storage();
    const signal = new AbortController().signal;
    const path = '项目/计划.md';
    const files = [{ ...entry(path), key: 'first' }, { ...entry(path), key: 'second' }];
    const source = new Map([['first', '预算甲'], ['second', '标题\n预算乙']]);
    const read = vi.fn(batchReader(async (key) => source.get(key)!));
    const index = new VaultSearch(store, read);
    await index.update(files, [], false, signal);
    expect(read.mock.calls.map(([keys]) => keys)).toEqual([['first', 'second']]);
    const hits = await index.find(parseQuery('path:项目/计划.md content:预算'), signal);
    expect(hits).toMatchObject([
      { key: 'first', path, location: { from: 0, line: 1 } },
      { key: 'second', path, location: { from: 3, line: 2 } },
    ]);
    expect(await index.find(parseQuery('path:second'), signal)).toEqual([]);
    expect(await index.find(parseQuery('file:计划.md'), signal)).toEqual([{ path, key: 'first' }, { path, key: 'second' }]);

    read.mockClear();
    source.set('first', '预算丙');
    const reopened = new VaultSearch(store, read);
    await reopened.update(files, [{ path, key: 'second', content: '预算丁' }], false, signal, undefined, new Set(['first']));
    expect(read.mock.calls.map(([keys]) => keys)).toEqual([['first']]);
    expect(await reopened.find(parseQuery('content:预算乙'), signal)).toEqual([]);
    expect((await reopened.find(parseQuery('content:预算丙 OR content:预算丁'), signal)).map(({ key }) => key)).toEqual(['first', 'second']);
  });

  it('按原始大小写、换行和 Unicode 字符执行正文正则，返回 UTF-16 源码范围', async () => {
    const source = '开头\r\n👀 Ab上海/预算\n余文';
    const index = new VaultSearch(storage(), batchReader(async () => source));
    const signal = new AbortController().signal;
    await index.update([entry('A.md')], [], false, signal);
    const hits = await index.find(parseQuery(String.raw`content:/[a-z]{2}上海\/预算/i`), signal);
    expect(hits[0]?.location).toEqual({ from: 6, to: 13, term: 'Ab上海/预算', line: 2 });
    expect(await index.find(parseQuery(String.raw`content:/[a-z]{2}上海\/预算/`), signal)).toEqual([]);
    expect((await index.find(parseQuery('content:/^👀.*余文/ms'), signal))[0]?.location?.term).toBe('👀 Ab上海/预算\n余文');
    expect((await index.find(parseQuery('(content:/上海[/]预算/ OR content:无)'), signal))[0]?.location?.term).toBe('上海/预算');
    expect((await index.find(parseQuery('content:/上海[[:alpha:]/]预算/'), signal))[0]?.location?.term).toBe('上海/预算');
  });

  it('支持各字段和区域中的正则与组合查询，保留普通绝对路径条件', async () => {
    const source = '---\nstatus: "正在复核"\nscore: 12\n---\n#Project/Alpha\n\n预算 风险\n下一行\n\n- [ ] 复核清单\n';
    const index = new VaultSearch(storage(), batchReader(async () => source));
    const signal = new AbortController().signal;
    const path = 'outer/foo/bar/计划.md';
    await index.update([entry(path)], [], false, signal);
    for (const query of [String.raw`file:/^计划[.]md$/ path:/foo/bar`, '/foo/bar', 'path:/foo/bar/计划.md', String.raw`tag:/^Project\/A/`,
      '[status:/^正在复/]', '[score:(>=10 /^12$/)]',
      'block:(/预算/ /风险/ -/取消/)', String.raw`line:/预算\s+风险/`, 'task-todo:/复核.单/', '/复核.单/']) {
      expect((await index.find(parseQuery(query), signal)).map((hit) => hit.path), query).toEqual([path]);
    }
    const property = await index.find(parseQuery('[status:/复核/]'), signal);
    expect(property[0]?.location?.term).toBe('复核');
    const tag = await index.find(parseQuery('tag:/Alpha$/'), signal);
    expect(tag[0]?.location?.term).toBe('Alpha');
  });

  it('接受零宽命中并拒绝无效、回溯引用或不支持的正则选项', async () => {
    const index = new VaultSearch(storage(), batchReader(async () => '第一行\n\n末尾'));
    const signal = new AbortController().signal;
    await index.update([entry('A.md')], [], false, signal);
    expect((await index.find(parseQuery('content:/$/'), signal))[0]?.location).toMatchObject({ from: 7, to: 7, term: '', line: 3 });
    expect((await index.find(parseQuery('line:/^$/'), signal))[0]?.location).toMatchObject({ from: 4, to: 4, term: '', line: 2 });
    expect(await index.find(parseQuery('-content:/$/'), signal)).toEqual([]);
    expect(() => parseQuery(String.raw`content:/(a)\1/`)).toThrow(/正则/);
    expect(() => parseQuery('content:/(?=ahead)/')).toThrow(/正则/);
    expect(() => parseQuery('content:/[abc/')).toThrow(/正则/);
    expect(() => parseQuery('content:/foo/z')).toThrow(/正则/);
    expect(() => parseQuery('content:/foo/ii')).toThrow(/正则/);
  });

  it('限制单次查询保留的正则程序数量、体积与输入大小', () => {
    expect(() => parseQuery(Array.from({ length: 17 }, () => '/a/').join(' '))).toThrow(/16 个正则/);
    expect(() => parseQuery(`content:/(${'a'.repeat(328)}){100}/`)).toThrow(/过于复杂/);
    expect(() => parseQuery(`content:/${'a'.repeat(2049)}/`)).toThrow(/过长/);
  });

  it('查找 YAML 与正文标签，保留层级与位置，跳过代码、网址和非 Markdown 文件', async () => {
    const sources = {
      '有效.md': '\uFEFF---\r\ntags:\r\n  - Project/Alpha\r\n---\r\n# 小结\r\n先看 **#研发/执行**。\r\n',
      '忽略.md': '# 忽略\n\n`#研发` \\#研发 <https://example.com/#研发> https://example.com?a=#研发，也有 <code>#研发</code>。\n\n~~~md\n#研发\n~~~\n',
      '标量.md': '---\n12: metadata\ntags: 科技, 评估\n---\n正文',
      '笔记.txt': '#研发',
    };
    const read = async (paths: readonly string[]) => new Map(paths.map((path) => [path, sources[path as keyof typeof sources]!]));
    const signal = new AbortController().signal;
    const index = new VaultSearch(storage(), read);
    await index.update(Object.keys(sources).map((path) => entry(path)), [], false, signal);
    const inline = await index.find(parseQuery('tag:#研发'), signal);
    expect(inline.map(({ path }) => path)).toEqual(['有效.md']);
    expect(inline[0]?.location).toMatchObject({ term: '#研发/执行', line: 6 });
    const header = await index.find(parseQuery('tag:PROJECT'), signal);
    expect(header[0]?.location).toMatchObject({ term: 'Project/Alpha', line: 3 });
    const scalarTag = await index.find(parseQuery('tag:评估'), signal);
    expect(scalarTag[0]?.location).toMatchObject({ term: '评估', line: 3 });
    expect(await index.find(parseQuery('tag:Alpha'), signal)).toEqual([]);
  });

  it('查询带空格的属性、布尔、数组与空值，支持值条件组合和数值比较', async () => {
    const sources = {
      '项目.md': '---\n"due date": 2026-12-15\nstatus: [待定, 进行中]\nscore: 9007199254740993\nchecked: false\nreview:\n---\n项目正文',
      '空值.md': '---\nstatus: 进行中\nreview: ""\nscore: 2\n---\n正文',
      '噪声.md': '---\nscore: 12\nchecked: prefalsesuffix\nflag: "true"\n---\n正文',
      '文本.md': '[status:进行中] 这行正文并不是属性',
    };
    const index = new VaultSearch(storage(), async (paths) => new Map(paths.map((path) => [path, sources[path as keyof typeof sources]!])));
    const signal = new AbortController().signal;
    await index.update(Object.keys(sources).map((path) => entry(path)), [], false, signal);
    const matches = await index.find(parseQuery('[due date:>=2026-12-01] [status:(进行中 OR 完成)] [score:>9007199254740992] [checked:false] [review:null]'), signal);
    expect(matches.map(({ path }) => path)).toEqual(['项目.md']);
    expect(matches[0]?.location).toMatchObject({ term: '2026-12-15', line: 2 });
    const listed = await index.find(parseQuery('[status:进行中]'), signal);
    expect(listed[0]?.location).toMatchObject({ term: '进行中', line: 3 });
    expect((await index.find(parseQuery('[review] -[review:null]'), signal)).map(({ path }) => path)).toEqual(['空值.md']);
    expect((await index.find(parseQuery('[checked:false]'), signal)).map(({ path }) => path)).toEqual(['项目.md']);
    expect((await index.find(parseQuery('[checked:"false"]'), signal)).map(({ path }) => path)).toEqual(['噪声.md']);
    expect((await index.find(parseQuery('[score:2]'), signal)).map(({ path }) => path)).toEqual(['空值.md']);
    expect(await index.find(parseQuery('[flag:=true]'), signal)).toEqual([]);
  });

  it('在同一行、块或章节中计算组合条件，并在任务原文定位', async () => {
    const sources = {
      '日报.md': '# 交付\n\n预算\n风险\n\n- [ ] 复核清单\n  - [x] 子任务已交付\n\n## 其他\n别处线索\n',
      '计划.md': '# 交付\n\n预算\n\n风险\n\n- [x] 复核清单\n',
      '模板.md': '~~~md\n- [ ] 复核清单\n~~~\n',
    };
    const index = new VaultSearch(storage(), async (paths) => new Map(paths.map((path) => [path, sources[path as keyof typeof sources]!])));
    const signal = new AbortController().signal;
    await index.update(Object.keys(sources).map((path) => entry(path)), [], false, signal);
    expect(await index.find(parseQuery('line:(预算 风险)'), signal)).toEqual([]);
    expect((await index.find(parseQuery('block:(预算 风险)'), signal)).map(({ path }) => path)).toEqual(['日报.md']);
    expect((await index.find(parseQuery('section:(预算 风险)'), signal)).map(({ path }) => path)).toEqual(['日报.md', '计划.md']);
    expect(await index.find(parseQuery('section:(预算 别处线索)'), signal)).toEqual([]);
    expect((await index.find(parseQuery('line:(复核 清单)'), signal)).map(({ path }) => path)).toEqual(['日报.md', '计划.md', '模板.md']);
    const open = await index.find(parseQuery('task-todo:复核'), signal);
    expect(open.map(({ path }) => path)).toEqual(['日报.md']);
    expect(open[0]?.location).toMatchObject({ term: '复核', line: 6 });
    expect((await index.find(parseQuery('task-done:复核'), signal)).map(({ path }) => path)).toEqual(['计划.md']);
    expect(await index.find(parseQuery('task:(复核 子任务)'), signal)).toEqual([]);
  });

  it('复用已持久化的 Markdown 索引，并在修改正文后重新计算', async () => {
    const data = new Map([['A.md', '#旧标签'], ['B.md', '#其他']]);
    const originals = vi.fn(async (path: string) => data.get(path) ?? '');
    const disk = storage();
    const readMarkdown = vi.spyOn(disk, 'get');
    const writeMarkdown = vi.spyOn(disk, 'writeMarkdown');
    const files = [entry('A.md'), entry('B.md')];
    const signal = new AbortController().signal;
    const initial = new VaultSearch(disk, batchReader(originals));
    await initial.update(files, [], false, signal);
    expect((await initial.find(parseQuery('tag:旧标签'), signal))[0]?.path).toBe('A.md');
    expect(writeMarkdown).toHaveBeenCalledTimes(1);
    readMarkdown.mockClear();
    const reopened = new VaultSearch(disk, batchReader(originals));
    await reopened.update(files, [], false, signal);
    expect((await reopened.find(parseQuery('tag:旧标签'), signal))[0]?.path).toBe('A.md');
    expect(readMarkdown.mock.calls).toEqual([[['A.md']]]);
    expect(writeMarkdown).toHaveBeenCalledTimes(1);
    expect(originals).toHaveBeenCalledTimes(2);
    data.set('A.md', '#新标签');
    await reopened.update(files, [], false, signal, undefined, new Set(['A.md']));
    expect(await reopened.find(parseQuery('tag:旧标签'), signal)).toEqual([]);
    expect((await reopened.find(parseQuery('tag:新标签'), signal))[0]?.path).toBe('A.md');
    expect(originals).toHaveBeenCalledTimes(3);
  });

  it('父任务跨自身段落匹配，引用中的子任务有自己的范围', async () => {
    const source = '- [ ] 父任务\n  > - [x] 引用子任务\n  - [x] 同级子任务\n\n  继续父任务\n';
    const index = new VaultSearch(storage(), batchReader(async () => source));
    const signal = new AbortController().signal;
    await index.update([entry('A.md')], [], false, signal);
    expect((await index.find(parseQuery('task-todo:(父任务 继续)'), signal))[0]?.location).toMatchObject({ line: 1, term: '父任务' });
    expect(await index.find(parseQuery('task-todo:(父任务 引用子任务)'), signal)).toEqual([]);
    expect((await index.find(parseQuery('task-done:引用子任务'), signal))[0]?.location).toMatchObject({ line: 2 });
  });

  it('只重建版本不符的 Markdown 索引，仍复用原来的正文', async () => {
    const disk = storage();
    const source = '#实际标签';
    const read = vi.fn(async () => source);
    const signal = new AbortController().signal;
    const files = [entry('A.md')];
    await new VaultSearch(disk, batchReader(read)).update(files, [], false, signal);
    const expired = analyzeMarkdown('#错误标签');
    Reflect.set(expired.fields, 'version', 0);
    await disk.writeMarkdown([{ path: 'A.md', content: source, markdown: expired }]);

    const reopened = new VaultSearch(disk, batchReader(read));
    await reopened.update(files, [], false, signal);
    expect(await reopened.find(parseQuery('tag:错误标签'), signal)).toEqual([]);
    expect((await reopened.find(parseQuery('tag:实际标签'), signal))[0]?.path).toBe('A.md');
    expect(read).toHaveBeenCalledOnce();
  });

  it('按草稿属性、标签和块搜索时不使用旧文件的字段或布隆签名', async () => {
    const index = new VaultSearch(storage(), batchReader(async () => '---\nstatus: pending\n---\n#旧标签'));
    const files = [entry('A.md')];
    const signal = new AbortController().signal;
    await index.update(files, [], false, signal);
    expect(await index.find(parseQuery('tag:旧标签'), signal)).toHaveLength(1);
    await index.update(files, [{ path: 'A.md', content: '---\nstatus: complete\n---\n#新标签 预算 风险' }], false, signal);
    expect(await index.find(parseQuery('tag:旧标签'), signal)).toEqual([]);
    expect(await index.find(parseQuery('tag:新标签 [status:complete] block:(预算 风险)'), signal)).toHaveLength(1);
    await index.update(files, [], false, signal);
    expect(await index.find(parseQuery('tag:旧标签 [status:pending]'), signal)).toHaveLength(1);
  });

  it('对路径、文件名、正文使用短语与括号，正文命中保留原文位置', async () => {
    const files = [entry('项目/预算.md'), entry('项目/回顾.md'), entry('归档/预算.md'), entry('项目/预算.pdf'), entry('Cafe\u0301.md')];
    const documents = new Map([
      ['项目/预算.md', '开头\r\n草稿\r今年预算 42 万 👀'],
      ['项目/回顾.md', '今年预算\n已经废弃'],
      ['归档/预算.md', '今年预算'],
    ]);
    const read = vi.fn(async (path: string) => documents.get(path) ?? '');
    const index = new VaultSearch(storage(), batchReader(read));
    const signal = new AbortController().signal;
    await index.update(files, [], false, signal);
    const found = await index.find(parseQuery('path:项目 (file:预算 OR file:回顾) content:"今年预算" -content:废弃'), signal);
    expect(found.map(({ path }) => path)).toEqual(['项目/预算.md']);
    expect(found[0]?.location).toEqual({ from: 6, to: 10, term: '今年预算', line: 3 });
    expect(found[0]?.excerpt?.text).toContain('今年预算 42');
    expect(read.mock.calls.flat()).not.toContain('项目/预算.pdf');
    expect((await index.find(parseQuery('file:.pdf'), signal)).map(({ path }) => path)).toEqual(['项目/预算.pdf']);
    expect((await index.find(parseQuery('file:Café'), signal)).map(({ path }) => path)).toEqual(['Cafe\u0301.md']);
  });

  it('重启后从同一索引查找，重扫时只读入新增或变化的原文件并清理删除', async () => {
    const data = new Map([['A.md', 'old needle'], ['B.md', '内容']]);
    const disk = storage();
    const read = vi.fn(async (path: string) => data.get(path) ?? '');
    const signal = new AbortController().signal;
    const files = [entry('A.md'), entry('B.md')];
    await new VaultSearch(disk, batchReader(read)).update(files, [], false, signal);
    const reopened = new VaultSearch(disk, batchReader(read));
    await reopened.update(files, [], false, signal);
    expect((await reopened.find(parseQuery('needle'), signal))[0]?.path).toBe('A.md');
    expect(read).toHaveBeenCalledTimes(2);
    data.set('A.md', 'new sentence');
    await reopened.update([entry('A.md', 2)], [], false, signal);
    expect(await reopened.find(parseQuery('needle'), signal)).toEqual([]);
    expect((await reopened.find(parseQuery('sentence'), signal))[0]?.path).toBe('A.md');
    expect(read).toHaveBeenCalledTimes(3);
    expect((await disk.metadata()).map(({ path }) => path)).toEqual(['A.md']);
    data.set('A.md', 'forced recheck');
    await reopened.update([entry('A.md', 2)], [], true, signal);
    expect((await reopened.find(parseQuery('recheck'), signal))[0]?.path).toBe('A.md');
  });

  it('草稿覆盖旧正文但不写进索引，读取失败时保留文件名匹配并避免错误的排除结果', async () => {
    const files = [entry('A.md'), entry('缺失正文.md'), { ...entry('仅有草稿.md', 0), size: 0 }];
    const disk = storage();
    const read = vi.fn(async (path: string) => {
      if (path !== 'A.md') throw new Error('文件提供方不在线');
      return '磁盘版本';
    });
    const index = new VaultSearch(disk, batchReader(read));
    const signal = new AbortController().signal;
    const progress = await index.update(files, [
      { path: 'A.md', content: '尚未保存' }, { path: '仅有草稿.md', content: '恢复的草稿' },
    ], false, signal);
    expect(progress.unreadable).toBe(1);
    expect((await index.find(parseQuery('content:尚未保存 OR content:恢复'), signal)).map(({ path }) => path)).toEqual(['A.md', '仅有草稿.md']);
    expect(await index.find(parseQuery('content:磁盘版本'), signal)).toEqual([]);
    expect((await index.find(parseQuery('file:缺失正文'), signal))[0]?.path).toBe('缺失正文.md');
    expect((await index.find(parseQuery('-content:磁盘版本'), signal)).map(({ path }) => path)).not.toContain('缺失正文.md');
    expect((await disk.get(['A.md', '仅有草稿.md']))).toEqual([{ content: '磁盘版本' }, undefined]);
  });

  it('取消重扫时仍记住已经完整提交到索引的签名和正文', async () => {
    const base = storage();
    const controller = new AbortController();
    let content = 'oldphrase';
    let interruptWrite = false;
    const store: IndexStore = { ...base, write: async (rows) => {
      await base.write(rows);
      if (interruptWrite) controller.abort();
    } };
    const index = new VaultSearch(store, batchReader(async () => content));
    const signal = new AbortController().signal;
    const files = [entry('A.md')];
    await index.update(files, [], false, signal);
    content = 'newphrase';
    interruptWrite = true;
    await expect(index.update(files, [], true, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    await index.update(files, [], false, signal);
    expect((await index.find(parseQuery('newphrase'), signal))[0]?.path).toBe('A.md');
    expect(await index.find(parseQuery('oldphrase'), signal)).toEqual([]);
  });

  it('应用内保存可只重读发生变化且元数据相同的一个文件', async () => {
    const docs = new Map([['A.md', 'before!'], ['B.md', '无变化']]);
    const read = vi.fn(async (path: string) => docs.get(path) ?? '');
    const index = new VaultSearch(storage(), batchReader(read));
    const signal = new AbortController().signal;
    const files = [entry('A.md'), entry('B.md')];
    await index.update(files, [], false, signal);
    docs.set('A.md', 'after!!');
    await index.update(files, [], false, signal, undefined, new Set(['A.md']));
    expect(read.mock.calls.flat()).toEqual(['A.md', 'B.md', 'A.md']);
    expect((await index.find(parseQuery('after'), signal))[0]?.path).toBe('A.md');
  });

  it('读取以大小分批，同时保留大文件和后续小文件', async () => {
    const batches: string[][] = [];
    const read = async (paths: readonly string[]) => {
      batches.push([...paths]);
      return new Map(paths.map((path) => [path, '批量正文']));
    };
    const index = new VaultSearch(storage(), read);
    const input = ['大文件.md', '第 2 篇.md', '第 3 篇.md'].map((path, i) => ({ ...entry(path), size: i ? 1024 : 2 * 1024 * 1024 }));
    const signal = new AbortController().signal;
    await index.update(input, [], false, signal);
    expect(batches).toEqual([['大文件.md'], ['第 2 篇.md', '第 3 篇.md']]);
    expect(await index.find(parseQuery('content:批量'), signal)).toHaveLength(3);
  });

  it('强制重查时暂时打不开的文件不会重新使用失效正文', async () => {
    const disk = storage();
    const docs = new Map([['A.md', 'oldphrase']]);
    const read = vi.fn(async (paths: readonly string[]) =>
      new Map(paths.filter((path) => docs.has(path)).map((path) => [path, docs.get(path)!])));
    const index = new VaultSearch(disk, read);
    const signal = new AbortController().signal;
    const files = [entry('A.md')];
    await index.update(files, [], false, signal);
    docs.delete('A.md');
    expect((await index.update(files, [], true, signal)).unreadable).toBe(1);
    expect(await disk.get(['A.md'])).toEqual([undefined]);
    docs.set('A.md', 'newphrase');
    await index.update(files, [], false, signal);
    expect((await index.find(parseQuery('newphrase'), signal))[0]?.path).toBe('A.md');
    expect(await index.find(parseQuery('oldphrase'), signal)).toEqual([]);
  });

  it('文件已编辑或被外部改动后重新定位命中，且大小写转换不偏移 Unicode 位置', () => {
    const source = 'İstanbul\n文件 ΩMEGA 👀';
    expect(sourceMatch(source, { term: 'ωmega', from: 0, to: 5, line: 1 })).toMatchObject({ from: 12, to: 17, line: 2 });
    expect(sourceMatch(source, { term: 'missing', from: 0, to: 2, line: 1 })).toBeUndefined();
  });

  it('通过原文上下文验证零宽位置并避开失效的文档末尾', () => {
    const source = '第一行\n\n末尾';
    const end = locationAt(source, { from: source.length, to: source.length });
    const blank = locationAt(source, { from: 4, to: 4 });
    expect(sourceMatch(source, end)).toMatchObject({ from: 7, to: 7, line: 3 });
    expect(sourceMatch(`${source}\n新增一行`, end)).toBeUndefined();
    expect(sourceMatch(`新开头\n${source}`, blank)).toMatchObject({ from: 8, to: 8, line: 3 });
  });
});
