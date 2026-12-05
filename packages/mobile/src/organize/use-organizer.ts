import { useEffect, useRef, useState } from 'react';
import type { VaultLinkIndex } from '../graph/vault-link-index';
import { mobileVault, type VaultTrashItem, type VaultTrashKind } from '../native-vault';
import { runVaultOperation } from '../vault-operation';
import { applyRelocation, planRelocation, type RelocationJob, type RelocationResult } from './relocation';
import { readRelocation, relocationIO } from './relocation-journal';
import { moveToTrash, restoreFromTrash } from './trash';
import { recordVaultRestore } from '../sync/mobile-state';

type TrashCommand = { kind: 'trash'; path: string; itemKind: VaultTrashKind };
export type OrganizeCommand = { kind: 'directory'; target: string }
  | { kind: 'file'; path: string; target: string; expectedRevision?: string } | { kind: 'folder'; path: string; target: string }
  | TrashCommand | { kind: 'restore'; item: VaultTrashItem; directory?: string };
type AppliedCommand = { kind: 'directory'; target: string } | { kind: 'restore'; target: string }
  | { kind: 'file' | 'folder'; path: string; target: string; result: RelocationResult } | TrashCommand;

const trashIO = {
  drafts: relocationIO.drafts,
  directoryIdentity: relocationIO.directoryIdentity,
  fileRevision: relocationIO.revision,
  trashItem: (input: Parameters<typeof mobileVault.trashItem>[0]) => mobileVault.trashItem(input),
  restoreTrashItem: (input: Parameters<typeof mobileVault.restoreTrashItem>[0]) => mobileVault.restoreTrashItem(input),
  async prepareRestore(folderId: string, item: VaultTrashItem, target: string) {
    const { items } = await mobileVault.listTrash({ folderId });
    const live = items.find(({ id }) => id === item.id);
    if (live?.name !== item.name || live.kind !== item.kind || live.originalPath !== item.originalPath) {
      throw new Error('回收站条目已发生变化，请刷新后重试');
    }
    await recordVaultRestore(folderId, item.id, target, item.kind === 'directory');
  },
};

const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

export function useOrganizer(folderId: string | undefined, links: VaultLinkIndex | null) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [job, setJob] = useState<RelocationJob>();
  const working = useRef(false);

  useEffect(() => {
    setJob(undefined);
    setError('');
    if (!folderId) return;
    let active = true;
    void readRelocation(folderId).then((saved) => { if (active) setJob(saved); }, (failure: unknown) => {
      if (active) setError(errorMessage(failure));
    });
    return () => { active = false; };
  }, [folderId]);

  async function run(command: OrganizeCommand | undefined, finishEditor: () => Promise<boolean>,
    onError?: (message: string) => void): Promise<AppliedCommand | undefined> {
    if (!folderId || !links || working.current) return;
    working.current = true;
    setBusy(true);
    setError('');
    try {
      return await runVaultOperation<AppliedCommand | undefined>(folderId, async () => {
        if (!(await finishEditor())) throw new Error('请先保存或另存正在编辑的笔记');
        if (command?.kind === 'directory') {
          await mobileVault.createDirectory({ folderId, path: command.target });
          return command;
        }
        if (command?.kind === 'trash') {
          await moveToTrash(folderId, command.path, command.itemKind, trashIO);
          return command;
        }
        if (command?.kind === 'restore') {
          return { kind: 'restore', target: await restoreFromTrash(folderId, command.item, command.directory, trashIO) };
        }
        let current = await readRelocation(folderId);
        if (command) {
          if (current) throw new Error('请先处理上次移动剩余的链接更新');
          current = await planRelocation(
            { folderId, path: command.path }, command.target, relocationIO, links,
            command.kind === 'folder' ? 'directory' : 'file', command.kind === 'file' ? command.expectedRevision : undefined,
          );
        }
        if (!current) return undefined;
        const result = await applyRelocation(current, relocationIO);
        if (!result.moved) throw new Error('原文件已变化，或目标位置已有同名项目');
        return { kind: current.kind === 'directory' ? 'folder' : 'file', path: current.path, target: current.target, result };
      });
    } catch (failure) {
      const message = errorMessage(failure);
      setError(message);
      onError?.(message);
      return undefined;
    } finally {
      if (!command || command.kind === 'file' || command.kind === 'folder') await readRelocation(folderId).then(setJob, () => undefined);
      working.current = false;
      setBusy(false);
    }
  }

  async function discard() {
    if (!folderId || working.current) return;
    working.current = true;
    setBusy(true);
    try {
      await relocationIO.clear(folderId);
      setJob(undefined);
      setError('');
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      working.current = false;
      setBusy(false);
    }
  }

  return { run, discard, busy, error, job: job?.folderId === folderId ? job : undefined, resetError: () => setError('') };
}
