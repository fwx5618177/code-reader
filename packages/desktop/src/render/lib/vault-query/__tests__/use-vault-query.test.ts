import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { SearchCommand, SearchResponse } from '@code-reader/vault-search/protocol';
import type { QuerySubscription } from '@code-reader/vault-search/react';
import type { WorkspaceInfo } from '../../../types/electron';
import { workspaceService } from '../../../services/workspaceService';
import type { CanvasFileEntry } from '../../canvas/canvas-files';
import { DocumentEditorManager, getEditorManager } from '../../core/editor-model/editor-manager';
import { createSuccessResult } from '../../core/save-engine/types';
import type { VaultQueryContextValue } from '../context';
import { useDesktopVaultQuery } from '../use-vault-query';

const first: CanvasFileEntry = {
  path: '原目录/资料.txt',
  item: {
    id: 'active-note', title: '资料.txt', type: 'note', status: 'ready',
    relativeFilePath: '原目录/资料.txt', content: '旧正文', tagIds: [],
    isFavorite: false, isPinned: false, isIndexed: false, viewCount: 0,
    createdAt: new Date('2026-12-01T00:00:00.000Z'), updatedAt: new Date('2026-12-01T00:00:00.000Z'),
  },
};
const catalog = [first, {
  ...first, item: { ...first.item, id: 'other-note', content: '另一份旧稿' },
}];

it('首次查询先发送现有草稿，保存正文读取仍由当前知识库快照提供', async () => {
  const manager = getEditorManager({ unusedInstanceTTL: 0 });
  const { model } = manager.acquire('active-note', {
    initialContent: '旧正文', autoSaveEnabled: false,
    executor: {
      save: async ({ versionId, contentHash, documentId }) => createSuccessResult(versionId, contentHash, documentId),
    },
  }).instance;
  model.updateContent('首行\n查询位置');
  const { model: other } = manager.acquire('other-note', {
    initialContent: '另一份旧稿', autoSaveEnabled: false,
    executor: {
      save: async ({ versionId, contentHash, documentId }) => createSuccessResult(versionId, contentHash, documentId),
    },
  }).instance;
  other.updateContent('标题\n空行\n查询位置');

  const original = vi.spyOn(workspaceService, 'getCurrent').mockResolvedValue({ id: 'workspace-id' } as WorkspaceInfo);
  const sent: SearchCommand[] = [];
  const worker = {
    postMessage: (message: SearchCommand) => { sent.push(message); },
    terminate: vi.fn(),
    onmessage: undefined as ((event: MessageEvent<SearchResponse>) => void) | undefined,
    onerror: undefined,
  };
  const spawn = vi.fn(function () { return worker; });
  vi.stubGlobal('Worker', spawn);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const element = document.createElement('div');
  document.body.append(element);
  const root = createRoot(element);
  const opened = vi.fn();
  let value: VaultQueryContextValue | undefined;
  let subscription: QuerySubscription | undefined;
  function Harness() {
    value = useDesktopVaultQuery(catalog, opened);
    return null;
  }

  try {
    await act(async () => { root.render(createElement(Harness)); });
    expect(spawn).toHaveBeenCalledOnce();
    expect(sent[0]).toEqual({ type: 'open', folderId: 'workspace-id' });
    expect(value?.describe('active-note')).toEqual({ id: 'active-note', title: '资料', type: 'note' });
    expect(value?.describe('other-note')).toEqual({ id: 'other-note', title: '资料', type: 'note' });

    await act(async () => {
      subscription = value?.subscribe('content:查询', 10, vi.fn());
    });
    const query = sent.findIndex((message) => message.type === 'query' && message.channel !== 0);
    expect(query).toBeGreaterThan(0);
    expect(sent.slice(0, query)).toContainEqual(expect.objectContaining({
      type: 'catalog', drafts: [
        { path: first.path, key: 'active-note', content: '首行\n查询位置' },
        { path: first.path, key: 'other-note', content: '标题\n空行\n查询位置' },
      ],
    }));

    await act(async () => {
      worker.onmessage?.({ data: { type: 'read', id: 88, paths: ['other-note', 'active-note', '未知'] } } as MessageEvent<SearchResponse>);
    });
    expect(sent).toContainEqual({ type: 'source', id: 88, documents: [
      { path: 'other-note', content: '另一份旧稿' }, { path: 'active-note', content: '旧正文' },
    ] });

    value?.open('active-note', { from: 0, to: 2, line: 1, term: '查询' });
    expect(opened).toHaveBeenCalledWith('active-note', { line: 2, block: 1 });
    value?.open('other-note', { from: 0, to: 2, line: 1, term: '查询' });
    expect(opened).toHaveBeenCalledWith('other-note', { line: 3, block: 2 });
    await act(async () => { subscription?.close(); });
    expect(sent).toContainEqual(expect.objectContaining({ type: 'cancel', channel: expect.any(Number) }));
  } finally {
    act(() => { root.unmount(); });
    element.remove();
    original.mockRestore();
    vi.unstubAllGlobals();
    DocumentEditorManager.resetInstance();
  }
});
