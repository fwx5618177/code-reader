const pending = new Map<string, Promise<void>>();

/** 同一知识库的整理与同步共用原文件，按提交顺序完成一次完整的变更。 */
export async function runVaultOperation<T>(folderId: string, action: () => Promise<T>): Promise<T> {
  const previous = pending.get(folderId) ?? Promise.resolve();
  let release!: () => void;
  const done = new Promise<void>((resolve) => { release = resolve; });
  const turn = previous.then(() => done);
  pending.set(folderId, turn);
  await previous;
  try {
    return await action();
  } finally {
    release();
    if (pending.get(folderId) === turn) pending.delete(folderId);
  }
}
