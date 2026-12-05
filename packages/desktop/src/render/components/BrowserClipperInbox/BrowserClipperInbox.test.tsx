import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { BrowserClipperInbox } from './index';

const clip = { version: 1 as const, id: '1375114d-be2a-4267-9ffd-c620a0757bda',
  title: '浏览器读到的文章', mode: 'article' as const, url: 'https://example.test/article',
  markdown: '离线保留的正文', capturedAt: Date.parse('2026-12-05T08:30:00Z'), receipt: 'a'.repeat(64) };
const status = { enabled: false, listening: false, pairingCode: null, error: null };
const pairingCode = 'codereader-clip-v1:31234:' + 'p'.repeat(43);
const workspace = { id: 'workspace-1', name: '研究知识库' };
const notes = [
  { id: 'personal', title: '资料卡片', path: '个人/资料卡片.md' },
  { id: 'research', title: '资料卡片', path: '研究/资料卡片.md' },
];
const bridge = {
  status: vi.fn(), setEnabled: vi.fn(), resetPairing: vi.fn(), read: vi.fn(), remove: vi.fn(), onChanged: vi.fn(),
};
const dialogProto = HTMLDialogElement.prototype;
const methods = ['showModal', 'close'] as const;
const original = methods.map((method) => Object.getOwnPropertyDescriptor(dialogProto, method));

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal('electron', { browserClipper: bridge });
  methods.forEach((method) => Object.defineProperty(dialogProto, method, { configurable: true,
    value: function(this: HTMLDialogElement) { this.open = method === 'showModal'; },
  }));
  bridge.status.mockResolvedValue(status);
  bridge.setEnabled.mockResolvedValue({ enabled: true, listening: true, pairingCode, error: null });
  bridge.read.mockResolvedValue(clip);
  bridge.remove.mockResolvedValue(undefined);
  bridge.onChanged.mockReturnValue(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  methods.forEach((method, index) => {
    const descriptor = original[index];
    if (descriptor) Object.defineProperty(dialogProto, method, descriptor);
    else Reflect.deleteProperty(dialogProto, method);
  });
  vi.unstubAllGlobals();
});

function show(save = vi.fn(), availableNotes = notes) {
  render(<BrowserClipperInbox items={[clip]} workspace={workspace} folders={[]} notes={availableNotes}
    close={vi.fn()} refresh={vi.fn()} save={save} />);
  return save;
}

it('接收功能由用户开启，配对码需要主动显示', async () => {
  show();
  expect(bridge.setEnabled).not.toHaveBeenCalled();
  fireEvent.click(await screen.findByRole('button', { name: '启用浏览器接收' }));
  expect(bridge.setEnabled).toHaveBeenCalledWith(true);
  expect(screen.queryByDisplayValue(pairingCode)).toBeNull();
  fireEvent.click(await screen.findByRole('button', { name: '显示配对码' }));
  expect(screen.getByDisplayValue(pairingCode)).toBeDefined();
});

it('保存失败时保留剪藏，并显示错误，用户可在确认后重试', async () => {
  const save = vi.fn().mockRejectedValueOnce(new Error('知识库已切换')).mockResolvedValueOnce(undefined);
  show(save);
  fireEvent.click(await screen.findByRole('button', { name: clip.title }));
  expect(await screen.findByText(clip.markdown)).toBeDefined();
  fireEvent.click(screen.getByRole('button', { name: '保存到知识库' }));
  expect((await screen.findByRole('alert')).textContent).toContain('知识库已切换');
  expect(bridge.remove).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '保存到知识库' }));
  await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
  expect(save).toHaveBeenLastCalledWith(clip, { workspaceId: workspace.id, title: clip.title, requestAI: false });
});

it('按路径找到同名笔记，选定目标后把剪藏放在文首', async () => {
  const save = show(vi.fn().mockResolvedValue(undefined));
  fireEvent.click(await screen.findByRole('button', { name: clip.title }));
  fireEvent.click(await screen.findByRole('checkbox', { name: '按当前 AI 设置处理' }));
  fireEvent.change(screen.getByRole('combobox', { name: '保存方式' }), { target: { value: 'note' } });
  const submit = screen.getByRole('button', { name: '保存到知识库' });
  expect(submit).toHaveProperty('disabled', true);
  fireEvent.click(submit);
  expect(save).not.toHaveBeenCalled();
  expect(screen.queryByRole('checkbox', { name: '按当前 AI 设置处理' })).toBeNull();
  expect(screen.queryByRole('combobox', { name: '保存位置' })).toBeNull();

  fireEvent.change(screen.getByRole('searchbox', { name: '搜索笔记' }), { target: { value: '研究/' } });
  expect(screen.queryByRole('option', { name: '资料卡片 · 个人/资料卡片.md' })).toBeNull();
  expect(screen.getByRole('option', { name: '资料卡片 · 研究/资料卡片.md' })).toBeDefined();
  fireEvent.change(screen.getByRole('combobox', { name: '目标笔记' }), { target: { value: 'research' } });
  fireEvent.change(screen.getByRole('combobox', { name: '写入位置' }), { target: { value: 'top' } });
  fireEvent.change(screen.getByRole('textbox', { name: '剪藏标题' }), { target: { value: '待参考摘录' } });
  fireEvent.click(submit);
  expect(save).toHaveBeenCalledWith(clip, { workspaceId: workspace.id, title: '待参考摘录', requestAI: false,
    destination: { kind: 'note', documentId: 'research', placement: 'top' } });
  await waitFor(() => expect(submit).toHaveProperty('disabled', false));
});

it('目标笔记在刷新后消失或知识库切换时阻止保存', async () => {
  const save = vi.fn();
  const renderInbox = (currentWorkspace: typeof workspace, availableNotes: typeof notes) =>
    <BrowserClipperInbox items={[clip]} workspace={currentWorkspace} folders={[]} notes={availableNotes}
      close={vi.fn()} refresh={vi.fn()} save={save} />;
  const { rerender } = render(renderInbox(workspace, notes));
  fireEvent.click(await screen.findByRole('button', { name: clip.title }));
  await screen.findByText(clip.markdown);
  fireEvent.change(screen.getByRole('combobox', { name: '保存方式' }), { target: { value: 'note' } });
  const targets = screen.getByRole('combobox', { name: '目标笔记' });
  const submit = screen.getByRole('button', { name: '保存到知识库' });
  fireEvent.change(targets, { target: { value: 'research' } });
  expect(submit).toHaveProperty('disabled', false);
  rerender(renderInbox(workspace, [notes[0]]));
  expect(targets).toHaveProperty('value', '');
  expect(submit).toHaveProperty('disabled', true);

  fireEvent.change(targets, { target: { value: 'personal' } });
  rerender(renderInbox({ id: 'workspace-2', name: '其他知识库' }, notes));
  expect(targets).toHaveProperty('value', '');
  expect(submit).toHaveProperty('disabled', true);
  fireEvent.submit(submit.closest('form')!);
  expect(save).not.toHaveBeenCalled();
});

it('添加到日记使用本地日历，跨午夜重试仍选定同一天和文末', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 11, 5, 23, 59));
  const save = show(vi.fn().mockRejectedValueOnce(new Error('日记正在编辑')).mockResolvedValueOnce(undefined));
  fireEvent.click(await screen.findByRole('button', { name: clip.title }));
  await screen.findByText(clip.markdown);
  fireEvent.change(screen.getByRole('combobox', { name: '保存方式' }), { target: { value: 'daily' } });
  expect(screen.getByLabelText('日记日期').textContent).toBe('2026-12-05');
  expect(screen.getByRole('combobox', { name: '写入位置' })).toHaveProperty('value', 'bottom');
  const submit = screen.getByRole('button', { name: '保存到知识库' });
  fireEvent.click(submit);
  expect((await screen.findByRole('alert')).textContent).toContain('日记正在编辑');
  vi.setSystemTime(new Date(2026, 11, 6, 0, 1));
  fireEvent.click(submit);
  await waitFor(() => expect(submit).toHaveProperty('disabled', false));
  expect(save.mock.calls).toEqual(Array.from({ length: 2 }, () => [clip, { workspaceId: workspace.id, title: clip.title,
    requestAI: false, destination: { kind: 'daily', day: '2026-12-05', placement: 'bottom' } }]));
  expect(bridge.remove).not.toHaveBeenCalled();
});

it('建议已有笔记时按相对路径预选，用户仍需确认且可以更改笔记和位置', async () => {
  const suggested = { ...clip, destination: { kind: 'note', path: notes[1].path, placement: 'top' } as const };
  bridge.read.mockResolvedValue(suggested);
  const save = show(vi.fn().mockResolvedValue(undefined));
  fireEvent.click(await screen.findByRole('button', { name: clip.title }));
  await screen.findByText(clip.markdown);
  expect(screen.getByRole('combobox', { name: '保存方式' })).toHaveProperty('value', 'note');
  expect(screen.getByRole('combobox', { name: '目标笔记' })).toHaveProperty('value', 'research');
  expect(screen.getByRole('combobox', { name: '写入位置' })).toHaveProperty('value', 'top');
  expect(save).not.toHaveBeenCalled();
  fireEvent.change(screen.getByRole('combobox', { name: '目标笔记' }), { target: { value: 'personal' } });
  fireEvent.change(screen.getByRole('combobox', { name: '写入位置' }), { target: { value: 'bottom' } });
  fireEvent.click(screen.getByRole('button', { name: '保存到知识库' }));
  await waitFor(() => expect(save).toHaveBeenCalledWith(suggested, {
    workspaceId: workspace.id, title: clip.title, requestAI: false,
    destination: { kind: 'note', documentId: 'personal', placement: 'bottom' },
  }));
});

it.each(['does-not-exist', 'duplicate'])('目标笔记无法唯一匹配时等待明确选择 %s', async (reason) => {
  const availableNotes = reason === 'duplicate' ? [...notes, { ...notes[1], id: 'same-path' }] : notes;
  const path = reason === 'duplicate' ? notes[1].path : '外部/不存在.md';
  bridge.read.mockResolvedValue({ ...clip, destination: { kind: 'note', path, placement: 'top' } });
  const save = show(vi.fn().mockResolvedValue(undefined), availableNotes);
  fireEvent.click(await screen.findByRole('button', { name: clip.title }));
  await screen.findByText(clip.markdown);
  expect((await screen.findByRole('alert')).textContent).toContain(path);
  const submit = screen.getByRole('button', { name: '保存到知识库' });
  expect(submit).toHaveProperty('disabled', true);
  fireEvent.submit(submit.closest('form')!);
  expect(save).not.toHaveBeenCalled();
  fireEvent.change(screen.getByRole('combobox', { name: '保存方式' }), { target: { value: 'create' } });
  expect(screen.queryByRole('alert')).toBeNull();
  expect(submit).toHaveProperty('disabled', false);
});

it.each([true, false])('预选目标目录时使用原始相对路径和唯一的 Unicode 匹配 %s', async (matching) => {
  const directory = '课题/Cafe\u0301';
  const suggested = { ...clip, destination: { kind: 'new', directory } as const };
  bridge.read.mockResolvedValue(suggested);
  const folders = matching ? [{ id: 'matched', path: '课题 / Café', relativePath: '课题/Café' }] : [];
  const save = vi.fn().mockResolvedValue(undefined);
  render(<BrowserClipperInbox items={[clip]} workspace={workspace} folders={folders} close={vi.fn()} refresh={vi.fn()} save={save} />);
  fireEvent.click(await screen.findByRole('button', { name: clip.title }));
  await screen.findByText(clip.markdown);
  const select = screen.getByRole('combobox', { name: '保存位置' });
  const submit = screen.getByRole('button', { name: '保存到知识库' });
  if (matching) expect(select).toHaveProperty('value', 'matched');
  else {
    expect((await screen.findByRole('alert')).textContent).toContain(directory);
    expect(submit).toHaveProperty('disabled', true);
    fireEvent.submit(submit.closest('form')!);
    expect(save).not.toHaveBeenCalled();
    fireEvent.change(select, { target: { value: '' } });
  }
  expect(submit).toHaveProperty('disabled', false);
  fireEvent.click(submit);
  await waitFor(() => expect(save).toHaveBeenCalledWith(suggested, {
    workspaceId: workspace.id, title: clip.title, requestAI: false, ...(matching ? { folderId: 'matched' } : {}),
  }));
});

it.each([true, false])('显式根目录与没有建议的当前目录保持独立 %s', async (explicitRoot) => {
  bridge.read.mockResolvedValue(explicitRoot ? { ...clip, destination: { kind: 'new' } } : clip);
  render(<BrowserClipperInbox items={[clip]} workspace={workspace} folders={[{ id: 'current', path: '当前目录' }]}
    currentFolderId="current" close={vi.fn()} refresh={vi.fn()} save={vi.fn()} />);
  fireEvent.click(await screen.findByRole('button', { name: clip.title }));
  await screen.findByText(clip.markdown);
  expect(screen.getByRole('combobox', { name: '保存位置' })).toHaveProperty('value', explicitRoot ? '' : 'current');
  expect(screen.getByRole('button', { name: '保存到知识库' })).toHaveProperty('disabled', false);
});

it('建议今日日记时，从审核开始固定本地日期，用户可清楚看到建议的位置', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 11, 5, 23, 59));
  const suggested = { ...clip, destination: { kind: 'daily', placement: 'top' } as const };
  bridge.read.mockResolvedValue(suggested);
  const save = show(vi.fn().mockResolvedValue(undefined));
  fireEvent.click(await screen.findByRole('button', { name: clip.title }));
  await screen.findByText(clip.markdown);
  expect(screen.getByLabelText('日记日期').textContent).toBe('2026-12-05');
  expect(screen.getByRole('combobox', { name: '写入位置' })).toHaveProperty('value', 'top');
  expect(save).not.toHaveBeenCalled();
  vi.setSystemTime(new Date(2026, 11, 6, 0, 1));
  fireEvent.click(screen.getByRole('button', { name: '保存到知识库' }));
  await waitFor(() => expect(save).toHaveBeenCalledWith(suggested, {
    workspaceId: workspace.id, title: clip.title, requestAI: false,
    destination: { kind: 'daily', day: '2026-12-05', placement: 'top' },
  }));
});
