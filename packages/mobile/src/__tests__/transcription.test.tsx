// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import App from '../App';

const { vault, ai } = vi.hoisted(() => ({
  vault: {
    currentFolder: vi.fn(), list: vi.fn(), read: vi.fn(), write: vi.fn(),
    prepareAttachment: vi.fn(), releaseAttachment: vi.fn(), shareList: vi.fn(), addListener: vi.fn(),
  },
  ai: { getConfig: vi.fn(), saveConfig: vi.fn(), transcribe: vi.fn(), cancel: vi.fn() },
}));
vi.mock('../native-vault', () => ({ mobileShell: true, mobileVault: vault }));
vi.mock('../native-ai', () => ({ mobileAi: ai }));
vi.mock('../native-recording', () => ({ mobileRecording: {
  status: async () => ({ recording: null }),
  addListener: async () => ({ remove: async () => {} }),
} }));
vi.mock('../sync/SyncPanel', () => ({ SyncPanel: () => null }));
vi.mock('@code-reader/vault-search/react', () => ({ useVaultSearch: () => ({ hits: [], total: 0 }) }));

const folder = { id: 'transcription-test-vault', name: '转写验收知识库' };
const config = { baseUrl: 'https://example.test/v1', model: 'fixture-chat-model', transcriptionModel: 'fixture-transcription', hasApiKey: true };
const audioPath = '田野记录.m4a';
const token = 'disposable-audio-token';
const audio = { path: audioPath, modified: 1796459371000, size: 9234 };
const recognized = '模型识别的原始访谈文本。';
const encoder = new TextEncoder();
const documents = new Map<string, { content: string; revision: string }>();

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.resetAllMocks();
  localStorage.clear();
  documents.clear();
  vault.currentFolder.mockResolvedValue({ folder });
  vault.list.mockImplementation(async () => ({
    files: [audio, ...[...documents].map(([path, { content }]) => ({ path, modified: audio.modified, size: encoder.encode(content).length }))],
    folders: [],
  }));
  vault.read.mockImplementation(async ({ path }: { path: string }) => {
    const document = documents.get(path);
    if (!document) throw new Error(`测试知识库没有文本文件 ${path}`);
    return document;
  });
  vault.write.mockImplementation(async ({ path, content, expected }: { path: string; content: string; expected: string | null }) => {
    if (path === audioPath) throw new Error('录音原件不可重写');
    const current = documents.get(path) ?? null;
    if ((current?.revision ?? null) !== expected) return { outcome: 'conflict', current };
    const revision = 'saved-transcription-revision';
    documents.set(path, { content, revision });
    return { outcome: 'saved', revision };
  });
  vault.prepareAttachment.mockImplementation(async ({ path }: { path: string }) => {
    if (path !== audioPath) throw new Error('测试知识库没有此附件');
    return { token, uri: 'file:///isolated-test/field-recording.m4a', size: audio.size };
  });
  vault.releaseAttachment.mockResolvedValue(undefined);
  vault.shareList.mockResolvedValue({ items: [] });
  vault.addListener.mockResolvedValue({ remove: async () => {} });
  ai.getConfig.mockResolvedValue({ config });
  ai.transcribe.mockResolvedValue({ text: recognized });
  ai.cancel.mockResolvedValue(undefined);
});

afterEach(() => { vi.unstubAllGlobals(); });

function button(host: ParentNode, label: string): HTMLButtonElement {
  const result = [...host.querySelectorAll('button')].find((element) =>
    (element.getAttribute('aria-label') ?? element.textContent?.trim()) === label);
  if (!result) throw new Error(`缺少按钮「${label}」`);
  return result;
}

async function click(host: ParentNode, label: string) {
  await act(async () => button(host, label).click());
}

function replaceText(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const prototype = element instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(element, value);
  element.dispatchEvent(new Event('input', { bubbles: true }));
}

function workspace() {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  return {
    host,
    async mount() {
      await Promise.all([
        import('../AttachmentReader'), import('../SourceEditor'), import('../NotePreview'), import('../TranscriptionDialog'),
      ]);
      await act(async () => root.render(<App />));
    },
    async unmount() { await act(async () => root.unmount()); host.remove(); },
  };
}

function transcriptionDialog(host: HTMLElement): HTMLDialogElement {
  const dialog = host.querySelector('dialog');
  if (!dialog) throw new Error('没有打开录音转写对话框');
  expect(dialog.querySelector('h2')?.textContent).toBe('录音转写');
  return dialog;
}

async function openStandalone(host: HTMLElement): Promise<HTMLDialogElement> {
  await click(host, `打开 ${audioPath}`);
  await click(host, '转写录音');
  return vi.waitFor(() => transcriptionDialog(host));
}

it('独立音频先显示发送信息，明确确认后转写，保存编辑后的文本并引用原录音', async () => {
  const view = workspace();
  try {
    await view.mount();
    const dialog = await openStandalone(view.host);
    const visible = [dialog.textContent, ...[...dialog.querySelectorAll('input')].map(({ value }) => value)].join('\n');
    expect(visible).toContain(audioPath);
    expect(visible).toContain(config.baseUrl);
    expect(visible).toContain(config.transcriptionModel);
    expect(ai.transcribe).not.toHaveBeenCalled();
    expect(vault.write).not.toHaveBeenCalled();

    await click(dialog, '发送并转写');
    expect(ai.transcribe).toHaveBeenCalledOnce();
    expect(ai.transcribe).toHaveBeenCalledWith({
      requestId: expect.any(String), attachmentToken: token, baseUrl: config.baseUrl,
      transcriptionModel: config.transcriptionModel,
    });
    expect(vault.prepareAttachment).toHaveBeenCalledWith({ folderId: folder.id, path: audioPath });
    const textarea = dialog.querySelector<HTMLTextAreaElement>('textarea[aria-label="转写文本"]');
    expect(textarea?.value).toBe(recognized);
    expect(vault.write).not.toHaveBeenCalled();

    const edited = '这是我校订后的访谈文本。';
    await act(async () => replaceText(textarea!, edited));
    await click(dialog, '保存为转写笔记');
    expect(vault.write).toHaveBeenCalledOnce();
    const [{ path, content, expected }] = vault.write.mock.calls[0]!;
    expect(path).toBe('田野记录 转写.md');
    expect(expected).toBeNull();
    expect(content).toContain(edited);
    expect(content).not.toContain(recognized);
    expect(content).toMatch(/!\[\[\/田野记录\.m4a(?:\|[^\]\n]+)?\]\]/u);
    expect([...documents.keys()]).toEqual([path]);
    expect(view.host.querySelector('[aria-label="笔记预览"]')?.textContent).toContain(edited);
  } finally { await view.unmount(); }
});

it('从独立音频只设置转写模型即可保存，并在发送前显示使用的服务', async () => {
  const audioOnly = { baseUrl: 'https://audio.example.test/v1', model: '', transcriptionModel: 'audio-only-fixture' };
  ai.getConfig.mockResolvedValue({ config: null });
  ai.saveConfig.mockResolvedValue({ config: { ...audioOnly, hasApiKey: false } });
  const view = workspace();
  try {
    await view.mount();
    const dialog = await openStandalone(view.host);
    expect(button(dialog, '发送并转写').disabled).toBe(true);
    await click(dialog, '设置 AI 服务');

    const field = (label: string) => [...dialog.querySelectorAll('label')]
      .find((element) => element.textContent?.trim() === label)?.querySelector<HTMLInputElement>('input');
    const endpoint = field('服务地址');
    const model = field('转写模型（可选）');
    expect(endpoint && model).toBeTruthy();
    await act(async () => {
      replaceText(endpoint!, audioOnly.baseUrl);
      replaceText(model!, audioOnly.transcriptionModel);
    });
    expect(button(dialog, '保存设置').disabled).toBe(false);
    expect(field('对话模型（可选）')?.value).toBe('');
    await click(dialog, '保存设置');

    expect(ai.saveConfig).toHaveBeenCalledOnce();
    expect(ai.saveConfig).toHaveBeenCalledWith(audioOnly);
    expect(button(transcriptionDialog(view.host), '发送并转写').disabled).toBe(false);
    expect(dialog.textContent).toContain(audioOnly.transcriptionModel);
    expect(dialog.textContent).toContain(`确认后会将这份音频发送到 ${audioOnly.baseUrl}`);
    expect(ai.transcribe).not.toHaveBeenCalled();
    expect(vault.write).not.toHaveBeenCalled();
  } finally { await view.unmount(); }
});

it('笔记的内嵌录音可转写，追加时只写回原路径并保留原始 BOM 和 CRLF 字节', async () => {
  const notePath = '既有访谈纪要.md';
  const revision = 'original-note-version';
  const oldContent = '\uFEFF# 现场访谈\r\n\r\n原正文带 **强调**。\r\n\r\n![访谈原声](./田野记录.m4a)\r\n';
  documents.set(notePath, { content: oldContent, revision });
  const view = workspace();
  try {
    await view.mount();
    await click(view.host, `打开 ${notePath}`);
    await click(view.host, '预览');
    const preview = view.host.querySelector('[aria-label="笔记预览"]');
    expect(preview?.textContent).toContain('原正文带');
    await click(preview!, '访谈原声');
    await click(preview!, '转写录音');
    const dialog = await vi.waitFor(() => transcriptionDialog(view.host));
    expect(ai.transcribe).not.toHaveBeenCalled();
    await click(dialog, '发送并转写');
    const edited = '校订后的补充采访内容。';
    const textarea = dialog.querySelector<HTMLTextAreaElement>('textarea[aria-label="转写文本"]');
    expect(textarea?.value).toBe(recognized);
    await act(async () => replaceText(textarea!, edited));
    await click(dialog, '追加到当前笔记');

    expect(vault.write).toHaveBeenCalledOnce();
    expect(vault.write).toHaveBeenCalledWith({
      folderId: folder.id, path: notePath, expected: revision, content: expect.stringContaining(edited),
    });
    const updated = documents.get(notePath)?.content;
    expect(updated?.slice(0, oldContent.length)).toBe(oldContent);
    expect(updated).not.toContain(recognized);
    expect([...documents.keys()]).toEqual([notePath]);
    const restoredPreview = view.host.querySelector('[aria-label="笔记预览"]');
    expect(restoredPreview?.textContent).toContain('原正文带');
    expect(restoredPreview?.textContent).toContain(edited);
  } finally { await view.unmount(); }
});

it('原生桥报告服务配置变化后，显示新地址并等待再次确认后才重试', async () => {
  const changed = { ...config, baseUrl: 'https://updated.example.test/v1', transcriptionModel: 'selected-new-model' };
  ai.getConfig.mockResolvedValueOnce({ config }).mockResolvedValue({ config: changed });
  ai.transcribe.mockRejectedValueOnce(Object.assign(new Error('服务设置已变化'), { code: 'AI_CONFIG_CHANGED' }));
  const view = workspace();
  try {
    await view.mount();
    const dialog = await openStandalone(view.host);
    await click(dialog, '发送并转写');
    expect(ai.transcribe).toHaveBeenNthCalledWith(1, expect.objectContaining({
      attachmentToken: token, baseUrl: config.baseUrl, transcriptionModel: config.transcriptionModel,
    }));
    expect(ai.getConfig).toHaveBeenCalledTimes(2);
    expect(dialog.textContent).toContain(changed.baseUrl);
    expect(dialog.textContent).not.toContain(config.baseUrl);
    expect(dialog.textContent).toContain(changed.transcriptionModel);
    expect(ai.transcribe).toHaveBeenCalledOnce();
    expect(vault.write).not.toHaveBeenCalled();

    await click(dialog, '发送并转写');
    expect(ai.transcribe).toHaveBeenCalledTimes(2);
    expect(ai.transcribe).toHaveBeenNthCalledWith(2, {
      requestId: expect.any(String), attachmentToken: token, baseUrl: changed.baseUrl, transcriptionModel: changed.transcriptionModel,
    });
    expect(ai.transcribe.mock.calls[1]?.[0].requestId).not.toBe(ai.transcribe.mock.calls[0]?.[0].requestId);
    expect(dialog.querySelector<HTMLTextAreaElement>('textarea[aria-label="转写文本"]')?.value).toBe(recognized);
  } finally { await view.unmount(); }
});

it('取消正在转写的请求，忽略迟到结果并且不写入原件或新笔记', async () => {
  let complete: (result: { text: string }) => void = () => {};
  ai.transcribe.mockImplementationOnce(() => new Promise<{ text: string }>((resolve) => { complete = resolve; }));
  const view = workspace();
  try {
    await view.mount();
    const dialog = await openStandalone(view.host);
    expect(ai.transcribe).not.toHaveBeenCalled();
    await click(dialog, '发送并转写');
    expect(ai.transcribe).toHaveBeenCalledOnce();
    const [{ requestId }] = ai.transcribe.mock.calls[0]!;
    await click(dialog, '取消转写');
    expect(ai.cancel).toHaveBeenCalledWith({ requestId });
    await act(async () => complete({ text: '迟到的识别结果' }));
    expect(transcriptionDialog(view.host)).toBe(dialog);
    expect(dialog.textContent).not.toContain('迟到的识别结果');
    expect(dialog.querySelector<HTMLTextAreaElement>('textarea[aria-label="转写文本"]')?.value ?? '').not.toContain('迟到的识别结果');
    expect(vault.write).not.toHaveBeenCalled();
    expect([...documents.keys()]).toEqual([]);
    await click(dialog, '关闭录音转写');
    expect(view.host.querySelector('dialog')).toBeNull();
    expect(view.host.textContent).toContain(audioPath);
    expect(vault.write).not.toHaveBeenCalled();
  } finally { await view.unmount(); }
});
