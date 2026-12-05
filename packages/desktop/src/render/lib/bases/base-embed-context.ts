import { createContext } from 'react';
import type { BaseNoteEdit } from './base-note-write';

export interface BaseEmbedActions {
  editProperty(edit: BaseNoteEdit): Promise<void>;
  moveNote?: (id: string, from: string, to: string) => Promise<void>;
}

/** 只为活动知识库视图提供写回能力，独立渲染的预览默认只读。 */
export const BaseEmbedActionsContext = createContext<BaseEmbedActions | undefined>(undefined);
