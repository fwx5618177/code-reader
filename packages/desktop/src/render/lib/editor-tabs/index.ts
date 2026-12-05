// ================================
// 写作模式标签页与分栏
// ================================

export {
  editorTabsReducer,
  selectActiveDocId,
  isSplitView,
  referencedDocIds,
} from './tabs-state';
export type { PaneIndex, PaneView, TabGroup, EditorTabsState, EditorTabsAction, EditorTabsLayout } from './tabs-state';
export { loadEditorTabsState, normalizeEditorTabsState, saveEditorTabsState } from './tabs-storage';
