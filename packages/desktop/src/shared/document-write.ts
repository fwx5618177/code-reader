/** 渲染进程对知识条目执行变更时，向主进程传入正文文件相关的上下文。 */
export interface DocumentWrite {
  itemId: string;
  /** 选定目标知识库后才可以执行的写入。 */
  expectedWorkspaceId?: string;
  expectedFolderId?: string;
  /** 新建文件时要求使用原文件名，已占用则失败。 */
  exactTitle?: boolean;
  /** 编辑器最近一次载入或保存的正文哈希 */
  baseHash?: string;
  baseTitle?: string;
}

export interface FolderWrite {
  folderId: string;
  expectedWorkspaceId?: string;
  expectedFolderId?: string;
}

export type StorageWrite = DocumentWrite | FolderWrite;

export const FILE_SOURCE_CONFLICT = '文件已被外部修改';
export const FILE_CONFLICT_COPY_SAVED = '已另存冲突副本';
