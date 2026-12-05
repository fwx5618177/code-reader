import { describe, expect, it, vi } from 'vitest';
import type { CanvasFileEntry } from '../../canvas/canvas-files';
import type { KnowledgeItem } from '../../../types/knowledge';
import { DocumentEditorManager, getEditorManager } from '../../core/editor-model/editor-manager';
import { createSuccessResult } from '../../core/save-engine/types';
import { createDesktopSearchCatalog, readDesktopSearchCatalog, resolveDesktopSearchLocation } from '../desktop-catalog';
import { DesktopQueryDrafts } from '../editor-drafts';

function entry(path: string, overrides: Partial<KnowledgeItem> = {}): CanvasFileEntry {
  return {
    path,
    item: {
      id: path, title: path.split('/').at(-1)!, content: '', type: 'note', status: 'ready', tagIds: [],
      createdAt: new Date('2026-12-01T00:00:00.000Z'), updatedAt: new Date('2026-12-02T00:00:00.000Z'),
      viewCount: 0, isFavorite: false, isPinned: false, isIndexed: false, ...overrides,
    },
  };
}

describe('桌面知识库查询目录', () => {
  it('使用原绑定路径和 SQLite 正文，托管 Markdown 可以没有后缀', () => {
    const stored = entry('资料/原目录.md', { id: 'disk', content: '正文\r\n甲', relativeFilePath: '资料/原目录.md' });
    const managed = entry('托管笔记', { id: 'managed', content: '# 延续' });
    const catalog = createDesktopSearchCatalog([stored, managed]);
    expect(catalog.files[0]).toMatchObject({ path: stored.path, size: new TextEncoder().encode('正文\r\n甲').length });
    expect(catalog.files[1]).toMatchObject({ path: managed.path, markdown: true });
    expect(readDesktopSearchCatalog(catalog, [managed.item.id, '找不到.md', stored.item.id])).toEqual([
      { path: managed.item.id, content: '# 延续' }, { path: stored.item.id, content: '正文\r\n甲' },
    ]);
  });

  it('保留附件名称命中并排除无后缀二进制附件正文', () => {
    const pdf = entry('扫描件', { type: 'document', filePath: '/attachments/a.pdf', mimeType: 'application/pdf', content: '已提取的正文' });
    const image = entry('assets/封面.png', { type: 'image', content: '图片描述', fileSize: 4_000, fileRevision: '版本2' });
    const note = entry('空的.txt', { content: undefined });
    const catalog = createDesktopSearchCatalog([pdf, image, note]);
    expect(catalog.files[0]).toMatchObject({ body: false });
    expect(catalog.files[1]).toMatchObject({ body: false, size: 4_000, revision: expect.stringContaining('版本2') });
    expect(readDesktopSearchCatalog(catalog, [pdf.path, image.path, note.path])).toEqual([{ path: note.path, content: '' }]);
  });

  it('重复显示路径仍是两个独立条目，原文按条目 ID 读取', () => {
    const entries = [
      entry('同名/资料.md', { id: '甲', content: '资料甲' }),
      entry('同名/资料.md', { id: '乙', content: '资料乙' }),
    ];
    const catalog = createDesktopSearchCatalog(entries);
    expect(catalog.files.map(({ path, key }) => ({ path, key }))).toEqual([
      { path: '同名/资料.md', key: '甲' }, { path: '同名/资料.md', key: '乙' },
    ]);
    expect(readDesktopSearchCatalog(catalog, ['乙', '甲'])).toEqual([
      { path: '乙', content: '资料乙' }, { path: '甲', content: '资料甲' },
    ]);
  });

  it('使用托管编辑器文件类型判定，保留带点标题与类似附件后缀的 Markdown 正文', () => {
    const titles = [
      entry('Notes.v2', { content: '# 笔记' }),
      entry('Planning.pdf', { content: '# 计划' }),
      entry('原目录/Planning.pdf', { relativeFilePath: '原目录/Planning.pdf', content: '提取的 PDF 文字' }),
    ];
    const { files } = createDesktopSearchCatalog(titles);
    expect(files[0]).toMatchObject({ markdown: true, body: true });
    expect(files[1]).toMatchObject({ markdown: true, body: true });
    expect(files[2]).toMatchObject({ body: false });
  });

  it('可靠识别同时间同字节的修改，保留未变化的目录引用', () => {
    const first = entry('first.md', { content: '初始' });
    const second = entry('second.md', { content: '常量' });
    const previous = createDesktopSearchCatalog([first, second]);
    const same = createDesktopSearchCatalog([entry('first.md', { content: '初始' }), second], previous);
    expect(same.files).toBe(previous.files);
    const changed = createDesktopSearchCatalog([entry('first.md', { content: '替换' }), second], same);
    expect(changed.changed).toEqual(['first.md']);
    expect(changed.files[1]).toBe(previous.files[1]);
    const removed = createDesktopSearchCatalog([second], changed);
    expect(removed.files.map((file) => file.path)).toEqual(['second.md']);
    expect(readDesktopSearchCatalog(removed, ['first.md'])).toEqual([]);
  });

  it('原目录文本的修订变化会更新同时间同大小的目录记录', () => {
    const path = '原目录/正文.md';
    const first = entry(path, { id: 'note', relativeFilePath: path, content: '旧稿', sourceRevision: 'old' });
    const next = entry(path, { id: 'note', relativeFilePath: path, content: '新稿', sourceRevision: 'new' });
    const previous = createDesktopSearchCatalog([first]);
    const updated = createDesktopSearchCatalog([next], previous);
    expect(updated.files[0]).toMatchObject({
      modified: previous.files[0]?.modified,
      size: previous.files[0]?.size,
      revision: 'note:new',
    });
    expect(previous.files[0]?.revision).toBe('note:old');
    expect(updated.files).not.toBe(previous.files);
    expect(updated.changed).toEqual([]);
  });
});

describe('桌面知识库查询定位', () => {
  const hit = { from: 0, to: 2, line: 1, term: '命中' };

  it('基于当前正文重新定位 Markdown 块、普通文本和结构文件的行', () => {
    expect(resolveDesktopSearchLocation(entry('nested/引用.md'), '# 标题\r\n\r\n命中正文', hit)).toEqual({ line: 3, block: 1 });
    expect(resolveDesktopSearchLocation(entry('原稿.txt'), '首行\r\n次行\r命中', hit)).toEqual({ line: 3, block: 2 });
    for (const path of ['论文.tex', '结构.canvas', '结构.base']) {
      expect(resolveDesktopSearchLocation(entry(path), '首行\n命中', hit)).toEqual({ line: 2, block: 0 });
    }
  });

  it('过期命中不会定位到无关文本，零宽命中用上下文恢复', () => {
    expect(resolveDesktopSearchLocation(entry('原稿.md'), '完全改写', hit)).toBeUndefined();
    expect(resolveDesktopSearchLocation(entry('原稿.txt'), '新首行\n结尾', {
      from: 2, to: 2, term: '', line: 1, anchor: { before: '结尾', after: '' },
    })).toEqual({ line: 2, block: 1 });
  });

  it('阅读条目保留命中行的实际文字', () => {
    expect(resolveDesktopSearchLocation(entry('网页剪藏', { type: 'webpage' }), '标题\n说到命中位置。', hit))
      .toEqual({ line: 2, block: 0, text: '说到命中位置。' });
  });
});

describe('桌面编辑会话覆盖查询目录', () => {
  it('收集启用查询前的草稿，合并逐键修改，并等待 SQLite 刷新后移除已保存稿', async () => {
    vi.useFakeTimers();
    const manager = getEditorManager({ unusedInstanceTTL: 0 });
    const item = entry('未落盘.md', { id: 'live-query', content: '旧稿' });
    let catalog = createDesktopSearchCatalog([item]);
    const { model, saveEngine } = manager.acquire(item.item.id, {
      initialContent: '旧稿',
      autoSaveEnabled: false,
      executor: {
        save: async ({ versionId, contentHash, documentId }) => createSuccessResult(versionId, contentHash, documentId),
      },
    }).instance;
    const changes = vi.fn();
    const drafts = new DesktopQueryDrafts(() => catalog, changes);
    try {
      model.updateContent('查询前的草稿');
      drafts.start();
      expect(changes).toHaveBeenLastCalledWith([{ path: item.path, key: item.item.id, content: '查询前的草稿' }]);
      const recorded = changes.mock.calls.length;
      model.updateContent('下一段');
      model.updateContent('最终正文');
      expect(changes).toHaveBeenCalledTimes(recorded);
      vi.advanceTimersByTime(240);
      expect(changes).toHaveBeenLastCalledWith([{ path: item.path, key: item.item.id, content: '最终正文' }]);
      expect(drafts.source(catalog.ids.get(item.item.id)!)).toBe('最终正文');

      expect((await saveEngine.saveNow()).success).toBe(true);
      vi.advanceTimersByTime(240);
      expect(changes).toHaveBeenLastCalledWith([{ path: item.path, key: item.item.id, content: '最终正文' }]);
      expect(drafts.source(catalog.ids.get(item.item.id)!)).toBe('最终正文');

      catalog = createDesktopSearchCatalog([{ ...item, item: { ...item.item, content: '最终正文' } }], catalog);
      drafts.refresh();
      expect(changes).toHaveBeenLastCalledWith([]);
    } finally {
      drafts.stop();
      DocumentEditorManager.resetInstance();
      vi.useRealTimers();
    }
  });
});
