// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readDailyNoteSettings, saveDailyNoteSettings } from '@code-reader/vault-views/daily-notes';
import { dailyNoteFileName, localDayKey } from '@code-reader/vault-views/web-clip-note';
import App from '../App';

const { vault } = vi.hoisted(() => ({ vault: {
  currentFolder: vi.fn(), selectFolder: vi.fn(), list: vi.fn(), directoryIdentity: vi.fn(), createDirectory: vi.fn(), read: vi.fn(), write: vi.fn(), readObsidianDailyNotes: vi.fn(),
  shareList: vi.fn(), shareRead: vi.fn(), shareCopyFile: vi.fn(), shareRemove: vi.fn(), addListener: vi.fn(),
} }));
const { drafts } = vi.hoisted(() => ({ drafts: { listDrafts: vi.fn(), readDraft: vi.fn(), persistDraft: vi.fn() } }));
vi.mock('../native-vault', () => ({ mobileShell: true, mobileVault: vault }));
vi.mock('../drafts', () => drafts);
vi.mock('../sync/SyncPanel', () => ({ SyncPanel: () => null }));
vi.mock('@code-reader/vault-search/react', () => ({ useVaultSearch: () => ({ hits: [], total: 0 }) }));

const folder = { id: 'test-vault', name: '研究资料' };
const capture = {
  id: '3e532786-3371-408d-9211-242cabef362b', createdAt: 1796459371000,
  title: '阅读资料', text: '需要整理的段落', url: 'https://example.com/research', files: [],
};
let listener: (() => void) | undefined;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.resetAllMocks();
  localStorage.clear();
  listener = undefined;
  drafts.listDrafts.mockResolvedValue([]);
  drafts.readDraft.mockResolvedValue(undefined);
  drafts.persistDraft.mockResolvedValue(undefined);
  vault.currentFolder.mockResolvedValue({ folder: null });
  vault.selectFolder.mockResolvedValue({ folder });
  vault.list.mockResolvedValue({ files: [], folders: ['收集'] });
  vault.directoryIdentity.mockResolvedValue({ identity: 'target-directory' });
  vault.shareList.mockResolvedValue({ items: [] });
  vault.addListener.mockImplementation((_name: string, refresh: () => void) => {
    listener = refresh;
    return Promise.resolve({ remove: async () => { listener = undefined; } });
  });
  vault.shareRemove.mockImplementation(async () => {
    vault.shareList.mockResolvedValue({ items: [] });
  });
  vault.write.mockImplementation(async ({ content }: { content: string }) => {
    vault.read.mockResolvedValue({ content, revision: 'file-1' });
    return { outcome: 'saved', revision: 'file-1' };
  });
});

afterEach(() => { vi.unstubAllGlobals(); });

function button(host: HTMLElement, text: string): HTMLButtonElement {
  const found = [...host.querySelectorAll('button')].find((item) => (item.getAttribute('aria-label') ?? item.textContent?.trim()) === text);
  if (!found) throw new Error(`缺少按钮「${text}」`);
  return found;
}

function renderWorkspace() {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  return {
    host,
    mount: () => act(async () => root.render(<App />)),
    async unmount() { await act(async () => root.unmount()); host.remove(); },
  };
}

function control(host: HTMLElement, label: string): HTMLInputElement | HTMLSelectElement {
  const found = host.querySelector<HTMLInputElement | HTMLSelectElement>(`[aria-label="${label}"]`);
  if (!found) throw new Error(`缺少控件「${label}」`);
  return found;
}

async function select(host: HTMLElement, label: string, value: string) {
  await act(async () => {
    const target = control(host, label);
    target.value = value;
    target.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

async function input(host: HTMLElement, label: string, value: string) {
  await act(async () => {
    const element = control(host, label);
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(element, value);
    element.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

it('读取 Obsidian 日记设置只填入表单，返回会丢弃改动，确认后才按当前知识库保存', async () => {
  await import('@code-reader/vault-views/obsidian-daily-notes');
  const previous = { directory: '旧日志', format: 'YYYY-MM-DD', template: '' };
  saveDailyNoteSettings(folder.id, previous);
  vault.currentFolder.mockResolvedValue({ folder });
  vault.list.mockResolvedValue({ files: [{ path: '模板/日记.md', size: 32, modified: 1 }], folders: ['模板'] });
  vault.readObsidianDailyNotes.mockResolvedValue({ text: JSON.stringify({
    folder: '随记', format: 'YYYY/MM/YYYY-MM-DD', template: '模板/日记',
  }) });
  const view = renderWorkspace();
  try {
    await view.mount();
    expect(vault.readObsidianDailyNotes).not.toHaveBeenCalled();
    await act(async () => button(view.host, '日记').click());
    const diary = view.host.querySelector('dialog')!;
    await act(async () => button(diary, '日记设置').click());
    expect(vault.readObsidianDailyNotes).not.toHaveBeenCalled();
    await act(async () => button(diary, '读取 Obsidian 日记设置').click());
    await vi.waitFor(() => expect(control(diary, '日记目录').value).toBe('随记'));
    expect(vault.readObsidianDailyNotes).toHaveBeenCalledWith({ folderId: folder.id });
    expect(control(diary, '模板笔记路径').value).toBe('模板/日记.md');
    expect(readDailyNoteSettings(folder.id)).toMatchObject(previous);
    await act(async () => button(diary, '返回日记').click());
    await act(async () => button(diary, '日记设置').click());
    expect(control(diary, '日记目录').value).toBe(previous.directory);
    await act(async () => button(diary, '读取 Obsidian 日记设置').click());
    await vi.waitFor(() => expect(control(diary, '日记目录').value).toBe('随记'));
    await act(async () => button(diary, '保存日记设置').click());
    expect(readDailyNoteSettings(folder.id)).toMatchObject({
      directory: '随记', format: 'YYYY/MM/YYYY-MM-DD', template: '模板/日记.md',
    });
    expect(vault.write).not.toHaveBeenCalled();
  } finally { await view.unmount(); }
});

it('Obsidian 读取的迟到结果和失败均保留手工编辑与已保存设置', async () => {
  const previous = { directory: '原目录', format: 'YYYY-MM-DD', template: '' };
  saveDailyNoteSettings(folder.id, previous);
  vault.currentFolder.mockResolvedValue({ folder });
  let respond = (_result: { text: string }) => {};
  vault.readObsidianDailyNotes
    .mockImplementationOnce(() => new Promise<{ text: string }>((resolve) => { respond = resolve; }))
    .mockResolvedValueOnce({ text: '{ invalid' })
    .mockResolvedValueOnce({ text: null });
  const view = renderWorkspace();
  try {
    await view.mount();
    await act(async () => button(view.host, '日记').click());
    const diary = view.host.querySelector('dialog')!;
    await act(async () => button(diary, '日记设置').click());
    await act(async () => button(diary, '读取 Obsidian 日记设置').click());
    await input(diary, '日记目录', '当前编辑');
    await act(async () => respond({ text: JSON.stringify({ folder: '迟到目录' }) }));
    expect(control(diary, '日记目录').value).toBe('当前编辑');
    await act(async () => button(diary, '读取 Obsidian 日记设置').click());
    await vi.waitFor(() => expect(diary.querySelector('[role="alert"]')?.textContent).toBeTruthy());
    expect(control(diary, '日记目录').value).toBe('当前编辑');
    await act(async () => button(diary, '读取 Obsidian 日记设置').click());
    await vi.waitFor(() => expect(diary.querySelector('[role="alert"]')?.textContent).toContain('未找到'));
    expect(control(diary, '日记目录').value).toBe('当前编辑');
    expect(readDailyNoteSettings(folder.id)).toMatchObject(previous);
  } finally { await view.unmount(); }
});

it('更换知识库后丢弃原库尚未返回的 Obsidian 日记设置', async () => {
  const other = { id: 'test-other-vault', name: '另一知识库' };
  const currentSettings = { directory: '新库日志', format: 'YYYY-MM-DD', template: '' };
  saveDailyNoteSettings(other.id, currentSettings);
  vault.currentFolder.mockResolvedValue({ folder });
  vault.selectFolder.mockResolvedValue({ folder: other });
  let respond = (_result: { text: string }) => {};
  vault.readObsidianDailyNotes.mockImplementation(() => new Promise<{ text: string }>((resolve) => { respond = resolve; }));
  const view = renderWorkspace();
  try {
    await view.mount();
    await act(async () => button(view.host, '日记').click());
    const original = view.host.querySelector('dialog')!;
    await act(async () => button(original, '日记设置').click());
    await act(async () => button(original, '读取 Obsidian 日记设置').click());
    await act(async () => button(original, '关闭日记').click());
    await act(async () => button(view.host, '更换知识库文件夹').click());
    await act(async () => button(view.host, '日记').click());
    const diary = view.host.querySelector('dialog')!;
    await act(async () => button(diary, '日记设置').click());
    await act(async () => respond({ text: JSON.stringify({ folder: '旧库迟到的设置' }) }));
    expect(control(diary, '日记目录').value).toBe(currentSettings.directory);
    expect(readDailyNoteSettings(other.id)).toMatchObject(currentSettings);
    expect(vault.readObsidianDailyNotes).toHaveBeenCalledOnce();
    expect(vault.readObsidianDailyNotes).toHaveBeenCalledWith({ folderId: folder.id });
  } finally { await view.unmount(); }
});

it('日记入口和 Safari 今日日记共享目录、格式与模板，分别打开所选日期与本机今天', async () => {
  const clip = { ...capture, origin: 'web-clipper', clipMode: 'article', clipDestination: { kind: 'daily', placement: 'bottom' } };
  const docs = new Map([['模板.md', { revision: 'template', content: '---\n项目: 渠道\n---\n\n# {{date}}\n' }]]);
  const directories = new Set<string>();
  vault.currentFolder.mockResolvedValue({ folder });
  vault.shareList.mockResolvedValue({ items: [clip] });
  vault.shareRead.mockResolvedValue({ item: clip });
  vault.list.mockImplementation(async () => ({ files: [...docs.keys()].map((path) => ({ path, size: 32, modified: 1 })), folders: [...directories] }));
  vault.createDirectory.mockImplementation(async ({ path }: { path: string }) => { directories.add(path); });
  vault.read.mockImplementation(async ({ path }: { path: string }) => {
    const note = docs.get(path);
    if (!note) throw new Error('笔记不存在');
    return note;
  });
  vault.write.mockImplementation(async ({ path, content, expected }: { path: string; content: string; expected: string | null }) => {
    const current = docs.get(path) ?? null;
    if ((current?.revision ?? null) !== expected) return { outcome: 'conflict', current };
    docs.set(path, { content, revision: path });
    return { outcome: 'saved', revision: path };
  });
  const view = renderWorkspace();
  try {
    await view.mount();
    await act(async () => button(view.host, '日记').click());
    const diary = view.host.querySelector('dialog')!;
    await act(async () => button(diary, '日记设置').click());
    await input(diary, '日记目录', '日志');
    await input(diary, '日期格式', 'YYYY/MM/YYYY-MM-DD');
    await input(diary, '模板笔记路径', '模板.md');
    await act(async () => button(diary, '保存日记设置').click());
    await input(diary, '日记日期', '2024-04-07');
    await act(async () => {
      button(diary, '打开日记').click();
      await vi.waitFor(() => expect(docs.has('日志/2024/04/2024-04-07.md')).toBe(true));
    });
    expect(docs.get('日志/2024/04/2024-04-07.md')?.content).toContain('# 2024-04-07');
    expect(docs.get('日志/2024/04/2024-04-07.md')?.content).toContain('项目: 渠道');
    expect(directories.has('日志/2024/04')).toBe(true);
    await act(async () => button(view.host, '返回知识库').click());
    await act(async () => button(view.host, '分享收件箱').click());
    await act(async () => button(view.host, clip.title).click());
    const inbox = view.host.querySelector('dialog')!;
    const today = localDayKey(new Date());
    const diaryPath = `日志/${today.slice(0, 4)}/${today.slice(5, 7)}/${today}.md`;
    expect(inbox.textContent).toContain(diaryPath);
    await act(async () => {
      button(inbox, '保存到日记').click();
      await vi.waitFor(() => expect(docs.has(diaryPath)).toBe(true));
    });
    expect(docs.get(diaryPath)?.content).toContain('项目: 渠道');
    expect(docs.get(diaryPath)?.content).toContain('需要整理的段落');
    expect(docs.has(dailyNoteFileName(today))).toBe(false);
  } finally {
    await view.unmount();
  }
});

it('收到分享时还没有选库，授权后可以选择原目录中的子文件夹保存', async () => {
  vault.shareList.mockResolvedValue({ items: [capture] });
  const view = renderWorkspace();
  try {
    await view.mount();
    const { host } = view;
    await act(async () => button(host, '分享收件箱').click());
    await act(async () => button(host, '阅读资料').click());
    expect(host.querySelector('dialog')?.textContent).toContain('需要整理的段落');
    expect(vault.write).not.toHaveBeenCalled();
    await act(async () => button(host.querySelector('dialog')!, '选择知识库文件夹').click());
    const directory = host.querySelector<HTMLSelectElement>('select[aria-label="保存位置"]')!;
    await act(async () => { directory.value = '收集'; directory.dispatchEvent(new Event('change', { bubbles: true })); });
    await act(async () => button(host, '保存到知识库').click());
    expect(vault.write).toHaveBeenCalledOnce();
    expect(vault.write).toHaveBeenCalledWith(expect.objectContaining({
      folderId: folder.id, path: expect.stringMatching(/^收集\/.+\.md$/u), expected: null,
      content: expect.stringContaining('https://example.com/research'),
    }));
    expect(vault.shareRemove).toHaveBeenCalledWith({ id: capture.id });
    expect(vault.read).toHaveBeenCalledWith({ folderId: folder.id, path: vault.write.mock.calls[0]?.[0].path });
  } finally {
    await view.unmount();
  }
});

it('从 iOS 分享扩展回到工作台后重新读取收件箱', async () => {
  const view = renderWorkspace();
  try {
    await view.mount();
    await act(async () => button(view.host, '分享收件箱').click());
    vault.shareList.mockResolvedValue({ items: [capture] });
    await act(async () => window.dispatchEvent(new Event('focus')));
    expect(button(view.host, '阅读资料')).toBeDefined();
  } finally {
    await view.unmount();
  }
});

it('Safari 剪藏回到工作台后进入收件箱，保存原始 Markdown 结构与来源', async () => {
  const markdown = '## 调查方法\r\n\r\n包含 **加粗** 和 [相关资料](https://example.test/ref)。\r\n';
  const clip = { ...capture, title: 'Safari 阅读材料', text: markdown, origin: 'web-clipper', clipMode: 'article' };
  vault.currentFolder.mockResolvedValue({ folder });
  vault.shareRead.mockResolvedValueOnce({ item: { ...clip, text: '不再匹配预览的内容' } }).mockResolvedValue({ item: clip });
  const view = renderWorkspace();
  try {
    await view.mount();
    await act(async () => button(view.host, '分享收件箱').click());
    vault.shareList.mockResolvedValue({ items: [{ ...clip, text: '## 调查方法', textTruncated: true }] });
    await act(async () => window.dispatchEvent(new Event('focus')));
    await act(async () => button(view.host, clip.title).click());
    const dialog = view.host.querySelector('dialog')!;
    expect(dialog.querySelector('h2')?.textContent).toBe('保存网页剪藏');
    expect(dialog.textContent).toContain('网页正文');
    expect(dialog.textContent).toContain(clip.url);
    expect(dialog.textContent).toContain('保存时会保留全文');
    expect(vault.shareRead).not.toHaveBeenCalled();
    expect(vault.write).not.toHaveBeenCalled();
    await act(async () => button(dialog, '保存到知识库').click());
    expect(dialog.querySelector('[role="alert"]')?.textContent).toContain('网页剪藏已变化');
    expect(vault.write).not.toHaveBeenCalled();
    expect(vault.shareRemove).not.toHaveBeenCalled();
    await act(async () => button(dialog, '保存到知识库').click());
    expect(vault.write).toHaveBeenCalledOnce();
    const request = vault.write.mock.calls[0]![0];
    expect(request.expected).toBeNull();
    expect(request.content).toContain(markdown);
    expect(request.content).toContain(`[打开原始链接](<${clip.url}>)`);
    expect(vault.shareRead.mock.calls).toEqual([[{ id: clip.id }], [{ id: clip.id }]]);
    expect(vault.shareRemove).toHaveBeenCalledWith({ id: clip.id });
    expect(vault.shareCopyFile).not.toHaveBeenCalled();
  } finally {
    await view.unmount();
  }
});

it('在分享收件箱明确选择当前库里的 Markdown 笔记并指定插入开头', async () => {
  const clip = { ...capture, title: '调研网页剪藏', origin: 'web-clipper', clipMode: 'selection' };
  const path = '别的目录/项目笔记.markdown';
  vault.currentFolder.mockResolvedValue({ folder });
  vault.list.mockResolvedValue({ files: [path, '收集/报告.txt', '收集/计划.canvas'].map((path) => ({ path, size: 1, modified: 1 })),
    folders: ['收集', '别的目录'] });
  vault.read.mockResolvedValue({ content: '# 原有项目内容\n', revision: 'old-note' });
  vault.shareList.mockResolvedValue({ items: [clip] });
  vault.shareRead.mockResolvedValue({ item: clip });
  const view = renderWorkspace();
  try {
    await view.mount();
    await act(async () => button(view.host, '分享收件箱').click());
    const dialog = view.host.querySelector('dialog')!;
    await act(async () => button(dialog, clip.title).click());
    await select(dialog, '剪藏保存到', 'note');
    expect(button(dialog, '保存到笔记').disabled).toBe(true);
    expect([...((control(dialog, '现有 Markdown 笔记') as HTMLSelectElement).options)]
      .map(({ value }) => value)).toEqual(['', path]);
    await select(dialog, '现有 Markdown 笔记', path);
    await select(dialog, '插入位置', 'top');
    expect(vault.write).not.toHaveBeenCalled();
    drafts.readDraft.mockRejectedValueOnce(new Error('数据库暂不可用'));
    await act(async () => button(dialog, '保存到笔记').click());
    expect(dialog.querySelector('[role="alert"]')?.textContent).toContain('无法核对目标笔记的本机草稿');
    expect(vault.write).not.toHaveBeenCalled();
    expect(vault.shareRemove).not.toHaveBeenCalled();
    await act(async () => button(dialog, '保存到笔记').click());
    expect(vault.write).toHaveBeenCalledOnce();
    const request = vault.write.mock.calls[0]![0];
    expect(request).toMatchObject({ folderId: folder.id, path, expected: 'old-note' });
    expect(request.content.indexOf(clip.title)).toBeLessThan(request.content.indexOf('# 原有项目内容'));
    expect(request.content).toContain(clip.text);
    expect(vault.shareRemove).toHaveBeenCalledWith({ id: clip.id });
    expect(view.host.querySelector('dialog')).toBeNull();
  } finally {
    await view.unmount();
  }
});

it('已有笔记仍在编辑器中时，收件箱清理报错也会先刷新已写入的版本', async () => {
  const clip = { ...capture, title: '待清理的剪藏', origin: 'web-clipper', clipMode: 'selection' };
  const path = '当前打开.md';
  const events: string[] = [];
  let onDisk = { content: '# 正在整理\n', revision: 'old' };
  vault.currentFolder.mockResolvedValue({ folder });
  vault.list.mockResolvedValue({ files: [{ path, size: 1, modified: 1 }], folders: [] });
  vault.read.mockImplementation(async () => { events.push(`read:${onDisk.revision}`); return onDisk; });
  vault.write.mockImplementation(async ({ content, expected }: { content: string; expected: string }) => {
    expect(expected).toBe(onDisk.revision);
    events.push('write');
    onDisk = { content, revision: 'with-clip' };
    return { outcome: 'saved', revision: onDisk.revision };
  });
  vault.shareList.mockResolvedValue({ items: [clip] });
  vault.shareRead.mockResolvedValue({ item: clip });
  vault.shareRemove.mockImplementationOnce(async () => { events.push('remove'); throw new Error('清理未完成'); });
  const view = renderWorkspace();
  try {
    await view.mount();
    await act(async () => button(view.host, `打开 ${path}`).click());
    await act(async () => button(view.host, '返回知识库').click());
    await act(async () => button(view.host, '分享收件箱').click());
    const dialog = view.host.querySelector('dialog')!;
    await act(async () => button(dialog, clip.title).click());
    await select(dialog, '剪藏保存到', 'note');
    await select(dialog, '现有 Markdown 笔记', path);
    await act(async () => button(dialog, '保存到笔记').click());
    expect(dialog.querySelector('[role="alert"]')?.textContent).toContain('清理未完成');
    expect(events.slice(-3)).toEqual(['write', 'read:with-clip', 'remove']);
    expect(dialog.textContent).toContain(`继续保存到 ${path}`);
    await act(async () => button(dialog, '保存到笔记').click());
    expect(vault.write).toHaveBeenCalledOnce();
    expect(view.host.querySelector('dialog')).toBeNull();
  } finally {
    await view.unmount();
  }
});

it('用本机当前日期新建一篇标准日记，再保存链接模板剪藏', async () => {
  const clip = { ...capture, title: '模板剪藏要点', origin: 'web-clipper', clipMode: 'link', text: '**模板材料**',
    clipDestination: { kind: 'daily', placement: 'bottom' } };
  const diary = dailyNoteFileName(localDayKey(new Date()));
  vault.currentFolder.mockResolvedValue({ folder });
  vault.shareList.mockResolvedValue({ items: [clip] });
  vault.shareRead.mockResolvedValue({ item: clip });
  const view = renderWorkspace();
  try {
    await view.mount();
    await act(async () => button(view.host, '分享收件箱').click());
    const dialog = view.host.querySelector('dialog')!;
    await act(async () => button(dialog, clip.title).click());
    expect(control(dialog, '剪藏保存到').value).toBe('diary');
    expect(control(dialog, '插入位置').value).toBe('bottom');
    expect(dialog.textContent).toContain(diary);
    await act(async () => button(dialog, '保存到日记').click());
    expect(vault.write).toHaveBeenCalledWith(expect.objectContaining({ folderId: folder.id, path: diary, expected: null,
      content: expect.stringMatching(/tags: \[日记\][\s\S]*模板剪藏要点[\s\S]*\*\*模板材料\*\*/u) }));
    expect(vault.shareRemove).toHaveBeenCalledWith({ id: clip.id });
  } finally {
    await view.unmount();
  }
});

it('授权知识库后按唯一 NFC 等价路径预选模板笔记，可确认不同的插入位置', async () => {
  const path = '收集/Cafe\u0301.md';
  const clip = { ...capture, title: '收集自 Safari', origin: 'web-clipper', clipMode: 'selection',
    clipDestination: { kind: 'note', path: '收集/Café.md', placement: 'top' } };
  vault.list.mockResolvedValue({ files: [{ path, size: 1, modified: 1 }], folders: ['收集'] });
  vault.read.mockResolvedValue({ content: '# 现有页面\n', revision: 'note-previous' });
  vault.shareList.mockResolvedValue({ items: [clip] });
  vault.shareRead.mockResolvedValue({ item: clip });
  const view = renderWorkspace();
  try {
    await view.mount();
    await act(async () => button(view.host, '分享收件箱').click());
    const dialog = view.host.querySelector('dialog')!;
    await act(async () => button(dialog, clip.title).click());
    expect(dialog.textContent).toContain('模板建议：收集/Café.md');
    expect(vault.write).not.toHaveBeenCalled();
    await act(async () => button(dialog, '选择知识库文件夹').click());
    expect(control(dialog, '剪藏保存到').value).toBe('note');
    expect(control(dialog, '现有 Markdown 笔记').value).toBe(path);
    expect(control(dialog, '插入位置').value).toBe('top');
    expect(vault.write).not.toHaveBeenCalled();
    await select(dialog, '插入位置', 'bottom');
    await act(async () => button(dialog, '保存到笔记').click());
    expect(vault.write).toHaveBeenCalledWith(expect.objectContaining({ path, expected: 'note-previous',
      content: expect.stringMatching(/^# 现有页面[\s\S]*收集自 Safari/u) }));
  } finally {
    await view.unmount();
  }
});

it('无法匹配的笔记不自动改投，用户可改为今日日记并沿用建议的位置', async () => {
  const clip = { ...capture, title: '链接模板', origin: 'web-clipper', clipMode: 'link',
    clipDestination: { kind: 'note', path: '别的知识库/缺失.md', placement: 'top' } };
  vault.currentFolder.mockResolvedValue({ folder });
  vault.shareList.mockResolvedValue({ items: [clip] });
  vault.shareRead.mockResolvedValue({ item: clip });
  const view = renderWorkspace();
  try {
    await view.mount();
    await act(async () => button(view.host, '分享收件箱').click());
    const dialog = view.host.querySelector('dialog')!;
    await act(async () => button(dialog, clip.title).click());
    expect(control(dialog, '剪藏保存到').value).toBe('note');
    expect(control(dialog, '现有 Markdown 笔记').value).toBe('');
    expect(dialog.textContent).toContain('别的知识库/缺失.md');
    expect(button(dialog, '保存到笔记').disabled).toBe(true);
    expect(vault.write).not.toHaveBeenCalled();
    await select(dialog, '剪藏保存到', 'diary');
    expect(control(dialog, '插入位置').value).toBe('top');
    const diary = dailyNoteFileName(localDayKey(new Date()));
    await act(async () => button(dialog, '保存到日记').click());
    expect(vault.write).toHaveBeenCalledWith(expect.objectContaining({ path: diary, expected: null }));
  } finally {
    await view.unmount();
  }
});

it('模板中找不到的目录必须手动替换，输入原样保留直到明确改选根目录', async () => {
  const clip = { ...capture, title: '路径失效的模板', origin: 'web-clipper', clipMode: 'link',
    clipDestination: { kind: 'new', directory: '已移动文件夹' } };
  vault.currentFolder.mockResolvedValue({ folder });
  vault.shareList.mockResolvedValue({ items: [clip] });
  vault.shareRead.mockResolvedValue({ item: clip });
  const view = renderWorkspace();
  try {
    await view.mount();
    await act(async () => button(view.host, '分享收件箱').click());
    const dialog = view.host.querySelector('dialog')!;
    await act(async () => button(dialog, clip.title).click());
    expect(dialog.textContent).toContain('已移动文件夹');
    expect(button(dialog, '保存到知识库').disabled).toBe(true);
    expect(vault.shareRead).not.toHaveBeenCalled();
    await select(dialog, '保存位置', '');
    expect(button(dialog, '保存到知识库').disabled).toBe(false);
    await act(async () => button(dialog, '保存到知识库').click());
    expect(vault.write).toHaveBeenCalledOnce();
    expect(vault.write.mock.calls[0]![0].path).not.toContain('/');
  } finally {
    await view.unmount();
  }
});

it('运行中收到系统分享会刷新收件箱，取消确认时保留原分享', async () => {
  const view = renderWorkspace();
  try {
    await view.mount();
    const { host } = view;
    await act(async () => button(host, '分享收件箱').click());
    expect(host.querySelector('dialog')?.textContent).toContain('收件箱为空');
    vault.shareList.mockResolvedValue({ items: [capture] });
    await act(async () => listener?.());
    await act(async () => button(host, '阅读资料').click());
    await act(async () => button(host, '丢弃').click());
    expect(vault.shareRemove).not.toHaveBeenCalled();
    await act(async () => button(host, '取消丢弃').click());
    expect(host.querySelector('dialog')?.textContent).toContain('需要整理的段落');
    expect(vault.shareRemove).not.toHaveBeenCalled();
  } finally {
    await view.unmount();
  }
});
