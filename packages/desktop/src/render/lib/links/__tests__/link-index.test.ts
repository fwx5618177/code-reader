// ================================
// 双向链接索引测试
// ================================

import { describe, expect, it } from 'vitest';
import { LinkIndex, normalizeLinkTarget, type LinkParseCache } from '../link-index';
import { createLinkResolver } from '../embed';
import type { KnowledgeItem } from '../../../types/knowledge';

function note(id: string, title: string, content: string, updatedAt = 1): KnowledgeItem {
  return {
    id,
    title,
    type: 'note',
    status: 'ready',
    content,
    tagIds: [],
    isFavorite: false,
    isPinned: false,
    isIndexed: false,
    viewCount: 0,
    createdAt: new Date(0),
    updatedAt: new Date(updatedAt),
  };
}

const ITEMS = [
  note('a', '机器学习.md', '入门见 [[线性代数]]，进阶见 [[概率论|概率]]。'),
  note('b', '线性代数.md', '矩阵是 [[机器学习]] 的基础。\n\n还可参考 [[不存在的笔记]]'),
  note('c', '概率论.md', '没有链接'),
  note('d', '日记.md', '今天读了线性代数'),
];

describe('LinkIndex', () => {
  it('将分享笔记里的标准 Markdown 路径解析为同目录附件，不按同名文件回退', () => {
    const index = new LinkIndex();
    index.update([
      { ...note('source', '分享.md', ''), relativeFilePath: '收集/分享.md' },
      { ...note('right', '材料 #1.pdf', ''), relativeFilePath: '收集/原件/材料 #1.pdf' },
      { ...note('wrong', '材料 #1.pdf', ''), relativeFilePath: '原件/材料 #1.pdf' },
    ]);
    const resolver = createLinkResolver(index);
    expect(resolver.markdownReference('./%E5%8E%9F%E4%BB%B6/%E6%9D%90%E6%96%99%20%231.pdf', 'source')).toMatchObject({ item: { id: 'right' } });
    expect(resolver.markdownReference('./原件/材料%20%231.pdf#%5B标%7C题%5D', 'source')).toMatchObject({ item: { id: 'right' }, heading: '[标|题]' });
    expect(resolver.markdownReference('./不存在/材料%20%231.pdf', 'source')).toBeUndefined();
    expect(resolver.markdownReference('https://example.test/file.pdf', 'source')).toBeUndefined();
    expect(resolver.markdownReference('../../原件/材料%20%231.pdf', 'source')).toBeUndefined();
  });

  it('标题解析忽略扩展名与大小写', () => {
    expect(normalizeLinkTarget('线性代数.md')).toBe('线性代数');
    expect(normalizeLinkTarget(' Note.MD ')).toBe('note');
    const index = new LinkIndex();
    index.update(ITEMS);
    expect(index.resolve('线性代数')?.id).toBe('b');
    expect(index.resolve('概率论.md')?.id).toBe('c');
  });

  it('反向链接带上下文', () => {
    const index = new LinkIndex();
    index.update(ITEMS);
    expect(index.backlinks('b')).toEqual([
      { sourceId: 'a', sourceTitle: '机器学习', context: '入门见 线性代数，进阶见 概率。', blockId: null },
    ]);
    expect(index.backlinks('a').map((l) => l.sourceId)).toEqual(['b']);
  });

  it('块引用记录块 ID，上下文不含来源段落的块标记', () => {
    const index = new LinkIndex();
    index.update([
      note('x', '源.md', '引用 [[目标#^abc]] ^self\n\n![[目标#^def]]\n\n[[目标#标题]]'),
      note('y', '目标.md', '段落 ^abc'),
    ]);
    expect(index.backlinks('y').map((l) => [l.blockId, l.context])).toEqual([
      ['abc', '引用 目标#^abc'],
      ['def', '![[目标#^def]]'],
      [null, '目标#标题'],
    ]);
  });

  it('标题链接与嵌入计入目标笔记，[[#标题]] 不计入任何条目', () => {
    const index = new LinkIndex();
    index.update([
      note('x', '源.md', '见 [[目标#第一节|第一节]] 与 [[#本文]]\n\n![[目标#第二节]]'),
      note('y', '目标.md', '# 第一节'),
    ]);
    expect(index.backlinks('y').map((l) => l.sourceId)).toEqual(['x', 'x']);
    expect(index.outgoingLinks('x').map((l) => [l.target, l.heading])).toEqual([
      ['目标', '第一节'],
      ['目标', '第二节'],
    ]);
    expect(index.resolve('')).toBeUndefined();
    expect(index.unresolvedLinks().size).toBe(0);
    expect(index.resolvedTargets('x')).toEqual(['y']);
  });

  it('未解析链接与解析后的目标', () => {
    const index = new LinkIndex();
    index.update(ITEMS);
    expect([...index.unresolvedLinks()]).toEqual([['不存在的笔记', ['b']]]);
    expect(index.resolvedTargets('a').sort()).toEqual(['b', 'c']);
  });

  it('文件夹知识库按来源目录解析同名笔记、相对路径和库内路径', () => {
    const index = new LinkIndex();
    index.update([
      { ...note('s', '笔记.md', '[[入口]]、[[../B/入口#章节]]、[[B/入口.md]]、[[../C/入口]]'), relativeFilePath: 'A/笔记.md' },
      { ...note('a', '入口.md', '同目录'), relativeFilePath: 'A/入口.md' },
      { ...note('b', '入口.md', '另一目录', 2), relativeFilePath: 'B/入口.md' },
    ]);

    expect(index.resolve('入口', 's')?.id).toBe('a');
    expect(index.resolve('../B/入口', 's')?.id).toBe('b');
    expect(index.resolve('B/入口.md')?.id).toBe('b');
    expect(createLinkResolver(index).resolveEmbed('../B/入口', 's')).toMatchObject({ content: '另一目录' });
    expect(index.resolvedTargets('s')).toEqual(['a', 'b']);
    expect(index.backlinks('b').map((link) => link.sourceId)).toEqual(['s', 's']);
    expect([...index.unresolvedLinks()]).toEqual([['../C/入口', ['s']]]);
  });

  it('图谱：孤立节点、未创建节点与 AI 关联可选', () => {
    const index = new LinkIndex();
    index.update(ITEMS);
    const base = index.graph([], { includeOrphans: false, includeUnresolved: false });
    expect(base.nodes.map((n) => n.id).sort()).toEqual(['a', 'b', 'c']);
    // a↔b 双向链接只算一条边
    expect(base.edges).toHaveLength(2);

    const full = index.graph([{ sourceId: 'c', targetId: 'd' }], {
      includeOrphans: true,
      includeUnresolved: true,
    });
    expect(full.nodes.some((n) => n.type === 'unresolved')).toBe(true);
    expect(full.edges.some((e) => e.kind === 'related')).toBe(true);
  });

  it('Markdown 媒体按来源目录寻址，找不到时不回退到库中其他同名原文件', () => {
    const index = new LinkIndex();
    const asset = (id: string, path: string): KnowledgeItem => ({
      ...note(id, '封面.png', '', 2), type: 'image', relativeFilePath: path, filePath: `/vault/${path}`,
    });
    index.update([
      { ...note('source', '笔记.md', ''), relativeFilePath: '专题/笔记.md' },
      asset('local', '专题/图片/封面.png'),
      asset('root', '图片/封面.png'),
      asset('upper', '专题/封面.PNG'),
      asset('lower', '专题/封面.png'),
      asset('characters', '专题/图[#3|稿].png'),
    ]);

    const resolver = createLinkResolver(index);
    expect(resolver.resolveEmbed('封面.png', 'source', '图片/封面.png')).toMatchObject({ filePath: '/vault/专题/图片/封面.png' });
    expect(resolver.resolveEmbed('封面.png', 'source', '../图片/封面.png')).toMatchObject({ filePath: '/vault/图片/封面.png' });
    expect(resolver.resolveEmbed('图片/封面.png', 'source')).toMatchObject({ filePath: '/vault/图片/封面.png' });
    expect(resolver.resolveEmbed('封面.png', 'source', '丢失/封面.png')).toBeNull();
    expect(index.resolveMarkdownPath('封面.PNG', 'source')?.id).toBe('upper');
    expect(index.resolveMarkdownPath('封面.png', 'source')?.id).toBe('lower');
    expect(index.resolve('/专题/图%5B%233%7C稿%5D.png', 'source')?.id).toBe('characters');
  });

  it('未修改的笔记复用解析缓存', () => {
    const cache: LinkParseCache = new Map();
    const first = new LinkIndex(cache);
    first.update(ITEMS);
    const cachedLinks = cache.get('a')!.links;

    const second = new LinkIndex(cache);
    second.update(ITEMS);
    expect(cache.get('a')!.links).toBe(cachedLinks);

    const edited = [note('a', '机器学习.md', '改为链接 [[日记]]', 2), ...ITEMS.slice(1)];
    second.update(edited);
    expect(cache.get('a')!.links).not.toBe(cachedLinks);
    expect(second.backlinks('d').map((l) => l.sourceId)).toEqual(['a']);
  });

  it('删除的条目从缓存中移除', () => {
    const cache: LinkParseCache = new Map();
    const index = new LinkIndex(cache);
    index.update(ITEMS);
    index.update(ITEMS.slice(1));
    expect(cache.has('a')).toBe(false);
  });
});
