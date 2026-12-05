import type { mobileVault, VaultTrashItem, VaultTrashKind } from '../native-vault';
import { folderName, isAtOrBelow, pathKey } from '../vault-paths';

export interface TrashIO extends Pick<typeof mobileVault, 'directoryIdentity' | 'fileRevision' | 'trashItem' | 'restoreTrashItem'> {
  drafts(folderId: string): Promise<readonly string[]>;
  prepareRestore(folderId: string, item: VaultTrashItem, target: string): Promise<void>;
}

async function requireSavedDrafts(folderId: string, path: string, kind: VaultTrashKind, io: TrashIO) {
  const target = pathKey(path);
  const drafts = await io.drafts(folderId);
  if (drafts.some((draft) => kind === 'directory' ? isAtOrBelow(pathKey(draft), target) : pathKey(draft) === target)) {
    throw new Error('请先保存或另存相关文件的草稿');
  }
}

export async function moveToTrash(folderId: string, path: string, kind: VaultTrashKind, io: TrashIO): Promise<void> {
  await requireSavedDrafts(folderId, path, kind, io);
  const address = { folderId, path };
  const expected = kind === 'directory' ? (await io.directoryIdentity(address)).identity : (await io.fileRevision(address)).revision;
  if ((await io.trashItem({ ...address, kind, expected })).outcome !== 'moved') {
    throw new Error('原件已发生变化，请刷新后重试');
  }
}

export async function restoreFromTrash(folderId: string, item: VaultTrashItem, directory: string | undefined, io: TrashIO): Promise<string> {
  const parent = directory ?? (item.originalPath === null ? undefined : folderName(item.originalPath));
  if (parent === undefined) throw new Error('请选择恢复位置');
  const target = parent ? `${parent}/${item.name}` : item.name;
  await requireSavedDrafts(folderId, target, item.kind, io);
  await io.prepareRestore(folderId, item, target);
  const result = await io.restoreTrashItem({ folderId, id: item.id, directory: parent });
  if (result.outcome === 'restored') return result.path;
  if (result.outcome === 'missing') throw new Error('回收站中已找不到这项内容，请刷新后重试');
  throw new Error('目标位置已有同名项目，请选择另一个文件夹');
}
