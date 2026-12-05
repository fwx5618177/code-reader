// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { VaultDocument } from '../native-vault';
import { useNote } from '../use-note';

const { read, clearDraft } = vi.hoisted(() => ({
  read: vi.fn(),
  clearDraft: vi.fn(),
}));
vi.mock('../native-vault', () => ({ mobileVault: { read } }));
vi.mock('../drafts', () => ({
  readDraft: async (_folder: string, path: string) => path === 'B.md' ? { content: 'B', revision: 'r2' } : null,
  persistDraft: clearDraft,
}));

it('取消图谱导航后，即使慢文件和旧草稿清理稍后返回也保留原笔记', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const root = createRoot(document.createElement('div'));
  let editor: ReturnType<typeof useNote>;
  const onSaved = () => undefined;
  function Harness() {
    editor = useNote(onSaved);
    return null;
  }
  const folder = { id: 'vault', name: '测试知识库' };
  try {
    read.mockResolvedValueOnce({ content: 'A', revision: 'r1' });
    await act(async () => root.render(<Harness />));
    await act(async () => { expect(await editor.open(folder, 'A.md')).toBe(true); });
    for (const at of ['read', 'draft']) {
      const abort = new AbortController();
      let release: () => void = () => {};
      const destination = { content: 'B', revision: 'r2' };
      if (at === 'read') {
        read.mockImplementationOnce(() => new Promise<VaultDocument>((done) => { release = () => done(destination); }));
      } else {
        read.mockResolvedValueOnce(destination);
        clearDraft.mockImplementationOnce(() => new Promise<void>((done) => { release = done; }));
      }
      let result: Promise<boolean> | undefined;
      await act(async () => {
        result = editor.open(folder, 'B.md', abort.signal);
        await vi.waitFor(() => expect(at === 'read' ? read : clearDraft).toHaveBeenCalledTimes(at === 'read' ? 2 : 1));
      });
      await act(async () => { abort.abort(); });
      expect(editor!.note?.path).toBe('A.md');
      expect(editor!.busy).toBe(false);
      await act(async () => {
        release();
        expect(await result).toBe(false);
      });
      expect(editor!.note?.path).toBe('A.md');
    }
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
