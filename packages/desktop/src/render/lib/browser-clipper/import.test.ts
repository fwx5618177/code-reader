import { parseInline } from '@code-reader/markdown-parser';
import { locateFrontmatter } from '@code-reader/vault-views/markdown-frontmatter';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { parse } from 'yaml';
import type { BrowserClip } from '../../../shared/browser-clipper';
import type { CreateKnowledgeItemInput } from '../knowledge/repository';
import { importBrowserCapture } from './index';

const { all, create, ensureFolder, getCurrent, getFolder, getItem, process, update, setItemTags } = vi.hoisted(() => ({
  all: vi.fn(),
  create: vi.fn(),
  ensureFolder: vi.fn(),
  getCurrent: vi.fn(),
  getFolder: vi.fn(),
  getItem: vi.fn(),
  process: vi.fn(),
  update: vi.fn(),
  setItemTags: vi.fn(),
}));

vi.mock('../../services/database', () => ({ databaseService: { all } }));
vi.mock('../../services/workspaceService', () => ({ workspaceService: { getCurrent } }));
vi.mock('../folders/repository', () => ({ folderRepository: { getById: getFolder, getOrCreateChild: ensureFolder } }));
vi.mock('../knowledge/repository', () => ({ knowledgeRepository: { create, getById: getItem, update, setItemTags } }));
vi.mock('../knowledge/service', () => ({ requestProcessing: process }));

const workspaceId = 'vault';
const clip: BrowserClip = {
  version: 1,
  id: '39e113a5-101d-4dca-9a1a-abc566071fb6',
  title: '剪藏',
  mode: 'selection',
  url: 'https://example.com/a(b)?q=%20&amp;item=2#part',
  markdown: '> 引文\r\n\r\n- [x] 已完成\r\n',
  capturedAt: Date.UTC(2026, 8, 15, 3, 14),
};
const browserClipId = `browser-clip-${clip.id}`;
const receipt = 'a'.repeat(64);
const receivedClip = { ...clip, receipt };

describe('浏览器剪藏导入', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    getCurrent.mockResolvedValue({ id: workspaceId });
    getFolder.mockResolvedValue({ id: 'chosen-folder' });
    getItem.mockResolvedValue(null);
    all.mockResolvedValue([]);
    create.mockImplementation(async (input: CreateKnowledgeItemInput) => input);
    setItemTags.mockResolvedValue(undefined);
    process.mockResolvedValue('submitted');
  });

  it('通过文档仓储保存可移植 Markdown、来源与捕获时间', async () => {
    const title = ' NUL.文件/剪藏***\n---\nsource: injected ';
    const result = await importBrowserCapture(receivedClip, { workspaceId, folderId: 'chosen-folder', title });
    expect(result).toEqual({ documentId: browserClipId, processing: 'not-requested' });
    const input = create.mock.calls[0][0] as CreateKnowledgeItemInput;
    expect(input).toMatchObject({ id: browserClipId, type: 'note', folderId: 'chosen-folder', sourceUrl: clip.url, expectedWorkspaceId: workspaceId });
    expect(input.metadata).toEqual({ browserClipperId: clip.id, browserClipperReceipt: receipt });
    expect(input.title).toMatch(/ - 39e113a5-101d-4dca-9a1a-abc566071fb6\.md$/);
    expect(input.title).not.toMatch(/[\/\\*:<>|?"\n]|^NUL\./);
    const markdown = input.content!;
    const bounds = locateFrontmatter(markdown)!;
    const date = new Date(clip.capturedAt).toISOString();
    expect(parse(markdown.slice(bounds.yamlStart, bounds.yamlEnd))).toEqual({
      title: title.trim(),
      source: clip.url,
      captured_at: date,
      browser_clipper_id: clip.id,
      browser_clipper_receipt: receipt,
      clip_mode: clip.mode,
    });
    expect(parseInline(markdown.slice(bounds.bodyStart).trimStart().split('\n')[0])).toContainEqual(expect.objectContaining({ url: clip.url }));
    expect(markdown.endsWith(clip.markdown)).toBe(true);
    expect(process).not.toHaveBeenCalled();
  });

  it('浏览器重试时复用已改动的正文，不写入新位置也不重复提交 AI', async () => {
    getItem.mockResolvedValue({ id: browserClipId, type: 'note', content: '编辑后的正文', metadata: { browserClipperId: clip.id, browserClipperReceipt: receipt } });
    const result = await importBrowserCapture(receivedClip, { workspaceId, folderId: 'another-folder', requestAI: true });
    expect(result).toEqual({ documentId: browserClipId, processing: 'not-requested' });
    expect(getFolder).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(process).not.toHaveBeenCalled();
  });

  it('数据库写入后响应丢失时确认原条目，避免再次写入', async () => {
    const stored = { id: browserClipId, type: 'note', metadata: { browserClipperId: clip.id } };
    getItem.mockResolvedValueOnce(null).mockResolvedValue(stored);
    create.mockRejectedValue(new Error('连接中断'));
    const result = await importBrowserCapture(clip, { workspaceId, requestAI: true });
    expect(result).toEqual({ documentId: browserClipId, processing: 'not-requested' });
    expect(create).toHaveBeenCalledTimes(1);
    expect(process).not.toHaveBeenCalled();
  });

  it('文件已保存但索引重新生成 ID 时，通过文件标题和来源标记找回原文件', async () => {
    getCurrent.mockResolvedValue({ id: workspaceId, folderPath: '/existing/folder' });
    all.mockResolvedValue([{ id: 'rescanned-id', frontmatter: `\uFEFF---\r\nbrowser_clipper_id: '${clip.id}'\r\nbrowser_clipper_receipt: '${receipt}'\r\n---\r\n外部更新的正文\r\n` }]);
    expect(await importBrowserCapture(receivedClip, { workspaceId })).toEqual({ documentId: 'rescanned-id', processing: 'not-requested' });
    expect(all.mock.calls[0][1]).toContain(` - ${clip.id}`);
    expect(create).not.toHaveBeenCalled();
  });

  it('同一标识收到不同正文时，无论旧笔记从仓储还是文件找回都拒绝覆盖或确认', async () => {
    const replacement = { ...clip, markdown: '# 新剪藏', receipt: 'b'.repeat(64) };
    getItem.mockResolvedValueOnce({ id: browserClipId, type: 'note', metadata: { browserClipperId: clip.id, browserClipperReceipt: receipt } });
    await expect(importBrowserCapture(replacement, { workspaceId, requestAI: true })).rejects.toThrow(/内容.*冲突/);

    getCurrent.mockResolvedValue({ id: workspaceId, folderPath: '/existing/folder' });
    all.mockResolvedValue([{ id: 'rescanned-id', frontmatter: `---\nbrowser_clipper_id: '${clip.id}'\nbrowser_clipper_receipt: '${receipt}'\n---\n` }]);
    await expect(importBrowserCapture(replacement, { workspaceId, requestAI: true })).rejects.toThrow(/内容.*冲突/);
    expect(create).not.toHaveBeenCalled();
    expect(process).not.toHaveBeenCalled();
  });

  it('拒绝占用同一内部 ID 的无关笔记', async () => {
    getItem.mockResolvedValue({ id: browserClipId, type: 'note', content: '别的资料' });
    await expect(importBrowserCapture(clip, { workspaceId })).rejects.toThrow(/冲突/);
    expect(create).not.toHaveBeenCalled();
  });

  it('所选知识库已切换或目标文件夹已不存在时保留待处理剪藏', async () => {
    getCurrent.mockResolvedValueOnce({ id: 'another-vault' });
    await expect(importBrowserCapture(clip, { workspaceId })).rejects.toThrow(/切换/);
    expect(getItem).not.toHaveBeenCalled();
    getFolder.mockResolvedValue(null);
    await expect(importBrowserCapture(clip, { workspaceId, folderId: 'removed-folder' })).rejects.toThrow(/文件夹/);
    expect(create).not.toHaveBeenCalled();
  });

  it('只在文档落盘成功之后提交所选 AI 处理，处理失败仍返回已写入文档', async () => {
    create.mockRejectedValueOnce(new Error('文件不可写'));
    await expect(importBrowserCapture(clip, { workspaceId, requestAI: true })).rejects.toThrow('文件不可写');
    expect(process).not.toHaveBeenCalled();
    process.mockRejectedValueOnce(new Error('AI 处理失败'));
    await expect(importBrowserCapture(clip, { workspaceId, requestAI: true })).resolves.toEqual({ documentId: browserClipId, processing: 'failed' });
    expect(process).toHaveBeenCalledWith(expect.objectContaining({ id: browserClipId }), workspaceId);
    expect(process.mock.invocationCallOrder[0]).toBeGreaterThan(create.mock.invocationCallOrder[1]);
  });

  it('追加到现有笔记时保留原字段、BOM、YAML 与手写内容，写入绑定知识库与旧正文', async () => {
    const source = '\uFEFF---\r\ntitle: 原始标题\r\n---\r\n\r\n原始正文\r\n';
    getItem.mockImplementation(async (id) => id === 'existing' ? { id, title: '已有.md', type: 'note', content: source } : null);
    await expect(importBrowserCapture(receivedClip, { workspaceId, destination: { kind: 'note', documentId: 'existing', placement: 'top' } }))
      .resolves.toEqual({ documentId: 'existing', processing: 'not-requested', appended: true });
    const [id, changes, base, guard] = update.mock.calls[0];
    expect(id).toBe('existing');
    expect(guard).toMatchObject({ expectedWorkspaceId: workspaceId, expectedNoteTitle: '已有.md' });
    expect(base).toBe(source);
    expect(Object.keys(changes)).toEqual(['content']);
    expect(changes.content).toMatch(/^\uFEFF---\r\ntitle: 原始标题\r\n---\r\n/u);
    expect(changes.content.indexOf(clip.id)).toBeLessThan(changes.content.indexOf('原始正文'));
    expect(changes.content).toContain(clip.markdown);
    expect(create).not.toHaveBeenCalled();
  });

  it('拒绝把剪藏写入非 Markdown 文档、缺少校验的剪藏或并发修改后的旧正文', async () => {
    const options = { workspaceId, destination: { kind: 'note', documentId: 'existing', placement: 'bottom' } } as const;
    getItem.mockImplementation(async (id) => id === 'existing' ? { id, title: '已有.tex', type: 'note', content: '\\section{旧内容}' } : null);
    await expect(importBrowserCapture(receivedClip, options)).rejects.toThrow(/Markdown/u);
    await expect(importBrowserCapture(clip, options)).rejects.toThrow(/校验/u);
    expect(update).not.toHaveBeenCalled();
    getItem.mockImplementation(async (id) => id === 'existing' ? { id, title: '已有.md', type: 'note', content: '编辑前的正文' } : null);
    update.mockRejectedValue(new Error('文件已被外部修改'));
    await expect(importBrowserCapture(receivedClip, options)).rejects.toThrow('文件已被外部修改');
    expect(update).toHaveBeenCalledTimes(1);
    expect(create).not.toHaveBeenCalled();
  });

  it('日记缺失时新建带日期与日记标签的根目录 Markdown，以后复用规范文件', async () => {
    const options = { workspaceId, destination: { kind: 'daily', day: '2026-09-15', placement: 'bottom' } } as const;
    create.mockImplementationOnce(async (input: CreateKnowledgeItemInput) => ({ ...input, id: 'new-daily' }));
    const created = await importBrowserCapture(receivedClip, options);
    const input = create.mock.calls[0][0] as CreateKnowledgeItemInput;
    expect(input).toMatchObject({ title: '日记 2026-09-15.md', expectedWorkspaceId: workspaceId, exactTitle: true });
    expect(created.documentId).toBe('new-daily');
    expect(setItemTags).toHaveBeenCalledWith(created.documentId, ['日记'], workspaceId);
    expect(input.folderId).toBeUndefined();
    expect(input.content).toContain('tags: [日记]');
    expect(input.content).toMatch(/# 2026年9月15日/u);
    getItem.mockImplementation(async (id) => id === created.documentId ? { ...input, id } : null);
    all.mockImplementation(async (_sql: string, params: string[]) => params.includes(input.title) ? [
      { id: 'archived', relativePath: `旧日记/${input.title}`, folderId: 'archive' }, { id: created.documentId, relativePath: input.title, folderId: null },
    ] : []);
    const next = { ...receivedClip, id: '42f5842b-35b0-4611-b4da-b9cd4cf7ac07', receipt: 'b'.repeat(64) };
    await expect(importBrowserCapture(next, options)).resolves.toMatchObject({ documentId: created.documentId, appended: true });
    expect(create).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0][1].content).toContain(next.id);
  });

  it('剪藏可在配置的嵌套目录以模板创建日记，首次写入同时保留原属性和收据', async () => {
    const dailySettings = { directory: '项目日志', format: 'YYYY/MM/YYYY-MM-DD', template: '模板/手记.md', previous: [] };
    all.mockImplementation(async (_sql: string, params: string[]) => params.includes('手记.md') ? [
      { id: 'template', relativePath: dailySettings.template, folderId: 'templates' },
    ] : []);
    getItem.mockImplementation(async (id) => id === 'template' ? {
      id, content: '---\ntags: [工作]\nproject: 项目甲\n---\n\n# {{title}}\n\n模板正文。\n',
    } : null);
    ensureFolder.mockResolvedValueOnce('logs').mockResolvedValueOnce('year').mockResolvedValueOnce('month');
    create.mockImplementationOnce(async (input: CreateKnowledgeItemInput) => ({ ...input, id: 'project-daily' }));

    await expect(importBrowserCapture(receivedClip, {
      workspaceId, dailySettings, destination: { kind: 'daily', day: '2026-09-15', placement: 'top' },
    })).resolves.toMatchObject({ documentId: 'project-daily', appended: true });
    expect(ensureFolder.mock.calls).toEqual([['项目日志', null, workspaceId], ['2026', 'logs', workspaceId], ['09', 'year', workspaceId]]);
    const input = create.mock.calls[0][0] as CreateKnowledgeItemInput;
    expect(input).toMatchObject({ title: '2026-09-15.md', folderId: 'month', expectedWorkspaceId: workspaceId, exactTitle: true });
    const markdown = input.content!;
    const bounds = locateFrontmatter(markdown)!;
    expect(parse(markdown.slice(bounds.yamlStart, bounds.yamlEnd))).toEqual({ tags: ['工作', '日记'], project: '项目甲' });
    expect(markdown.indexOf(receipt)).toBeGreaterThan(bounds.bodyStart);
    expect(markdown.indexOf(receipt)).toBeLessThan(markdown.indexOf('# 2026-09-15'));
    expect(markdown).toContain('模板正文。');
    expect(setItemTags).toHaveBeenCalledWith('project-daily', ['工作', '日记'], workspaceId);
    expect(update).not.toHaveBeenCalled();
  });

  it('收据确认失败后从不同目标重试仍找回已追加的原笔记', async () => {
    let saved = '';
    const note = { id: 'original', title: '原笔记.md', type: 'note', content: '原正文' };
    getItem.mockImplementation(async (id) => id === 'original' ? note : null);
    update.mockImplementation(async (_id, changes) => {
      saved = changes.content;
      throw new Error('响应中断');
    });
    all.mockImplementation(async (_query: string, params: string[]) => saved && params.some((value) => value.includes('code-reader-web-clip:'))
      ? [{ id: 'original', content: saved }] : []);
    const expected = { documentId: 'original', processing: 'not-requested', appended: true };
    const results = await Promise.all([
      importBrowserCapture(receivedClip, { workspaceId, destination: { kind: 'note', documentId: 'original', placement: 'bottom' } }),
      importBrowserCapture(receivedClip, { workspaceId, destination: { kind: 'note', documentId: 'different', placement: 'top' } }),
    ]);
    expect(results).toEqual([expected, expected]);
    await expect(importBrowserCapture(receivedClip, { workspaceId })).resolves.toMatchObject({ documentId: 'original', appended: true });
    await expect(importBrowserCapture({ ...receivedClip, receipt: 'b'.repeat(64) }, { workspaceId })).rejects.toThrow(/冲突/u);
    expect(update).toHaveBeenCalledTimes(1);
    expect(create).not.toHaveBeenCalled();
  });
});
