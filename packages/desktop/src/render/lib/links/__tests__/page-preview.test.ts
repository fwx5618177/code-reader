import { describe, expect, it } from 'vitest';
import type { KnowledgeItem } from '../../../types/knowledge';
import { createLinkResolver } from '../embed';
import { LinkIndex } from '../link-index';
import { pagePreviewBody, resolvePagePreview } from '../page-preview';

function note(id: string, relativeFilePath: string, content: string): KnowledgeItem {
  return {
    id, title: relativeFilePath.split('/').pop()!, relativeFilePath, content,
    type: 'note', status: 'ready', tagIds: [], isFavorite: false, isPinned: false,
    isIndexed: false, viewCount: 0, createdAt: new Date(0), updatedAt: new Date(0),
  };
}

describe('链接预览', () => {
  it('嵌入笔记内的相对链接以被嵌入文件为起点', () => {
    const index = new LinkIndex();
    index.update([
      note('host', '入口.md', '入口'), note('embedded', '项目/内嵌.md', '内嵌笔记'),
      note('right', '项目/引用.md', '# 目标'), note('wrong', '引用.md', '错误目标'),
    ]);
    const wrapper = document.createElement('div');
    wrapper.innerHTML = `<div data-page-preview-source="host"><div data-markdown-origin="embedded">
      <a href="./引用.md#目标">查看</a><a href="https://example.test/引用.md">外部</a>
    </div></div>`;
    const anchors = wrapper.querySelectorAll('a');
    const resolver = createLinkResolver(index);
    expect(resolvePagePreview(anchors[0], index, resolver)).toMatchObject({ item: { id: 'right' }, heading: '目标' });
    expect(resolvePagePreview(anchors[1], index, resolver)).toBeUndefined();
  });

  it('预览采用尚未保存的正文，只渲染所引用的章节', () => {
    const item = note('note', '记录.md', '## 重点\n\n旧内容');
    const live = '# 旧的章节\n\n## 重点\n\n**草稿**还在编辑。\n\n## 另一个章节\n\n保持独立。';
    const preview = pagePreviewBody({ item, heading: '重点' }, live);
    expect(preview.html).toContain('<strong>草稿</strong>');
    expect(preview.html).not.toMatch(/保持独立|旧内容|旧的章节/);
  });

  it('显示附件的替代文字，且不生成导航和外部资源元素', () => {
    const item = note('note', '记录.md', [
      '![外部图片](https://example.test/banner.png)', '[外部链接](https://example.test/)', '![[内部图片|内部附件]]',
    ].join('\n\n'));
    const { html } = pagePreviewBody({ item, heading: null });
    expect(html).toMatch(/外部图片.*外部链接.*内部附件/s);
    expect(html).not.toMatch(/<a\b|<img\b|<audio\b|<video\b|https:\/\//);
  });
});
