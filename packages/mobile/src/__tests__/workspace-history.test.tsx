// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import App from '../App';

const { vault, hits } = vi.hoisted(() => ({
  vault: {
    currentFolder: vi.fn(), selectFolder: vi.fn(), list: vi.fn(), read: vi.fn(),
    prepareAttachment: vi.fn(), releaseAttachment: vi.fn(), shareList: vi.fn(), addListener: vi.fn(),
  },
  hits: [{ path: '乙.md', location: { from: 5, to: 9, line: 3, term: '正文命中' } }],
}));
vi.mock('../native-vault', () => ({ mobileShell: true, mobileVault: vault }));
vi.mock('../native-recording', () => ({ mobileRecording: {
  status: async () => ({ recording: null }),
  addListener: async () => ({ remove: async () => {} }),
} }));
vi.mock('../sync/SyncPanel', () => ({ SyncPanel: () => null }));
vi.mock('@code-reader/vault-search/react', () => ({ useVaultSearch: () => ({ hits, total: hits.length }) }));

const folder = { id: 'history-vault', name: '导航验收知识库' };
const anotherFolder = { id: 'history-other', name: '另一座知识库' };
const documents = {
  '甲.md': '# 甲\n\n[[#第一节]] · [[#^block-one|引用段落]] · [[乙#第二节]]\n\n## 第一节\n\n带有标识的段落 ^block-one',
  '乙.md': '# 乙\n\n正文命中\n\n## 第二节\n\n[[声音.m4a]] · [[坏附件.m4a]] · [[丙]]',
  '丙.md': '# 丙',
  '丁.md': '# 丁',
};
const scrolled: string[] = [];

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('indexedDB', undefined);
  scrolled.length = 0;
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
    configurable: true,
    value(this: HTMLElement) { scrolled.push(this.textContent ?? ''); },
  });
  vault.currentFolder.mockResolvedValue({ folder });
  vault.selectFolder.mockResolvedValue({ folder: anotherFolder });
  vault.list.mockImplementation(async ({ folderId }: { folderId: string }) => ({
    folders: [],
    files: (folderId === folder.id ? [...Object.keys(documents), '声音.m4a', '坏附件.m4a'] : ['甲.md'])
      .map((path) => ({ path, modified: 1, size: 32 })),
  }));
  vault.read.mockImplementation(async ({ path }: { path: keyof typeof documents }) => ({ content: documents[path], revision: path }));
  vault.prepareAttachment.mockImplementation(async ({ path }: { path: string }) => {
    if (path === '坏附件.m4a') throw new Error('附件暂时无法读取');
    return { token: path, uri: 'file:///isolated-test/history-audio.m4a', size: 32 };
  });
  vault.releaseAttachment.mockResolvedValue(undefined);
  vault.shareList.mockResolvedValue({ items: [] });
  vault.addListener.mockResolvedValue({ remove: async () => {} });
});

afterEach(() => {
  Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
  vi.unstubAllGlobals();
});

async function mount() {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  await Promise.all([import('../SourceEditor'), import('../NotePreview'), import('../AttachmentReader')]);
  await act(async () => root.render(<App />));
  return { host, async unmount() { await act(async () => root.unmount()); host.remove(); } };
}

function button(host: HTMLElement, name: string): HTMLButtonElement {
  const found = [...host.querySelectorAll('button')].find((entry) => (entry.getAttribute('aria-label') ?? entry.textContent?.trim()) === name);
  if (!found) throw new Error(`缺少按钮「${name}」`);
  return found;
}

async function click(host: HTMLElement, name: string) {
  await act(async () => button(host, name).click());
}

async function follow(host: HTMLElement, name: string) {
  const link = await vi.waitFor(() => {
    const found = [...host.querySelectorAll<HTMLAnchorElement>('article a')].find((entry) => entry.textContent === name);
    if (!found) throw new Error(`缺少链接「${name}」`);
    return found;
  });
  await act(async () => link.click());
}

const heading = (host: HTMLElement) => host.querySelector('header h1')?.textContent;

it('在笔记标题、块和附件间前进后退，失败的打开操作保留前进分支', async () => {
  const { host, unmount } = await mount();
  try {
    await click(host, '打开 甲.md');
    await click(host, '预览');
    await follow(host, '第一节');
    await follow(host, '引用段落');
    expect(scrolled.at(-1)).toContain('带有标识的段落');
    await follow(host, '乙');
    expect(heading(host)).toBe('乙');
    expect(scrolled.at(-1)).toBe('第二节');
    await follow(host, '声音.m4a');
    expect(heading(host)).toBe('声音.m4a');
    expect(button(host, '关闭附件阅读').disabled).toBe(false);
    await click(host, '后退');
    expect(heading(host)).toBe('乙');
    expect(scrolled.at(-1)).toBe('第二节');
    await follow(host, '坏附件.m4a');
    expect(host.textContent).toContain('附件暂时无法读取');
    expect(heading(host)).toBe('乙');
    expect(button(host, '前进').disabled).toBe(false);
    await click(host, '前进');
    expect(heading(host)).toBe('声音.m4a');
    await click(host, '关闭附件阅读');
    expect(heading(host)).toBe('乙');
    await click(host, '后退');
    expect(heading(host)).toBe('甲');
    expect(scrolled.at(-1)).toContain('带有标识的段落');
    await click(host, '后退');
    expect(scrolled.at(-1)).toBe('第一节');
  } finally {
    await unmount();
  }
});

it('打开新路径只在成功后清除前进分支，并保留源码搜索位置', async () => {
  const { host, unmount } = await mount();
  try {
    await click(host, '打开 甲.md');
    await click(host, '返回知识库');
    const input = host.querySelector<HTMLInputElement>('input[type="search"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '正文命中');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click(host, '打开 乙.md');
    const match = () => host.querySelector('[class*="sourceMatch"]')?.textContent;
    expect(match()).toBe('正文命中');
    await click(host, '后退');
    expect(heading(host)).toBe('甲');
    await click(host, '前进');
    expect(heading(host)).toBe('乙');
    expect(match()).toBe('正文命中');
    await click(host, '后退');
    await click(host, '预览');
    await follow(host, '乙');
    expect(heading(host)).toBe('乙');
    expect(button(host, '前进').disabled).toBe(true);
    await click(host, '返回知识库');
    await click(host, '更换知识库文件夹');
    await click(host, '打开 甲.md');
    expect(button(host, '后退').disabled).toBe(true);
  } finally {
    await unmount();
  }
});

it('刷新知识库后，导航跳过已移走的文件', async () => {
  const { host, unmount } = await mount();
  try {
    await click(host, '打开 甲.md');
    await click(host, '预览');
    await follow(host, '乙');
    await follow(host, '丙');
    expect(heading(host)).toBe('丙');
    vault.list.mockResolvedValue({ files: [
      { path: '甲.md', modified: 1, size: 32 },
      { path: '丙.md', modified: 1, size: 32 },
    ], folders: [] });
    await click(host, '返回知识库');
    await click(host, '打开 丙.md');
    await click(host, '预览');
    await click(host, '后退');
    expect(heading(host)).toBe('甲');
    await click(host, '前进');
    expect(heading(host)).toBe('丙');
  } finally {
    await unmount();
  }
});
