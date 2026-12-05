import { expect, it, vi } from 'vitest';
import { moveToTrash, restoreFromTrash, type TrashIO } from '../organize/trash';
import type { VaultTrashItem } from '../native-vault';

const folderId = 'vault';
const entry: VaultTrashItem = {
  id: 'cr-86218af4-3496-4af1-86f9-d2e70d9ae0ea', name: '原稿', kind: 'directory', originalPath: '写作/原稿', deletedAt: 1760000000000,
};

function service(overrides: Partial<TrashIO> = {}): TrashIO {
  return {
    drafts: async () => [],
    directoryIdentity: vi.fn(async () => ({ identity: 'directory-id' })),
    fileRevision: vi.fn(async () => ({ revision: 'file-revision' })),
    trashItem: vi.fn(async () => ({ outcome: 'moved' } as const)),
    prepareRestore: vi.fn(async () => undefined),
    restoreTrashItem: vi.fn(async () => ({ outcome: 'restored', path: entry.originalPath! } as const)),
    ...overrides,
  };
}

it('回收前检查整棵目录的本机草稿，忽略不同目录中的同前缀笔记', async () => {
  const protectedDraft = service({ drafts: async () => ['写作/原稿/章一.md'] });
  await expect(moveToTrash(folderId, '写作/原稿', 'directory', protectedDraft)).rejects.toThrow('草稿');
  expect(protectedDraft.trashItem).not.toHaveBeenCalled();
  const allowed = service({ drafts: async () => ['写作/原稿备份/章一.md'] });
  await moveToTrash(folderId, '写作/原稿', 'directory', allowed);
  expect(allowed.trashItem).toHaveBeenCalledWith({ folderId, path: '写作/原稿', kind: 'directory', expected: 'directory-id' });
});

it('文件回收验证内容修订号，原件变化时报告冲突', async () => {
  const io = service({ trashItem: vi.fn(async () => ({ outcome: 'conflict' } as const)) });
  await expect(moveToTrash(folderId, '写作/笔记.md', 'file', io)).rejects.toThrow('变化');
  expect(io.trashItem).toHaveBeenCalledWith({ folderId, path: '写作/笔记.md', kind: 'file', expected: 'file-revision' });
});

it('恢复目录前保护目标目录中的草稿，也区分原位置与显式选择的根目录', async () => {
  const io = service({ drafts: async () => ['写作/原稿/章二.md'] });
  await expect(restoreFromTrash(folderId, entry, undefined, io)).rejects.toThrow('草稿');
  expect(io.restoreTrashItem).not.toHaveBeenCalled();
  await restoreFromTrash(folderId, entry, '', io);
  expect(io.restoreTrashItem).toHaveBeenCalledWith({ folderId, id: entry.id, directory: '' });
});

it('旧回收记录要求选择恢复位置，原路径冲突时提示可更换目录', async () => {
  const legacy = { ...entry, originalPath: null };
  const io = service({ restoreTrashItem: vi.fn(async () => ({ outcome: 'conflict' } as const)) });
  await expect(restoreFromTrash(folderId, legacy, undefined, io)).rejects.toThrow('选择');
  expect(io.restoreTrashItem).not.toHaveBeenCalled();
  await expect(restoreFromTrash(folderId, entry, undefined, io)).rejects.toThrow('同名');
  expect(io.restoreTrashItem).toHaveBeenCalledWith({ folderId, id: entry.id, directory: '写作' });
});

it('先持久化回收站条目和目标，再向原生桥提交恢复', async () => {
  const io = service();
  await restoreFromTrash(folderId, entry, '新位置', io);
  expect(io.prepareRestore).toHaveBeenCalledWith(folderId, entry, '新位置/原稿');
  expect(vi.mocked(io.prepareRestore).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(io.restoreTrashItem).mock.invocationCallOrder[0]!);
  const blocked = service({ prepareRestore: async () => { throw new Error('同步记录写入失败'); } });
  await expect(restoreFromTrash(folderId, entry, '新位置', blocked)).rejects.toThrow('同步记录');
  expect(blocked.restoreTrashItem).not.toHaveBeenCalled();
});
