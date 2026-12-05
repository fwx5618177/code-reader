// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import App from '../App';

const { shell, vault, recorder } = vi.hoisted(() => ({
  shell: { native: true },
  vault: {
    currentFolder: vi.fn(), list: vi.fn(), directoryIdentity: vi.fn(), createDirectory: vi.fn(),
    read: vi.fn(), write: vi.fn(), shareList: vi.fn(), shareCopyFile: vi.fn(), shareRemove: vi.fn(),
    prepareAttachment: vi.fn(), releaseAttachment: vi.fn(), addListener: vi.fn(),
  },
  recorder: { status: vi.fn(), start: vi.fn(), stop: vi.fn(), addListener: vi.fn() },
}));
vi.mock('../native-vault', () => ({ get mobileShell() { return shell.native; }, mobileVault: vault }));
vi.mock('../native-recording', () => ({ mobileRecording: recorder }));
vi.mock('../sync/SyncPanel', () => ({ SyncPanel: () => null }));
vi.mock('@code-reader/vault-search/react', () => ({ useVaultSearch: () => ({ hits: [], total: 0 }) }));

const folder = { id: 'recording-test-vault', name: '录音验收知识库' };
const sessionId = '912fbe65-65a8-42cd-a2fc-eb9d84d8bdb5';
const captureFile = { id: 'audio', name: '原始录音.m4a', size: 9234, mimeType: 'audio/mp4' };
const capture = {
  id: '68fe7bba-9084-49b8-8ed2-11bd01b1fd55',
  origin: 'recording' as const,
  createdAt: 1796459371000,
  title: '我的录音测试',
  durationMs: 4723,
  files: [captureFile],
};
const unrelatedShare = {
  id: 'bf1a7724-b79f-43a3-bf63-e386ba3e498d',
  createdAt: capture.createdAt + 10000,
  title: '更新但无关的分享',
  text: '不能自动选中这条',
  files: [],
};
const audioUri = 'file:///isolated-test/recording.m4a';

type Session = { id: string; startedAt: number; phase: 'recording' | 'pending' };
let active: Session | null;
let staged: boolean;
const listeners = new Set<() => void>();
const files: Array<{ path: string; modified: number; size: number }> = [];

function publishCapture() {
  active = null;
  staged = true;
  return { captureId: capture.id };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  localStorage.clear();
  shell.native = true;
  active = null;
  staged = false;
  files.length = 0;
  listeners.clear();

  vault.currentFolder.mockResolvedValue({ folder });
  vault.list.mockImplementation(async () => ({ files: [...files], folders: [] }));
  vault.directoryIdentity.mockResolvedValue({ identity: 'recording-attachment-directory' });
  vault.createDirectory.mockResolvedValue(undefined);
  vault.addListener.mockResolvedValue({ remove: async () => {} });
  vault.shareList.mockImplementation(async () => ({ items: staged ? [unrelatedShare, capture] : [unrelatedShare] }));
  vault.shareCopyFile.mockImplementation(async ({ path }: { path: string }) => {
    files.push({ path, modified: capture.createdAt, size: captureFile.size });
  });
  vault.shareRemove.mockImplementation(async () => { staged = false; });
  vault.write.mockImplementation(async ({ path, content }: { path: string; content: string }) => {
    const entry = { path, modified: capture.createdAt, size: new TextEncoder().encode(content).length };
    const existing = files.findIndex((file) => file.path === path);
    if (existing < 0) files.push(entry);
    else files[existing] = entry;
    vault.read.mockResolvedValue({ content, revision: 'recording-note-version' });
    return { outcome: 'saved', revision: 'recording-note-version' };
  });
  vault.prepareAttachment.mockResolvedValue({ token: 'audio-lease', uri: audioUri, size: captureFile.size });
  vault.releaseAttachment.mockResolvedValue(undefined);

  recorder.status.mockImplementation(async () => ({ recording: active }));
  recorder.start.mockImplementation(async () => {
    active = { id: sessionId, phase: 'recording', startedAt: Date.now() - 4100 };
    return { recording: active };
  });
  recorder.stop.mockImplementation(async () => publishCapture());
  recorder.addListener.mockImplementation(async (event: string, listener: () => void) => {
    if (event !== 'recordingChanged') throw new Error(`未知录音事件 ${event}`);
    listeners.add(listener);
    return { remove: async () => { listeners.delete(listener); } };
  });
});

afterEach(() => { vi.unstubAllGlobals(); });

function button(host: ParentNode, label: string): HTMLButtonElement {
  const found = [...host.querySelectorAll('button')].find((item) =>
    (item.getAttribute('aria-label') ?? item.textContent?.trim()) === label);
  if (!found) throw new Error(`缺少按钮「${label}」`);
  return found;
}

function mount() {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  return {
    host,
    render: () => act(async () => root.render(<App />)),
    async unmount() { await act(async () => root.unmount()); host.remove(); },
  };
}

it('通过原生录音入口开始和停止，定位收件箱里的录音并导入可播放的 Markdown 笔记', async () => {
  const view = mount();
  try {
    await view.render();
    const { host } = view;
    expect(recorder.start).not.toHaveBeenCalled();
    await act(async () => button(host, '开始录音').click());
    expect(recorder.start).toHaveBeenCalledOnce();
    expect(host.textContent).toContain('录音中');
    await act(async () => button(host, '停止录音').click());
    expect(recorder.stop).toHaveBeenCalledWith({ id: sessionId });
    expect(recorder.stop).toHaveBeenCalledOnce();
    const inbox = host.querySelector('dialog');
    expect(inbox?.querySelector('h2')?.textContent).toBe('保存录音');
    expect(inbox?.querySelector<HTMLInputElement>('[aria-label="笔记标题"]')?.value).toBe(capture.title);
    expect(inbox?.textContent).toContain(captureFile.name);
    expect(inbox?.textContent).not.toContain(unrelatedShare.title);
    expect(vault.write).not.toHaveBeenCalled();

    // 保持真实 Markdown 编辑器和预览，仅提前加载异步模块，避免测试受模块加载调度影响。
    await Promise.all([import('../SourceEditor'), import('../NotePreview')]);
    await act(async () => button(inbox!, '保存到知识库').click());
    expect(vault.shareCopyFile).toHaveBeenCalledOnce();
    const [copied] = vault.shareCopyFile.mock.calls[0]!;
    expect(copied).toMatchObject({ folderId: folder.id, id: capture.id, fileId: captureFile.id });
    expect(copied.path).toMatch(/\/原始录音\.m4a$/u);
    expect(vault.write).toHaveBeenCalledWith(expect.objectContaining({
      folderId: folder.id, path: expect.stringMatching(/\.md$/u), expected: null,
      content: expect.stringMatching(/!\[录音\]\(\.\/[^\n]+\.m4a\)/u),
    }));
    expect(vault.shareRemove).toHaveBeenCalledWith({ id: capture.id });
    expect(vault.shareCopyFile.mock.invocationCallOrder[0]!).toBeLessThan(vault.write.mock.invocationCallOrder[0]!);
    expect(vault.write.mock.invocationCallOrder[0]!).toBeLessThan(vault.shareRemove.mock.invocationCallOrder[0]!);

    const preview = host.querySelector('[aria-label="笔记预览"]');
    expect(preview).not.toBeNull();
    expect(vault.prepareAttachment).not.toHaveBeenCalled();
    await act(async () => button(preview!, '录音').click());
    const audio = preview?.querySelector('audio');
    expect(audio?.controls).toBe(true);
    expect(audio?.getAttribute('src')).toBe(audioUri);
    expect(vault.prepareAttachment).toHaveBeenCalledWith({ folderId: folder.id, path: copied.path });
  } finally {
    await view.unmount();
  }
  expect(listeners.size).toBe(0);
});

it('在现有 Markdown 笔记中录音后默认写回该笔记并显示内嵌音频', async () => {
  const path = '原有访谈.md';
  const revision = 'before-recording';
  const original = '# 访谈记录\r\n\r\n原有正文和 **受访者笔记**。\r\n';
  files.push({ path, modified: capture.createdAt - 1000, size: new TextEncoder().encode(original).length });
  vault.read.mockResolvedValue({ content: original, revision });
  await Promise.all([import('../SourceEditor'), import('../NotePreview')]);

  const view = mount();
  try {
    await view.render();
    const { host } = view;
    await act(async () => button(host, `打开 ${path}`).click());
    await act(async () => button(host, '预览').click());
    expect(host.querySelector('[aria-label="笔记预览"]')?.textContent).toContain('原有正文');
    await act(async () => button(host, '开始录音').click());
    await act(async () => button(host, '停止录音').click());

    const inbox = host.querySelector('dialog');
    expect(inbox?.querySelector('h2')?.textContent).toBe('保存录音');
    const choice = [...(inbox?.querySelectorAll<HTMLInputElement>('input[type="checkbox"]') ?? [])]
      .find(({ labels }) => [...(labels ?? [])].some((label) => label.textContent?.includes('添加到当前笔记')));
    expect(choice?.checked).toBe(true);
    expect(choice?.labels?.[0]?.textContent).toContain('原有访谈');
    await act(async () => button(inbox!, '保存到笔记').click());

    expect(vault.write).toHaveBeenCalledOnce();
    expect(vault.write).toHaveBeenCalledWith({
      folderId: folder.id, path, expected: revision, content: expect.stringMatching(/!\[录音\]\(\.\/[^\n]+\.m4a\)/u),
    });
    const [{ content }] = vault.write.mock.calls[0]!;
    expect(content.startsWith(original)).toBe(true);
    expect(files.filter((file) => file.path.endsWith('.md')).map((file) => file.path)).toEqual([path]);
    expect(vault.shareCopyFile).toHaveBeenCalledOnce();
    const [copied] = vault.shareCopyFile.mock.calls[0]!;
    expect(copied).toMatchObject({ folderId: folder.id, id: capture.id, fileId: captureFile.id });
    expect(copied.path).toMatch(/\/原始录音\.m4a$/u);
    expect(vault.shareRemove).toHaveBeenCalledWith({ id: capture.id });

    const preview = host.querySelector('[aria-label="笔记预览"]');
    expect(preview?.textContent).toContain('原有正文');
    await act(async () => button(preview!, '录音').click());
    expect(preview?.querySelector('audio[controls]')?.getAttribute('src')).toBe(audioUri);
    expect(vault.prepareAttachment).toHaveBeenCalledWith({ folderId: folder.id, path: copied.path });
  } finally {
    await view.unmount();
  }
});

it('暂存失败后重试保存同一次录音，避免重复启动录音或生成笔记', async () => {
  recorder.stop.mockImplementationOnce(async () => {
    if (!active) throw new Error('录音不在进行中');
    active = { ...active, phase: 'pending' };
    for (const listener of listeners) listener();
    throw new Error('暂时无法写入收件箱');
  });
  const view = mount();
  try {
    await view.render();
    await act(async () => button(view.host, '开始录音').click());
    await act(async () => button(view.host, '停止录音').click());
    expect(view.host.querySelector('dialog')).toBeNull();
    expect(vault.write).not.toHaveBeenCalled();
    await act(async () => button(view.host, '重试保存录音').click());
    expect(recorder.start).toHaveBeenCalledOnce();
    expect(recorder.stop.mock.calls).toEqual([[{ id: sessionId }], [{ id: sessionId }]]);
    expect(view.host.querySelector('dialog h2')?.textContent).toBe('保存录音');
    expect(vault.write).not.toHaveBeenCalled();
  } finally {
    await view.unmount();
  }
});

it('浏览器工作台不显示录音按钮，也不读取原生录音状态或注册监听', async () => {
  shell.native = false;
  expect(renderToString(<App />)).not.toContain('开始录音');
  const view = mount();
  try {
    await view.render();
    expect(view.host.querySelector('[aria-label="开始录音"]')).toBeNull();
    expect(view.host.textContent).not.toContain('开始录音');
    expect(recorder.start).not.toHaveBeenCalled();
    expect(recorder.status).not.toHaveBeenCalled();
    expect(recorder.addListener).not.toHaveBeenCalled();
  } finally {
    await view.unmount();
  }
});
