// @vitest-environment jsdom
import { EditorView } from '@codemirror/view';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import App from '../App';
import type { VaultDocument } from '../native-vault';

const vault = vi.hoisted(() => ({
  currentFolder: vi.fn(), list: vi.fn(), read: vi.fn(), write: vi.fn(), shareList: vi.fn(), addListener: vi.fn(),
}));
vi.mock('../native-vault', () => ({ mobileShell: true, mobileVault: vault }));
vi.mock('../native-recording', () => ({ mobileRecording: {
  status: async () => ({ recording: null }),
  addListener: async () => ({ remove: async () => {} }),
} }));
vi.mock('../sync/SyncPanel', () => ({ SyncPanel: () => null }));
vi.mock('@code-reader/vault-search/react', () => ({ useVaultSearch: () => ({ hits: [], total: 0 }) }));

const folder = { id: 'quick-switch-vault', name: '快速切换验收知识库' };
const first = '工作/甲.md';
const second = '乙.md';
const secondSource = '---\naliases: [合同别称]\n---\n# 乙';
const docs = new Map<string, VaultDocument>();

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('indexedDB', undefined);
  localStorage.clear();
  docs.clear();
  docs.set(first, { content: '# 甲', revision: 'r1' });
  docs.set(second, { content: secondSource, revision: 'r2' });
  docs.set('项目.canvas', { content: '{"nodes":[],"edges":[]}', revision: 'r3' });
  vault.currentFolder.mockResolvedValue({ folder });
  vault.list.mockImplementation(async () => ({
    folders: ['工作'],
    files: [...docs].map(([path, { content }], index) => ({ path, modified: index + 1, size: content.length })),
  }));
  vault.read.mockImplementation(async ({ path }: { path: string }) => {
    const document = docs.get(path);
    if (!document) throw new Error('原文件无法读取');
    return document;
  });
  vault.write.mockImplementation(async ({ path, expected, content }: { path: string; expected: string | null; content: string }) => {
    const previous = docs.get(path) ?? null;
    if ((previous?.revision ?? null) !== expected) return { outcome: 'conflict', current: previous };
    const revision = String(docs.size + 10);
    docs.set(path, { content, revision });
    return { outcome: 'saved', revision };
  });
  vault.shareList.mockResolvedValue({ items: [] });
  vault.addListener.mockResolvedValue({ remove: async () => {} });
});

afterEach(() => { vi.unstubAllGlobals(); });

async function mount() {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  await Promise.all([import('../SourceEditor'), import('@code-reader/vault-views/base-properties')]);
  await act(async () => root.render(<App />));
  return { host, async unmount() { await act(async () => root.unmount()); host.remove(); } };
}

async function click(host: ParentNode, label: string) {
  const button = [...host.querySelectorAll('button')].find((entry) => (entry.getAttribute('aria-label') ?? entry.textContent?.trim()) === label);
  if (!button) throw new Error(`缺少按钮「${label}」`);
  await act(async () => button.click());
}

function picker(host: HTMLElement) {
  const modal = host.querySelector<HTMLDialogElement>('dialog[aria-label="快速切换笔记"]');
  if (!modal?.open) throw new Error('快速切换对话框尚未打开');
  return modal;
}

const options = (modal: HTMLDialogElement) => [...modal.querySelectorAll('[role="option"]')].map(({ textContent }) => textContent);
const title = (host: HTMLElement) => host.querySelector('header h1')?.textContent;

function search(modal: HTMLDialogElement): HTMLInputElement {
  const input = modal.querySelector<HTMLInputElement>('[role="combobox"]');
  if (!input) throw new Error('缺少文件搜索框');
  return input;
}

async function input(modal: HTMLDialogElement, text: string) {
  await act(async () => {
    const field = search(modal);
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, text);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function enter(modal: HTMLDialogElement) {
  await act(async () => search(modal).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
}

it('知识库能按路径与别名快速跳转，加载别名时 Enter 不会创建同名搜索词', async () => {
  let complete = () => {};
  vault.read.mockImplementationOnce(() => new Promise<VaultDocument>((resolve) => {
    complete = () => resolve(docs.get(second)!);
  }));
  const { host, unmount } = await mount();
  try {
    await click(host, '快速切换笔记');
    let modal = picker(host);
    expect(options(modal).some((value) => value?.includes('项目.canvas'))).toBe(false);
    await input(modal, '工作/甲');
    expect(options(modal)).toContainEqual(expect.stringContaining(first));
    await input(modal, '合同别称');
    await enter(modal);
    expect(vault.write).not.toHaveBeenCalled();
    expect(title(host)).toBe('知识库');
    await act(async () => complete());
    await vi.waitFor(() => expect(options(modal)).toContainEqual(expect.stringContaining(second)));
    await enter(modal);
    expect(title(host)).toBe('乙');
    expect(host.querySelector('dialog[aria-label="快速切换笔记"]')).toBeNull();
    await click(host, '快速切换笔记');
    modal = picker(host);
    expect(options(modal)[0]).toContain(second);
  } finally {
    await unmount();
  }
});

it('从正在编辑的笔记快速新建会先保存编辑，在笔记所在目录新建并可以后退', async () => {
  const { host, unmount } = await mount();
  try {
    await click(host, '打开文件夹 工作');
    await click(host, `打开 ${first}`);
    const view = EditorView.findFromDOM(host.querySelector<HTMLElement>('.cm-editor')!)!;
    await act(async () => view.dispatch({ changes: { from: view.state.doc.length, insert: '\n修改未保存' } }));
    await click(host, '快速切换笔记');
    const modal = picker(host);
    await input(modal, '新的笔记.markdown');
    await click(modal, '新建 新的笔记.markdown');
    expect(docs.get(first)?.content).toBe('# 甲\n修改未保存');
    expect(vault.write).toHaveBeenNthCalledWith(2, { folderId: folder.id, path: '工作/新的笔记.markdown', content: '', expected: null });
    expect(title(host)).toBe('新的笔记');
    await click(host, '后退');
    expect(title(host)).toBe('甲');
  } finally {
    await unmount();
  }
});
