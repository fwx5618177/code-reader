import React, { useState, useEffect, useCallback, useMemo, useReducer, useRef } from 'react';
import Layout from './components/Layout';
import QuickInput, { type QuickInputData, type QuickInputRetry } from './components/QuickInput';
import { appendImageEmbeds, importNoteImages, isImageFile } from './lib/knowledge/note-images';
import { BrowserClipperInbox } from './components/BrowserClipperInbox';
import { useBrowserClips } from './components/BrowserClipperInbox/use-browser-clips';
import { useWorkspaces } from './components/WorkspaceSelector/workspace-ui';
import type { BrowserClipReceipt } from '../shared/browser-clipper';
import { importBrowserCapture, type BrowserClipImportOptions } from './lib/browser-clipper';
import { getOrCreateDailyNote } from './lib/daily-notes';
import { ipcErrorMessage } from './lib/utils/ipc-error';
import SearchPanel from './components/SearchPanel';
import SettingsPanel from './components/SettingsPanel';
import { ObsidianSettingsMigration } from './components/SettingsPanel/ObsidianSettingsMigration';
import EditorFooter from './components/EditorFooter';
import WelcomeGuide, { wasWelcomeGuideDismissed } from './components/WelcomeGuide';
import UserGuide from './components/UserGuide';
import WritingSidebar, { type CreateDocumentOptions } from './components/WritingSidebar';
import VersionHistory from './components/VersionHistory';
import TitleInput from './components/TitleInput';
import SplitEditor from './components/SplitEditor';
import PaneEditor, { type PaneEditorProps } from './components/SplitEditor/PaneEditor';
import type { CanvasBindings } from './components/CanvasEditor/CanvasCardBody';
import type { BaseBindings } from './components/BaseEditor/BaseEditor';
import PageSettings from './components/PageSettings';
import PageSurface from './components/PageSettings/PageSurface';
import { useEditorTabs } from './hooks/useEditorTabs';
import { usePageSettings } from './hooks/usePageSettings';
import { useNavigationHistory, type NavigationDestination } from './hooks/useNavigationHistory';
import { PAGE_CONTENT_WIDTH_VALUES } from './lib/editor/page-settings';

import VirtualFolders, { VirtualFolder } from './components/VirtualFolders';
import InputDialog, { ConfirmDialog } from './components/InputDialog';
import KnowledgeWorkspace from './components/KnowledgeWorkspace';
import { EMPTY_FILTERS, type ItemFilters } from './components/KnowledgeWorkspace/filtering';
import { loadPrefs } from './components/KnowledgeWorkspace/preferences';
import AgentActivityPanel from './components/AgentActivity';
import { categorizationReview } from './lib/categorization/reviewStore';
import BacklinksPanel from './components/BacklinksPanel';
import ResizablePanel from './components/ResizablePanel';
import {
  CalendarPanel,
  DocumentTags,
  GraphPanel,
  PanelEmpty,
  RecordingsPanel,
  SidebarItemList,
  SidebarSearch,
  TagCloud,
  WritingOutline,
  LatexOutline,
  describeReading,
  describeUpdated,
} from './components/SidebarPanels';
import PluginViewsPanel from './components/PluginHost/PluginViews';
import { useAppCommand } from './components/PluginHost';
import { WorkspaceLayouts } from './components/WorkspaceLayouts';
import { WritingProjects } from './components/WritingProjects';
import { DailyNoteSettings } from './components/DailyNoteSettings';
import { PagePreview } from './components/PagePreview';
import { PAGE_PREVIEW_SETTING, readPagePreviewMode, resolvePagePreview, type PagePreviewMode } from './lib/links/page-preview';
import {
  ReadingShelf,
  ReadingView,
  isOnShelf,
  type CreateExcerptInput,
} from './components/ReadingWorkspace';
import {
  useDocuments,
  PLACEHOLDERS,
  fileTypeRegistry,
  getFileTypeId,
  keepFileExtension,
  type DocumentTypeId,
} from './lib/documents';
import { ensureExtension } from './lib/documents/file-types';
import { pickRecentDocuments, sortByRecentUpdate } from './lib/documents/recent';
import { isWritingDocument } from './lib/documents/constants';
import { createCanvasFiles, movedCanvasFiles } from './lib/canvas/canvas-files';
import { updateCanvasFileMoves } from './lib/canvas/canvas-file-moves';
import { folderPathResolver } from './lib/transfer/exporter';
import { DOCUMENT_EXTENSIONS, isStructuredFile, keepStructuredFileType } from '@code-reader/reading-formats/document-extensions';
import { baseWorkspaceRows, type BaseWorkspaceRow } from './lib/bases/base-rows';
import { applyBaseNoteEdit } from './lib/bases/base-note-write';
import { BaseEmbedActionsContext } from './lib/bases/base-embed-context';
import { useBaseLayoutCatalog } from './lib/bases/base-layouts';
import { writeBaseProperty } from '@code-reader/vault-views/base-properties';
import { isReadableItem, itemOpenTarget } from './lib/knowledge/open-target';
import { useKnowledgeBase } from './lib/knowledge/useKnowledgeBase';
import { VaultQueryContext } from './lib/vault-query/context';
import { useDesktopVaultQuery } from './lib/vault-query/use-vault-query';
import { notifyKnowledgeChanged, onKnowledgeChanged } from './lib/knowledge/changes';
import { FILE_CONFLICT_COPY_SAVED } from '../shared/document-write';
import { refreshAfterSync } from './lib/sync/refresh';
import { captureQuickInputBatch, requestProcessing } from './lib/knowledge/service';
import { knowledgeRepository } from './lib/knowledge/repository';
import { syncFolderNoteProperties, syncTagsFromFrontMatter, writeBackAgentTags } from './lib/knowledge/front-matter-tags';
import { SMART_FOLDER_PRESETS } from './lib/knowledge/filter-rules';
import type { KnowledgeItem } from './types/knowledge';
import { buildFolderTree, listFolderPaths, wouldCreateCycle, type FolderTreeNode } from './lib/folders/types';
import {
  createLinkResolver,
  displayTitle,
  extractDocumentLinks,
  isLinkableTitle,
  linkRepository,
  LinkIndex,
  LinkResolverContext,
  normalizeLinkTarget,
  planFileLinkMove,
  planFileLinkRename,
  planLinkRename,
  addBlockIdToMarkdown,
  useLinkIndex,
  useRelatedLinks,
} from './lib/links';
import {
  parseWikiLinkInner,
  type BlockIdSlot,
  type RevealRequest,
  type SourceLocation,
} from './lib/markdown';
import {
  ChevronDown,
  ChevronRight,
  Plus,
  PenTool,
  X,
  History,
  Link2,
  LayoutTemplate,
  PenLine,
  Eye,
  Columns2,
} from 'lucide-react';
import {
  AppMode,
  APP_MODE_CONFIGS,
  appReducer,
  DEFAULT_APP_STATE,
  getActiveSidebarPanel,
} from './types/app-modes';
import { aiConfigService } from './services/aiConfigService';
import { flushAll, registerFlush } from './services/flushRegistry';
import { shortcutSettings } from './services/shortcutSettings';
import { shouldIgnoreShortcut } from './lib/plugins/keybindings';
import { formatShortcutHint, useShortcutLabels } from './hooks/useShortcutLabels';
import { getEditorManager } from './lib/core';
import { pickRecentlyRead, resolveArticle } from './lib/reading';
import type { PaneView } from './lib/editor-tabs';
import { capturePanelSizes, PANELS, restorePanelSizes } from './lib/layout/panel-sizes';
import { pruneWorkspaceTabs, type KnowledgeLayout, type WorkspaceLayoutSnapshot } from './lib/layout/workspace-layouts';
import { BookmarkPanel } from '@code-reader/vault-views/bookmark-panel';
import { QuickNoteSwitcher, useRecentQuickNotes } from '@code-reader/vault-views/quick-note-switcher';
import { quickNoteFileName, type QuickNoteCandidate } from '@code-reader/vault-views/quick-notes';
import { createDailyNoteLookup, dailyNotePath, dailyNoteSettingsChanged, dailyNoteSettingsKey,
  DEFAULT_DAILY_NOTE_SETTINGS, localDayKey, readDailyNoteSettings } from '@code-reader/vault-views/daily-notes';
import { bookmarkKey, bookmarksChanged, refreshBookmarkTargets, type BookmarkSearchDisplay, type BookmarkTarget } from '@code-reader/vault-views/bookmarks';
import { createObsidianBookmarkPathResolver, mapObsidianBookmarkTargets, mergeObsidianBookmarks, parseObsidianBookmarks,
  type BookmarkDraft } from '@code-reader/vault-views/obsidian-bookmarks';
import bookmarkStyles from '@code-reader/vault-views/bookmarks.module.scss';
import './App.scss';

/** 写作区的视图模式（底栏切换；⌘/ 在编辑与预览间切换，⌘⇧/ 切换分屏） */
const WRITING_VIEW_MODES: ReadonlyArray<{ mode: PaneView; label: string; icon: React.ReactNode }> = [
  { mode: 'edit', label: '编辑', icon: <PenLine size={14} /> },
  { mode: 'preview', label: '预览（⌘/）', icon: <Eye size={14} /> },
  { mode: 'split', label: '分屏：编辑与预览并排（⌘⇧/）', icon: <Columns2 size={14} /> },
];

const App: React.FC = () => {
  const shortcuts = useShortcutLabels();
  // Use reducer for app state management
  const [appState, dispatch] = useReducer(appReducer, DEFAULT_APP_STATE);

  // Local UI state
  const [explorerExpanded, setExplorerExpanded] = useState(true);
  const [notice, setNotice] = useState<string | null>(null);
  const captureRunning = useRef(false);
  const [importProgress, setImportProgress] = useState<{ done: number; total: number }>();
  const [importIssue, setImportIssue] = useState<string>();
  const [browserClipperOpen, setBrowserClipperOpen] = useState(false);
  const [bookmarks, setBookmarks] = useState<{ scope: string; seed?: BookmarkTarget }>();
  const [bookmarkedQuery, setBookmarkedQuery] = useState<{ query: string; display?: BookmarkSearchDisplay }>();
  const [knowledgeLayout, setKnowledgeLayout] = useState<KnowledgeLayout>(() => ({ view: 'items', graphMode: 'global', prefs: loadPrefs() }));
  const [knowledgeDetailsRequest, setKnowledgeDetailsRequest] = useState<{ id: string; content?: boolean } | null>(null);
  const [quickImages, setQuickImages] = useState<File[]>();
  const [knowledgeViewRequest, setKnowledgeViewRequest] = useState<{ view: KnowledgeLayout['view']; prefs?: KnowledgeLayout['prefs'];
    graphMode?: KnowledgeLayout['graphMode']; graphBookmark?: Extract<BookmarkTarget, { kind: 'graph' }> }>();
  const [openLayoutsFor, setOpenLayoutsFor] = useState<string>();
  const [openProjectsFor, setOpenProjectsFor] = useState<string>();
  const [openDailySettingsFor, setOpenDailySettingsFor] = useState<string>();
  const [dailySettingsRevision, setDailySettingsRevision] = useState(0);
  const [quickSwitcher, setQuickSwitcher] = useState<{ scope: string; folderId?: string }>();
  const [pagePreviewMode, setPagePreviewMode] = useState(readPagePreviewMode);
  const browserClips = useBrowserClips();
  const currentWorkspace = useWorkspaces().find((workspace) => workspace.isCurrent);
  const layoutScope = currentWorkspace?.id;
  const layoutDialogOpen = Boolean(layoutScope && openLayoutsFor === layoutScope);
  const projectsDialogOpen = Boolean(layoutScope && openProjectsFor === layoutScope);
  const dailySettingsOpen = Boolean(layoutScope && openDailySettingsFor === layoutScope);
  const quickSwitcherOpen = !!quickSwitcher && quickSwitcher.scope === layoutScope;

  // 知识库：SQLite 是唯一数据源，知识库、写作、阅读、Agent 共用
  const kb = useKnowledgeBase(true);
  const layoutSource = useRef({ scope: layoutScope, items: kb.items, folders: kb.folders, tags: kb.tags });
  layoutSource.current = { scope: layoutScope, items: kb.items, folders: kb.folders, tags: kb.tags };
  const openWorkspaceLayouts = useCallback(() => {
    if (layoutScope) setOpenLayoutsFor(layoutScope);
  }, [layoutScope]);
  useAppCommand('app.workspaceLayouts', '管理工作区布局', openWorkspaceLayouts, Boolean(layoutScope));
  const openWritingProjects = useCallback(() => {
    if (layoutScope && !document.querySelector('dialog[open]')) setOpenProjectsFor(layoutScope);
  }, [layoutScope]);
  useAppCommand('app.writingProjects', '管理写作项目', openWritingProjects, Boolean(layoutScope && !projectsDialogOpen));
  const dailyEnabled = Boolean(layoutScope && !kb.loading && !layoutDialogOpen && !dailySettingsOpen && !quickSwitcherOpen &&
    !browserClipperOpen && !appState.settingsOpen && !appState.quickInputOpen);
  const openDailySettings = useCallback(() => {
    if (layoutScope && dailyEnabled && !document.querySelector('dialog[open]')) setOpenDailySettingsFor(layoutScope);
  }, [dailyEnabled, layoutScope]);
  useAppCommand('app.dailyNoteSettings', '日记设置', openDailySettings, dailyEnabled);
  useEffect(() => {
    if (!layoutScope) return;
    const update = () => setDailySettingsRevision((value) => value + 1);
    const onLocalUpdate = (event: Event) => { if ((event as CustomEvent).detail === layoutScope) update(); };
    const onRemoteUpdate = (event: StorageEvent) => { if (!event.key || event.key === dailyNoteSettingsKey(layoutScope)) update(); };
    window.addEventListener(dailyNoteSettingsChanged, onLocalUpdate);
    window.addEventListener('storage', onRemoteUpdate);
    return () => {
      window.removeEventListener(dailyNoteSettingsChanged, onLocalUpdate);
      window.removeEventListener('storage', onRemoteUpdate);
    };
  }, [layoutScope]);
  const dailySettings = useMemo(() => layoutScope ? readDailyNoteSettings(layoutScope) : DEFAULT_DAILY_NOTE_SETTINGS,
    [layoutScope, dailySettingsRevision]);
  useEffect(() => {
    function syncPagePreview(event: StorageEvent) {
      if (event.key === PAGE_PREVIEW_SETTING || event.key === null) setPagePreviewMode(readPagePreviewMode());
    }
    window.addEventListener('storage', syncPagePreview);
    return () => window.removeEventListener('storage', syncPagePreview);
  }, []);
  function changePagePreviewMode(mode: PagePreviewMode) {
    localStorage.setItem(PAGE_PREVIEW_SETTING, mode);
    setPagePreviewMode(mode);
  }
  const resolveFolderPath = useMemo(() => folderPathResolver(kb.folders), [kb.folders]);
  const clipFolders = useMemo(() => listFolderPaths(kb.folders).map((folder) => ({
    ...folder, relativePath: resolveFolderPath(folder.id).join('/'),
  })), [kb.folders, resolveFolderPath]);
  const clipNotes = useMemo(() => kb.items
    .filter((item) => !item.isDeleted && isWritingDocument(item) && !item.filePath
      && DOCUMENT_EXTENSIONS.markdown.some((extension) => (item.relativeFilePath ?? item.title).toLowerCase().endsWith(extension)))
    .map(({ id, title, folderId, relativeFilePath }) => ({
      id, title: displayTitle(title), path: relativeFilePath ?? [...resolveFolderPath(folderId), title].join('/'),
    })), [kb.items, resolveFolderPath]);
  const dailyLookup = useMemo(() => createDailyNoteLookup(clipNotes.map(({ path }) => path)), [clipNotes]);
  const diaryForDay = useCallback((day: string) => {
    try { return dailyLookup(day, dailySettings); } catch { return undefined; }
  }, [dailyLookup, dailySettings]);
  const dailyDestination = useCallback((day: string) => dailyLookup(day, dailySettings) ?? dailyNotePath(day, dailySettings), [dailyLookup, dailySettings]);
  const canvasFiles = useMemo(() => createCanvasFiles(kb.items, resolveFolderPath), [kb.items, resolveFolderPath]);
  const queryFiles = useMemo(() => kb.items.map((item) => ({
    item,
    path: item.relativeFilePath ?? [...resolveFolderPath(item.folderId), item.title.trim() ? item.title : PLACEHOLDERS.TITLE].join('/'),
  })), [kb.items, resolveFolderPath]);
  const previousCanvasFiles = useRef(canvasFiles);
  const canvasMovesQueue = useRef(Promise.resolve());
  useEffect(() => {
    const before = previousCanvasFiles.current;
    previousCanvasFiles.current = canvasFiles;
    const moved = movedCanvasFiles(before, canvasFiles);
    if (!moved.size) return;
    canvasMovesQueue.current = canvasMovesQueue.current.then(async () => {
      const result = await updateCanvasFileMoves(before, canvasFiles, moved);
      if (result.updated) notifyKnowledgeChanged();
      if (result.failed) setNotice(`${result.failed} 张画布中的文件引用更新失败`);
    }).catch((error: unknown) => {
      console.error('更新画布文件引用失败:', error);
      setNotice('无法更新画布中的文件引用');
    });
  }, [canvasFiles]);
  const linkIndex = useLinkIndex(kb.items, canvasFiles);
  const quickNotes = useMemo<QuickNoteCandidate[]>(() => queryFiles.flatMap(({ item, path }) => {
    if (item.isDeleted || item.filePath || !isWritingDocument(item) || isStructuredFile(path) || getFileTypeId(path) !== 'markdown') return [];
    return [{ id: item.id, path, aliases: linkIndex.aliasNamesOf(item.id), modifiedAt: item.updatedAt.getTime() }];
  }), [queryFiles, linkIndex]);
  const getBaseRows = useMemo(() => {
    let rows: BaseWorkspaceRow[] | undefined;
    return () => rows ??= baseWorkspaceRows(canvasFiles.byId.values(), kb.tags, linkIndex);
  }, [canvasFiles, kb.tags, linkIndex]);
  const relatedLinks = useRelatedLinks(kb.items);

  // 知识库侧边栏选中的范围（智能文件夹或用户文件夹）与选中的条目
  const [selectedFolderId, setSelectedFolderId] = useState<string>('all');
  const [selectedKnowledgeItemId, setSelectedKnowledgeItemId] = useState<string | undefined>();
  // 知识库条目流筛选：工具栏与侧栏标签云共同修改
  const [knowledgeFilters, setKnowledgeFilters] = useState<ItemFilters>(EMPTY_FILTERS);

  // 阅读模式选中的条目
  const [readingItemId, setReadingItemId] = useState<string | undefined>();
  // 侧栏「章节」「书签」面板的挂载点：阅读视图把导航渲染到这里
  const [readingNavTarget, setReadingNavTarget] = useState<HTMLDivElement | null>(null);

  // 写作模式的反向链接面板
  const [showBacklinks, setShowBacklinks] = useState(true);

  // 页面设置（纸张背景、页宽、正文排版）：写作与专注模式共用
  const pageSettings = usePageSettings();
  const [pageSettingsOpen, setPageSettingsOpen] = useState(false);
  const pageContentWidth = PAGE_CONTENT_WIDTH_VALUES[pageSettings.settings.contentWidth];

  // 轻提示（快速收集结果等）
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 4000);
    return () => clearTimeout(timer);
  }, [notice]);

  // 文档保存后：同步 [[链接]] 到 links 表、文档属性（YAML 头部）的 tags 到条目标签，并刷新知识库中的该条目（反向链接随之更新）。
  // 按保存的文档执行：分栏时保存的不一定是当前文档；最新的索引通过 ref 读取
  const linkSyncRef = useRef({ linkIndex, refresh: kb.refreshItem });
  linkSyncRef.current = { linkIndex, refresh: kb.refreshItem };
  const syncDocumentLinks = useCallback((document: { id: string; title: string; content: string }) => {
    const { linkIndex: index, refresh } = linkSyncRef.current;
    const targetIds = new Set<string>();
    for (const link of extractDocumentLinks(document.content, document.title, document.id)) {
      const target = index.resolveReference(link, document.id);
      if (target && target.id !== document.id) targetIds.add(target.id);
    }
    Promise.all([
      linkRepository.syncReferences(document.id, [...targetIds]),
      isStructuredFile(document.title) ? undefined : syncTagsFromFrontMatter(document.id, document.content),
    ])
      .then(() => refresh(document.id))
      .catch((error) => console.error('同步双向链接与文档属性失败:', error));
  }, []);
  const documentsConfig = useMemo(() => ({
    onDocumentSaved: syncDocumentLinks,
    onConflictCopySaved: (title: string) => {
      setNotice(`${FILE_CONFLICT_COPY_SAVED}「${title}」`);
      notifyKnowledgeChanged();
    },
  }), [syncDocumentLinks]);

  // AI 自动打的标签写回笔记的 YAML（写了 tags 键的笔记），再刷新该条目
  useEffect(() => writeBackAgentTags((itemId) => void linkSyncRef.current.refresh(itemId)), []);

  // Writing mode state - using useDocuments hook for document management
  // Auto-save is now handled internally by the hook via AutoSaveManager
  const {
    // List state
    documents: documentList,
    listLoading: documentsLoading,

    // Editor state
    currentDocument,
    selectedId: selectedDocId,
    isDirty: editorDirty,

    // Auto-save state
    isSaving,
    lastSavedAt,

    // Global state
    isInitialized: documentsInitialized,

    // Computed values
    wordCount: docWordCount,
    charCount: docCharCount,

    // Actions
    initialize: initializeDocuments,
    selectDocument: selectSessionDocument,
    reloadDocument,
    createDocument,
    updateLocal,
    saveDocument: saveCurrentDocument,
    deleteDocument,
    refreshList,
    saveExecutor,
  } = useDocuments(documentsConfig);

  // 标签页与分栏：聚焦窗格的活动标签决定编辑会话的文档
  const editorTabs = useEditorTabs({
    documents: documentList,
    isInitialized: documentsInitialized,
    sessionDocId: selectedDocId,
    sessionDocument: currentDocument,
    isDirty: editorDirty,
    selectSessionDocument,
    saveSessionDocument: saveCurrentDocument,
    refreshList,
    shortcutsEnabled: appState.mode === 'writing' && appState.writingFeature !== 'focus' && !layoutDialogOpen && !quickSwitcherOpen && !dailySettingsOpen,
    onError: setNotice,
  });
  // 所有“打开文档”入口（侧边栏、搜索、跨模式跳转等）都在聚焦窗格中打开标签
  const selectDocument = editorTabs.openDocument;
  // 视图模式按栏独立；底栏按钮、⌘/ 与专注模式作用于聚焦的一栏
  const writingView: PaneView = editorTabs.panes[editorTabs.focusedPane]?.view ?? 'edit';
  const { focusedPane, setPaneView } = editorTabs;
  const setWritingView = useCallback((view: PaneView) => setPaneView(focusedPane, view), [focusedPane, setPaneView]);
  const activeQuickNote = appState.mode === 'writing' ? editorTabs.activeDocId : appState.mode === 'reading' ? readingItemId : undefined;
  const recentQuickNotes = useRecentQuickNotes(layoutScope, activeQuickNote && quickNotes.some(({ id }) => id === activeQuickNote) ? activeQuickNote : undefined);
  const quickSwitcherAvailable = !!layoutScope && !kb.loading && !layoutDialogOpen && !browserClipperOpen && !dailySettingsOpen &&
    !appState.settingsOpen && !appState.quickInputOpen;
  const openQuickSwitcher = useCallback(() => {
    if (!layoutScope || !quickSwitcherAvailable || document.querySelector('dialog[open]')) return;
    const activeNote = activeQuickNote ? linkIndex.itemById(activeQuickNote) : undefined;
    const folder = appState.mode === 'knowledge' ? selectedFolderId : activeNote?.folderId;
    const folderId = kb.folders.find(({ id }) => id === folder)?.id;
    dispatch({ type: 'TOGGLE_SEARCH', payload: false });
    setQuickSwitcher({ scope: layoutScope, folderId });
  }, [layoutScope, quickSwitcherAvailable, activeQuickNote, linkIndex, appState.mode, selectedFolderId, kb.folders]);
  useAppCommand('app.quickSwitcher', '快速切换笔记', openQuickSwitcher, quickSwitcherAvailable && !quickSwitcherOpen);

  // 处理文档移动（移动后刷新列表）
  const handleMoveDocument = useCallback(async () => {
    await Promise.all([refreshList(), kb.reload()]);
  }, [refreshList, kb.reload]);

  // 批量导入等整体变化后写作文档列表同样重新加载（知识库数据由 useKnowledgeBase 自行订阅）
  useEffect(() => onKnowledgeChanged(() => void refreshList()), [refreshList]);

  // 多设备同步写入了远端修改：刷新列表与正在编辑的文档
  useEffect(() => window.electron.sync?.onApplied((itemIds) => void refreshAfterSync(itemIds)), []);
  useEffect(() => window.electron.workspace?.onFilesChanged((itemIds) => {
    void syncFolderNoteProperties(itemIds).catch((error) => {
      console.error('[Workspace] 更新文件夹文档属性失败:', error);
    }).then(() => refreshAfterSync(itemIds, async (id) => {
      const editor = getEditorManager().get(id);
      if (editor) await flushAll();
      if (!editor?.model.hasUnsavedChanges()) return;
      const result = await editor.saveEngine.saveNow();
      if (!result.success && !result.error?.includes(FILE_CONFLICT_COPY_SAVED)) {
        throw new Error('源文件已移除。改稿仍在编辑区，请先复制内容。');
      }
    })).catch((error: unknown) => {
      console.error('[Workspace] 刷新文件夹失败:', error);
      if (error instanceof Error) setNotice(error.message);
    });
  }), []);

  // ================================
  // 重命名：自动改写其他笔记中指向原标题的 [[链接]]，并提示改写数量
  // ================================

  const renameStateRef = useRef({ items: kb.items, currentDocument });
  renameStateRef.current = { items: kb.items, currentDocument };
  /** 当前文档最近一次提交的标题（编辑器标题逐键保存，失焦时才视为一次重命名） */
  const committedTitleRef = useRef<{ id: string; title: string } | null>(null);
  useEffect(() => {
    const doc = renameStateRef.current.currentDocument;
    committedTitleRef.current = doc ? { id: doc.id, title: doc.title } : null;
  }, [currentDocument?.id]);

  const updateLinksAfterRename = useCallback(
    async (id: string, oldTitle: string, newTitle: string) => {
      try {
        // 先保存编辑中的文档，改写基于最新内容
        await saveCurrentDocument();
        const { items, currentDocument: current } = renameStateRef.current;
        const sources = items
          .filter((item) => item.type === 'note' && !isStructuredFile(item.title))
          .map((item) => ({
            id: item.id,
            content: item.id === current?.id ? current.content : (item.content ?? ''),
          }));
        if (!isLinkableTitle(newTitle)) {
          setNotice('新标题含有 # | [ ] 等字符，无法用作链接目标');
          return;
        }
        const renamed = items.find((item) => item.id === id);
        let plan;
        if (renamed?.relativeFilePath) {
          const latest = await knowledgeRepository.getById(id);
          if (!latest?.relativeFilePath || latest.title === oldTitle) return;
          const parent = renamed.relativeFilePath.slice(0, renamed.relativeFilePath.lastIndexOf('/') + 1);
          const before = new LinkIndex();
          before.update(items.map((item) => item.id === id ? { ...item, title: oldTitle, relativeFilePath: parent + oldTitle } : item));
          plan = planFileLinkRename(sources, before, id, oldTitle, latest.relativeFilePath);
        } else {
          plan = planLinkRename(sources, oldTitle, newTitle);
        }
        if (plan.count === 0) return;
        const originals = new Map(sources.map((source) => [source.id, source.content]));
        await Promise.all(
          plan.changes.map((change) => knowledgeRepository.update(change.id, { content: change.content }, originals.get(change.id)))
        );
        if (current && plan.changes.some((change) => change.id === current.id)) await reloadDocument();
        await kb.reload();
        setNotice(`已更新 ${plan.changes.length} 篇笔记中的 ${plan.count} 处链接`);
      } catch (error) {
        console.error('更新链接失败:', error);
        setNotice(`更新链接失败：${error instanceof Error ? error.message : String(error)}`);
      }
    },
    [saveCurrentDocument, reloadDocument, kb.reload]
  );

  /** 替换条目 metadata（录音列表回填旧录音的时长） */
  const handleUpdateItemMetadata = useCallback(
    (id: string, metadata: Record<string, unknown>) => kb.updateItem(id, { metadata }),
    [kb.updateItem]
  );

  /** 重命名条目（写作侧边栏与知识库详情面板） */
  const handleRenameItem = useCallback(
    async (id: string, newTitle: string) => {
      const { items, currentDocument: current } = renameStateRef.current;
      const isCurrent = id === current?.id;
      const oldTitle = isCurrent
        ? (committedTitleRef.current?.title ?? current.title)
        : items.find((item) => item.id === id)?.title;
      const title = oldTitle ? keepStructuredFileType(oldTitle, newTitle) : newTitle;
      if (isCurrent) {
        // 打开中的文档经编辑会话修改，避免之后的自动保存写回旧标题
        updateLocal({ title });
        committedTitleRef.current = { id, title };
      }
      await kb.updateItem(id, { title });
      await refreshList();
      if (oldTitle && normalizeLinkTarget(oldTitle) !== normalizeLinkTarget(title)) {
        await updateLinksAfterRename(id, oldTitle, title);
      }
    },
    [updateLocal, kb.updateItem, refreshList, updateLinksAfterRename]
  );

  /** 编辑器标题失焦：标题有变化时更新指向原标题的链接 */
  const handleTitleCommit = useCallback(() => {
    const committed = committedTitleRef.current;
    const current = renameStateRef.current.currentDocument;
    if (!committed || !current || committed.id !== current.id || committed.title === current.title) return;
    committedTitleRef.current = { id: current.id, title: current.title };
    void updateLinksAfterRename(current.id, committed.title, current.title);
  }, [updateLinksAfterRename]);

  const [writingSidebarCollapsed, setWritingSidebarCollapsed] = useState(false);

  // “从这里开始”卡片：第一次启动时显示一次；使用指南：Ribbon、F1、菜单栏 帮助
  const [showWelcomeGuide, setShowWelcomeGuide] = useState(() => !wasWelcomeGuideDismissed());
  const [showUserGuide, setShowUserGuide] = useState(false);

  // Version history panel state
  const [showVersionHistory, setShowVersionHistory] = useState(false);

  // Get current mode configuration
  const modeConfig = APP_MODE_CONFIGS[appState.mode];

  // Check if in focus mode (writing mode with focus feature)
  const isInFocusMode = appState.mode === 'writing' && appState.writingFeature === 'focus';

  // Initialize AI config service
  useEffect(() => {
    aiConfigService.initialize().catch(console.error);
  }, []);

  // Initialize documents when entering writing mode
  useEffect(() => {
    if (appState.mode === 'writing' && !documentsInitialized) {
      initializeDocuments();
    }
  }, [appState.mode, documentsInitialized, initializeDocuments]);

  const handleOpenWelcomeGuide = useCallback(() => setShowWelcomeGuide(true), []);
  const handleCloseWelcomeGuide = useCallback(() => setShowWelcomeGuide(false), []);
  const handleOpenUserGuide = useCallback(() => setShowUserGuide(true), []);
  const handleCloseUserGuide = useCallback(() => setShowUserGuide(false), []);

  // 菜单栏 帮助 → 使用指南 / 从这里开始
  useEffect(() => {
    const { help } = window.electron;
    const unsubscribers = [help.onOpenGuide(handleOpenUserGuide), help.onOpenStart(handleOpenWelcomeGuide)];
    return () => unsubscribers.forEach((unsubscribe) => unsubscribe());
  }, [handleOpenUserGuide, handleOpenWelcomeGuide]);

  // Create a new document - wrapper around hook's createDocument
  // Uses the folderId parameter if provided
  // 支持文件类型选项（Markdown、LaTeX、纯文本）
  const createNewDocument = useCallback(
    async (folderId?: string | null, options?: CreateDocumentOptions) => {
      // 根据文件类型获取正确的扩展名
      const fileType = options?.fileType ?? 'markdown';
      const typeConfig = fileTypeRegistry.get(fileType as DocumentTypeId);
      const extension = typeConfig?.defaultExtension ?? '.md';

      // 如果提供了 title 则使用，否则使用默认标题
      // 确保文件名有正确的扩展名
      let documentTitle = options?.title;
      if (!documentTitle) {
        documentTitle = `无标题${extension}`;
      } else if (!documentTitle.endsWith(extension)) {
        // 如果提供的标题没有扩展名，自动添加
        const hasExtension = /\.[a-zA-Z0-9]+$/.test(documentTitle);
        if (!hasExtension) {
          documentTitle = `${documentTitle}${extension}`;
        }
      }

      await createDocument({
        title: documentTitle,
        content: options?.template ?? '',
        folderId: folderId ?? undefined,
      });
    },
    [createDocument]
  );

  // 专注模式标题栏编辑当前文档标题：保持原有文件扩展名，避免意外更改文件类型
  const handleTitleChange = useCallback(
    (newTitle: string) => {
      updateLocal({ title: keepFileExtension(currentDocument?.title ?? '', newTitle) });
    },
    [updateLocal, currentDocument?.title]
  );

  // 全局快捷键监听
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // 编辑器已处理的按键（如 ⌘B 加粗、⌘I 斜体）不再触发全局快捷键
      if (shouldIgnoreShortcut(e) || browserClipperOpen || layoutDialogOpen || quickSwitcherOpen || dailySettingsOpen) return;

      const target = e.target;
      const isInputActive = target instanceof HTMLElement &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable);
      const has = (id: Parameters<typeof shortcutSettings.matches>[0]) => shortcutSettings.matches(id, e);

      // F1 打开使用指南（编辑器内也生效）
      if (e.key === 'F1') {
        e.preventDefault();
        setShowUserGuide(true);
        return;
      }

      if (has('quickNote')) {
        e.preventDefault();
        dispatch({ type: 'OPEN_QUICK_INPUT', payload: 'text' });
        return;
      }

      if (has('quickRecording')) {
        e.preventDefault();
        dispatch({ type: 'OPEN_QUICK_INPUT', payload: 'voice' });
        return;
      }

      if (has('search')) {
        e.preventDefault();
        dispatch({ type: 'TOGGLE_SEARCH', payload: true });
        return;
      }

      if (has('quickSwitcher')) {
        e.preventDefault();
        openQuickSwitcher();
        return;
      }

      if (has('settings')) {
        e.preventDefault();
        dispatch({ type: 'TOGGLE_SETTINGS', payload: true });
        return;
      }

      if (has('sidebar')) {
        e.preventDefault();
        dispatch({ type: 'TOGGLE_SIDEBAR' });
        return;
      }

      if (has('save') && appState.mode === 'writing' && editorDirty) {
        e.preventDefault();
        saveCurrentDocument();
        return;
      }

      // Escape 退出专注模式或关闭当前面板。
      if (e.key === 'Escape') {
        if (appState.quickInputOpen) {
          dispatch({ type: 'TOGGLE_QUICK_INPUT', payload: false });
        } else if (appState.searchOpen) {
          dispatch({ type: 'TOGGLE_SEARCH', payload: false });
        } else if (appState.settingsOpen) {
          dispatch({ type: 'TOGGLE_SETTINGS', payload: false });
        } else if (pageSettingsOpen) {
          setPageSettingsOpen(false);
        } else if (isInFocusMode) {
          dispatch({ type: 'EXIT_FOCUS_MODE' });
        }
        return;
      }

      const split = has('splitPreview');
      if (appState.mode === 'writing' && (split || has('preview'))) {
        e.preventDefault();
        setWritingView(
          split ? (writingView === 'split' ? 'edit' : 'split') : writingView === 'preview' ? 'edit' : 'preview'
        );
        return;
      }

      // 在输入中保留当前工作模式。
      if (isInputActive) return;
      const mode = (['knowledge', 'writing', 'reading'] as const).find(has);
      if (mode) {
        e.preventDefault();
        dispatch({ type: 'SET_MODE', payload: mode });
        return;
      }
      if (has('focus')) {
        e.preventDefault();
        dispatch({ type: 'ENTER_FOCUS_MODE' });
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [
    appState.mode,
    appState.writingFeature,
    appState.quickInputOpen,
    appState.searchOpen,
    appState.settingsOpen,
    browserClipperOpen,
    layoutDialogOpen,
    dailySettingsOpen,
    quickSwitcherOpen,
    openQuickSwitcher,
    pageSettingsOpen,
    editorDirty,
    isInFocusMode,
    writingView,
    setWritingView,
  ]);

  // 托盘菜单动作：与对应的全局快捷键行为一致
  useEffect(() => {
    const { tray } = window.electron;
    const unsubscribers = [
      tray.onQuickNote(() => dispatch({ type: 'OPEN_QUICK_INPUT', payload: 'text' })),
      tray.onOpenSearch(() => dispatch({ type: 'TOGGLE_SEARCH', payload: true })),
      tray.onSwitchMode((mode) => dispatch({ type: 'SET_MODE', payload: mode })),
      tray.onOpenSettings(() => dispatch({ type: 'TOGGLE_SETTINGS', payload: true })),
    ];
    return () => unsubscribers.forEach((unsubscribe) => unsubscribe());
  }, []);

  // 处理快速输入提交：写入知识库并提交 Agent 处理
  const handleQuickInputSubmit = useCallback(
    async (data: QuickInputData): Promise<QuickInputRetry | undefined> => {
      if (captureRunning.current) throw new Error('已有一批文件正在导入，请等待完成。');
      const folderId = data.folderId ?? (appState.mode === 'knowledge'
        ? kb.folders.find(folder => folder.id === selectedFolderId)?.id
        : undefined);
      captureRunning.current = true;
      setImportIssue(undefined);
      try {
        const { saved, failures, primarySaved } = await captureQuickInputBatch({ ...data, folderId }, (done, total) => {
          if (total > 1 || data.type === 'file') setImportProgress({ done, total });
        });
        const first = saved[0];
        if (first) {
          await kb.reload();
          const { item } = first;
          setSelectedKnowledgeItemId(item.id);
          if (appState.mode === 'knowledge' && (item.type === 'image' || (item.type === 'note' && data.attachments?.some(isImageFile)))) {
            setKnowledgeDetailsRequest({ id: item.id, content: true });
          }
        }
        if (failures.length) {
          const files = failures.flatMap(failure => failure.files);
          const message = [
            `已保存 ${saved.length} 条，${failures.length} 项未保存。`,
            ...failures.map(failure => `${failure.label}：${failure.error}`),
          ].join('\n');
          if (!files.length) throw new Error(failures[0].error);
          return { files, message, keepDraft: !primarySaved };
        }
        const warnings = saved.filter(result => result.warning).length;
        if (saved.length > 1) setNotice(`已导入 ${saved.length} 个文件${warnings ? `，${warnings} 个文件的正文提取或整理有提示` : ''}`);
        else if (first?.warning) setNotice(first.warning);
        else if (first?.processing === 'no-provider') setNotice('已保存。尚未配置 AI 服务商，摘要与标签不会自动生成（设置 → AI 服务）');
        else if (first?.processing === 'submitted') setNotice('已保存，AI 正在后台整理…');
        else setNotice('已保存');
        return undefined;
      } finally {
        captureRunning.current = false;
        setImportProgress(undefined);
      }
    },
    [appState.mode, kb.folders, kb.reload, selectedFolderId]
  );

  const importDroppedFiles = useCallback((files: File[], folderId?: string) => {
    if (folderId) setSelectedFolderId(folderId);
    void handleQuickInputSubmit({ type: 'file', content: '', attachments: files, folderId }).then(result => {
      if (result) setImportIssue(result.message);
    }).catch(error => setImportIssue(ipcErrorMessage(error)));
  }, [handleQuickInputSubmit]);

  const imageImports = useRef(Promise.resolve());
  const openImageCapture = useCallback((images: File[], targetId?: string) => {
    const target = targetId && kb.items.find(item => item.id === targetId);
    if (layoutScope && target && isWritingDocument(target) && !target.filePath && getFileTypeId(target.title) === 'markdown') {
      setNotice('正在添加图片…');
      imageImports.current = imageImports.current.then(async () => {
        const paths = await importNoteImages(images, layoutScope);
        await flushAll({ strict: true, documentId: target.id });
        const item = await knowledgeRepository.getById(target.id);
        if (!item || !isWritingDocument(item) || item.filePath || getFileTypeId(item.title) !== 'markdown') {
          throw new Error('这篇 Markdown 笔记已移动或删除。');
        }
        const content = item.content ?? '';
        await knowledgeRepository.update(item.id, { content: appendImageEmbeds(content, paths) }, content,
          { expectedWorkspaceId: layoutScope, expectedNoteTitle: item.title });
        await refreshAfterSync([item.id]);
        setKnowledgeDetailsRequest({ id: item.id, content: true });
        setNotice(`已添加 ${paths.length} 张图片`);
      }).catch(error => setNotice(`图片未添加：${ipcErrorMessage(error)}`));
      return;
    }
    setQuickImages(images);
    dispatch({ type: 'OPEN_QUICK_INPUT', payload: 'text' });
  }, [kb.items, layoutScope]);
  useEffect(() => {
    if (!appState.quickInputOpen) setQuickImages(undefined);
  }, [appState.quickInputOpen]);

  // Mode switch handler
  const handleModeChange = useCallback((mode: AppMode) => {
    dispatch({ type: 'SET_MODE', payload: mode });
  }, []);

  // 侧边栏文件夹：用户文件夹树 + 每个文件夹直接包含的条目数（与选中文件夹时列出的条目一致）
  const virtualFolders = useMemo<VirtualFolder[]>(() => {
    const counts = new Map<string, number>();
    for (const item of kb.items) {
      if (item.folderId) counts.set(item.folderId, (counts.get(item.folderId) ?? 0) + 1);
    }
    const toVirtualFolder = (node: FolderTreeNode): VirtualFolder => ({
      id: node.id,
      name: node.name,
      type: 'manual',
      itemCount: node.documentCount,
      children: node.children.map(toVirtualFolder),
    });
    return buildFolderTree(kb.folders, counts).map(toVirtualFolder);
  }, [kb.items, kb.folders]);

  // 知识库工作区的范围
  const knowledgeScope = useMemo(() => {
    const preset = SMART_FOLDER_PRESETS.find((p) => p.id === selectedFolderId);
    if (preset) return { label: preset.name, rules: preset.rules };
    const folder = kb.folders.find((f) => f.id === selectedFolderId);
    return folder ? { label: folder.name, folderId: folder.id } : { label: '全部', rules: [] };
  }, [selectedFolderId, kb.folders]);

  const handleFolderSelect = useCallback((folderId: string) => {
    setSelectedFolderId(folderId);
  }, []);

  // 知识库文件夹的重命名 / 删除确认对话框
  const [folderDialog, setFolderDialog] = useState<{
    action: 'rename' | 'delete';
    folder: VirtualFolder;
  } | null>(null);
  const closeFolderDialog = useCallback(() => setFolderDialog(null), []);

  /** 执行文件夹 / 条目归档操作，结果以轻提示反馈 */
  const runFolderAction = useCallback(
    async (action: () => Promise<void>, success: string, failure: string) => {
      try {
        await action();
        setNotice(success);
      } catch (error) {
        console.error(`${failure}:`, error);
        setNotice(`${failure}：${error instanceof Error ? error.message : String(error)}`);
      }
    },
    []
  );

  /** 在顶层（parentId 为 null）或某个文件夹下新建文件夹，名称在同级中不重复 */
  const handleCreateFolder = useCallback(
    (parentId: string | null) => {
      const siblingNames = new Set(
        kb.folders.filter((folder) => folder.parentId === parentId).map((folder) => folder.name)
      );
      let index = siblingNames.size + 1;
      while (siblingNames.has(`新建文件夹 ${index}`)) index++;
      const name = `新建文件夹 ${index}`;
      void runFolderAction(() => kb.createFolder(name, parentId), `已新建「${name}」`, '新建文件夹失败');
    },
    [kb.createFolder, kb.folders, runFolderAction]
  );

  const handleEditFolder = useCallback((folder: VirtualFolder) => {
    setFolderDialog({ action: 'rename', folder });
  }, []);

  const handleDeleteFolder = useCallback((folder: VirtualFolder) => {
    setFolderDialog({ action: 'delete', folder });
  }, []);

  const confirmRenameFolder = useCallback(
    (name: string) => {
      if (!folderDialog) return;
      const { id } = folderDialog.folder;
      setFolderDialog(null);
      void runFolderAction(() => kb.renameFolder(id, name), `已重命名为「${name}」`, '重命名失败');
    },
    [folderDialog, kb.renameFolder, runFolderAction]
  );

  // 文件夹内的条目不删除，变为未归档；删除的是当前选中文件夹时回到「全部」
  const confirmDeleteFolder = useCallback(() => {
    if (!folderDialog) return;
    const { id, name } = folderDialog.folder;
    setFolderDialog(null);
    void runFolderAction(
      async () => {
        await kb.deleteFolder(id);
        setSelectedFolderId((current) => (current === id ? 'all' : current));
      },
      `已删除文件夹「${name}」`,
      '删除文件夹失败'
    );
  }, [folderDialog, kb.deleteFolder, runFolderAction]);

  /** 条目拖到侧边栏文件夹上：移动到该文件夹 */
  const handleDropItemOnFolder = useCallback(
    (folderId: string, itemId: string) => {
      const folder = kb.folders.find((f) => f.id === folderId);
      if (!folder) return;
      void runFolderAction(
        () => kb.updateItem(itemId, { folderId }),
        `已移动到「${folder.name}」`,
        '移动失败'
      );
    },
    [kb.folders, kb.updateItem, runFolderAction]
  );

  /** 文件夹拖到另一个文件夹上时是否可以放下：父级未变化或会形成环时不接收 */
  const canMoveFolder = useCallback(
    (folderId: string, parentId: string | null) => {
      const folder = kb.folders.find((f) => f.id === folderId);
      return (
        folder !== undefined &&
        folder.parentId !== parentId &&
        !wouldCreateCycle(kb.folders, folderId, parentId)
      );
    },
    [kb.folders]
  );

  /** 文件夹拖到另一个文件夹（或「我的文件夹」根节点）上：改变层级 */
  const handleMoveFolder = useCallback(
    (folderId: string, parentId: string | null) => {
      const folder = kb.folders.find((f) => f.id === folderId);
      if (!folder) return;
      const target = parentId ? kb.folders.find((f) => f.id === parentId)?.name : undefined;
      void runFolderAction(
        () => kb.moveFolder(folderId, parentId),
        target ? `已将「${folder.name}」移到「${target}」` : `已将「${folder.name}」移到顶层`,
        '移动文件夹失败'
      );
    },
    [kb.folders, kb.moveFolder, runFolderAction]
  );

  // ================================
  // 跨模式导航：知识库 ⇄ 写作 ⇄ 阅读
  // ================================

  /** 在写作模式中打开笔记 */
  const openInWriting = useCallback(
    (itemId: string) => {
      dispatch({ type: 'SET_MODE', payload: 'writing' });
      void selectDocument(itemId);
    },
    [selectDocument]
  );

  async function saveBrowserClip(clip: BrowserClipReceipt, target: BrowserClipImportOptions) {
    const current = await window.electron.browserClipper.read(clip.id);
    if (!current || current.receipt !== clip.receipt) throw new Error('剪藏已在其他窗口处理，请刷新收件箱后重试');
    if (target.destination) await flushAll({ strict: true });
    const result = await importBrowserCapture(current, { ...target,
      ...(target.destination?.kind === 'daily' && layoutScope === target.workspaceId ? { dailySettings } : {}) });
    if (result.appended) {
      const latest = await knowledgeRepository.getById(result.documentId);
      const manager = getEditorManager();
      if (latest && (!manager.has(latest.id) || manager.reloadFromStorage(latest.id, latest.title, latest.content ?? '')) && selectedDocId === latest.id) {
        await reloadDocument();
      }
    }
    await window.electron.browserClipper.remove(clip.id, clip.receipt);
    await kb.refreshItem(result.documentId);
    if (target.destination?.kind === 'daily') notifyKnowledgeChanged();
    browserClips.refresh();
    setBrowserClipperOpen(false);
    openInWriting(result.documentId);
    if (result.processing === 'no-provider' || result.processing === 'ai-disabled') setNotice('已保存剪藏。启用 AI 并配置服务商后可继续整理。');
    if (result.processing === 'failed') setNotice('已保存剪藏，AI 任务提交失败。');
  }

  /** 在知识库中打开条目 */
  const openInKnowledge = useCallback((itemId: string) => {
    dispatch({ type: 'SET_MODE', payload: 'knowledge' });
    setSelectedKnowledgeItemId(itemId);
  }, []);

  /** 切换到知识库并打开「待审阅归类」面板 */
  const reviewCategorization = useCallback(() => {
    dispatch({ type: 'SET_MODE', payload: 'knowledge' });
    categorizationReview.open();
  }, []);

  /** 在阅读模式中打开条目（PDF / EPUB / 网页剪藏等） */
  const openInReading = useCallback((itemId: string) => {
    dispatch({ type: 'SET_MODE', payload: 'reading' });
    setReadingItemId(itemId);
  }, []);

  // 托盘“最近打开”：写作文档按更新时间排序，列表内容变化时才推送给主进程
  const sentRecentDocumentsRef = useRef('');
  useEffect(() => {
    const recent = pickRecentDocuments(kb.items);
    const key = JSON.stringify(recent);
    if (key === sentRecentDocumentsRef.current) return;
    sentRecentDocumentsRef.current = key;
    window.electron.tray.setRecentDocuments(recent);
  }, [kb.items]);

  useEffect(() => window.electron.tray.onOpenDocument(openInWriting), [openInWriting]);

  /** 打开条目：写作文档进入写作，文档附件（PDF / EPUB 等）进入阅读，其他类型在知识库中查看 */
  const openItem = useCallback(
    (itemId: string) => {
      const item = kb.items.find((i) => i.id === itemId);
      const target = item ? itemOpenTarget(item) : 'knowledge';
      if (target === 'writing') openInWriting(itemId);
      else if (target === 'reading') openInReading(itemId);
      else openInKnowledge(itemId);
    },
    [kb.items, openInWriting, openInReading, openInKnowledge]
  );

  /** 由 [[双向链接]] 创建尚不存在的笔记 */
  const createNoteFromLink = useCallback(
    async (title: string) => {
      dispatch({ type: 'SET_MODE', payload: 'writing' });
      const document = await createDocument({
        title: ensureExtension(title.trim(), 'markdown'),
        content: `# ${title.trim()}\n`,
      });
      if (document) await kb.refreshItem(document.id);
    },
    [createDocument, kb.refreshItem]
  );

  /**
   * 通过 [[文档#标题]] / [[文档#^块]]、大纲或全局精确查找打开文档后要定位的标题、块或源码行（见 RevealRequest）
   * view 为负责定位的视图：写作编辑器或阅读视图
   */
  const [headingRequest, setHeadingRequest] = useState<
    (RevealRequest & { view: 'writing' | 'reading'; docId: string }) | null
  >(null);

  const navigateWritingAnchor = useCallback((docId: string, heading: string) => {
    setHeadingRequest({ view: 'writing', docId, heading });
  }, []);
  const navigateReadingAnchor = useCallback((docId: string, heading: string) => {
    setHeadingRequest({ view: 'reading', docId, heading });
  }, []);

  const navigationDestination = useMemo<NavigationDestination>(() => {
    const mode = appState.mode;
    const id = mode === 'writing' ? editorTabs.activeDocId : mode === 'reading' ? readingItemId : selectedKnowledgeItemId;
    const reveal = headingRequest && headingRequest.view === mode && headingRequest.docId === id ? headingRequest : undefined;
    return {
      mode, id: id ?? null, reveal,
      folder: mode === 'knowledge' ? selectedFolderId : undefined,
      pane: mode === 'writing' ? editorTabs.focusedPane : undefined,
      paneView: mode === 'writing' ? writingView : undefined,
      focus: mode === 'writing' && isInFocusMode,
    };
  }, [appState.mode, editorTabs.activeDocId, editorTabs.focusedPane, headingRequest, readingItemId,
    selectedKnowledgeItemId, selectedFolderId, writingView, isInFocusMode]);

  const navigation = useNavigationHistory({
    scope: layoutScope, ready: !kb.loading, destination: navigationDestination,
    canVisit(entry) {
      if (!entry.id) return entry.mode !== 'writing';
      const item = linkIndex.itemById(entry.id);
      return !!item && !item.isDeleted && (entry.mode !== 'writing' || isWritingDocument(item));
    },
    title(entry) {
      const item = entry.id ? linkIndex.itemById(entry.id) : undefined;
      return item ? displayTitle(item.title) : APP_MODE_CONFIGS[entry.mode].nameCN;
    },
    flush: () => flushAll({ strict: true }),
    restore(entry) {
      if (appState.mode !== entry.mode) dispatch({ type: 'SET_MODE', payload: entry.mode });
      if (entry.mode === 'knowledge') {
        const folder = entry.folder ?? 'all';
        setSelectedFolderId(kb.folders.some(({ id }) => id === folder) || SMART_FOLDER_PRESETS.some(({ id }) => id === folder) ? folder : 'all');
        setSelectedKnowledgeItemId(entry.id ?? undefined);
        if (appState.mode !== 'knowledge') setKnowledgeViewRequest({ view: 'items' });
      } else if (entry.mode === 'reading') {
        setReadingItemId(entry.id ?? undefined);
      } else if (entry.id) {
        const pane = entry.pane !== undefined && editorTabs.panes[entry.pane] ? entry.pane : editorTabs.focusedPane;
        editorTabs.focusPane(pane);
        if (entry.paneView) editorTabs.setPaneView(pane, entry.paneView);
        if (isInFocusMode !== Boolean(entry.focus)) {
          dispatch({ type: entry.focus ? 'ENTER_FOCUS_MODE' : 'EXIT_FOCUS_MODE' });
        }
        void selectDocument(entry.id);
      }
      setHeadingRequest(entry.id && entry.mode !== 'knowledge' && (entry.reveal || entry.scroll)
        ? { heading: '', ...entry.reveal, view: entry.mode, docId: entry.id, navigationScroll: entry.scroll }
        : null);
    },
    error: setNotice,
  });
  const { go: navigateHistory } = navigation;
  const navigateBack = useCallback(() => navigateHistory(-1), [navigateHistory]);
  const navigateForward = useCallback(() => navigateHistory(1), [navigateHistory]);
  const historyEnabled = !layoutDialogOpen && !browserClipperOpen && !appState.settingsOpen && !appState.quickInputOpen;
  useAppCommand('app.navigationBack', '导航后退', navigateBack, historyEnabled && Boolean(navigation.back));
  useAppCommand('app.navigationForward', '导航前进', navigateForward, historyEnabled && Boolean(navigation.forward));

  const openLinkedItem = useCallback((item: KnowledgeItem, heading: string | null) => {
    const readInPlace = appState.mode === 'reading' && (isReadableItem(item) || resolveArticle(item) !== null);
    const target = readInPlace ? 'reading' : itemOpenTarget(item);
    if (readInPlace) openInReading(item.id);
    else openItem(item.id);
    if (heading && (target === 'reading' || target === 'writing')) {
      setHeadingRequest({ view: target, docId: item.id, heading });
    }
  }, [appState.mode, openInReading, openItem]);
  const baseLayouts = useBaseLayoutCatalog();
  const linkResolver = useMemo(() => createLinkResolver(linkIndex, getBaseRows, ({ item, heading }) => {
    openLinkedItem(item, heading);
  }, baseLayouts), [linkIndex, getBaseRows, openLinkedItem, baseLayouts]);

  /**
   * 点击 [[双向链接]]（目标#标题）：目标存在则打开并定位标题或块，否则创建
   * 阅读模式下目标可在阅读视图中呈现时留在阅读模式，由阅读视图定位
   */
  const openWikiTarget = useCallback(
    (ref: string, originId?: string) => {
      const parts = parseWikiLinkInner(ref);
      // [[#标题]] 由各视图在当前文档内处理
      if (!parts?.target) return;
      const sourceId = originId ?? (appState.mode === 'reading' ? readingItemId
        : appState.mode === 'writing' ? selectedDocId
        : selectedKnowledgeItemId);
      const item = linkIndex.resolve(parts.target, sourceId ?? undefined);
      if (!item) {
        if (sourceId && linkIndex.isFileNote(sourceId) && parts.target.includes('/')) {
          setNotice(`没有找到链接文件「${parts.target}」`);
          return;
        }
        void createNoteFromLink(parts.target);
        return;
      }
      openLinkedItem(item, parts.heading);
    },
    [linkIndex, appState.mode, readingItemId, selectedDocId, selectedKnowledgeItemId, openLinkedItem, createNoteFromLink]
  );
  const openCanvasFile: CanvasBindings['openFile'] = useCallback(({ item }, subpath) => {
    openItem(item.id);
    const heading = subpath?.slice(1);
    if (!heading) return;
    const mode = itemOpenTarget(item);
    if (mode === 'writing' || mode === 'reading') setHeadingRequest({ view: mode, docId: item.id, heading });
  }, [openItem]);
  const canvasBindings = useMemo<CanvasBindings>(() => ({
    files: canvasFiles, openFile: openCanvasFile, openWikiLink: openWikiTarget,
  }), [canvasFiles, openCanvasFile, openWikiTarget]);
  const openBaseFileSection = useCallback((id: string, subpath: string) => {
    const file = canvasFiles.byId.get(id);
    if (file) openCanvasFile(file, subpath);
  }, [canvasFiles, openCanvasFile]);
  const editBaseProperty: BaseBindings['editProperty'] = useCallback(async (edit) => {
    await applyBaseNoteEdit(edit);
    await kb.refreshItem(edit.itemId);
  }, [kb.refreshItem]);
  const moveBaseNote: NonNullable<BaseBindings['moveNote']> = useCallback(async (id, from, to) => {
    if (from === to) return;
    if (!layoutScope) throw new Error('请先选择知识库');
    const folderId = to ? clipFolders.find(({ relativePath }) => relativePath === to)?.id : null;
    if (to && !folderId) throw new Error('目标文件夹已移动或删除');
    await flushAll({ strict: true });
    if ((await window.electron.workspace.getCurrent()).id !== layoutScope) throw new Error('知识库已切换，请重试');
    const items = await knowledgeRepository.listAll();
    const item = items.find((candidate) => candidate.id === id);
    if (!item) throw new Error('未找到该文件');
    const attachment = item.type !== 'note' && Boolean(item.relativeFilePath && item.filePath);
    if (!attachment && (item.type !== 'note' || item.filePath || getFileTypeId(item.title) !== 'markdown')) {
      throw new Error('该文件无法移动');
    }
    const actualFrom = item.relativeFilePath
      ? item.relativeFilePath.slice(0, item.relativeFilePath.lastIndexOf('/') + 1).replace(/\/$/u, '')
      : item.folderId ? clipFolders.find(({ id: folder }) => folder === item.folderId)?.relativePath : '';
    if (actualFrom !== from) throw new Error('文件的位置已变化，请重新选择');

    const before = new LinkIndex();
    before.update(items);
    const notes = items.filter((entry) => entry.type === 'note' && !entry.filePath && getFileTypeId(entry.title) === 'markdown');
    const filename = item.relativeFilePath?.split('/').at(-1) ?? item.title;
    const destination = [to, filename].filter(Boolean).join('/');
    const plan = item.relativeFilePath ? planFileLinkMove(notes.map(({ id: noteId, content }) => ({ id: noteId, content: content ?? '' })),
      before, id, destination) : { changes: [] };
    const updates = new Map(plan.changes.map((entry) => [entry.id, entry.content]));
    const content = updates.get(id);
    await knowledgeRepository.update(id, { folderId: folderId ?? null, ...(content === undefined ? {} : { content }) },
      item.content ?? '', { expectedWorkspaceId: layoutScope, expectedNoteTitle: item.title,
        expectedFilePath: attachment ? item.filePath : undefined,
        fromFolderId: item.folderId ?? null, targetFolderId: folderId ?? undefined });
    if (content !== undefined) getEditorManager().reloadFromStorage(id, item.title, content);

    const refreshed = await Promise.allSettled(notes.filter((entry) => entry.id !== id && updates.has(entry.id)).map(async (entry) => {
      if (getEditorManager().get(entry.id)?.model.hasUnsavedChanges()) throw new Error('笔记存在待保存的编辑');
      const next = updates.get(entry.id)!;
      await knowledgeRepository.update(entry.id, { content: next }, entry.content ?? '',
        { expectedWorkspaceId: layoutScope, expectedNoteTitle: entry.title });
      getEditorManager().reloadFromStorage(entry.id, entry.title, next);
    }));
    const conflicts = refreshed.filter((entry) => entry.status === 'rejected').length;
    if (conflicts) setNotice(`已移动文件，有 ${conflicts} 篇笔记的链接仍需核对`);
    notifyKnowledgeChanged();
  }, [clipFolders, layoutScope]);
  const createBaseNote = useCallback(async (title: string, property: string, value: unknown) => {
    if (!title || title.startsWith('.') || /[\\/:*?"<>|\u0000-\u001f\u007f]/u.test(title)) {
      throw new Error('请输入有效的笔记文件名');
    }
    const laneFolder = property === 'file.folder' && typeof value === 'string' ? value : '';
    const folderId = laneFolder ? clipFolders.find(({ relativePath }) => relativePath === laneFolder)?.id : undefined;
    if (laneFolder && !folderId) throw new Error('此列对应的文件夹已移动或删除');
    const document = await createDocument({
      title: ensureExtension(title, 'markdown'),
      content: property === 'file.folder' || value === undefined ? '' : writeBaseProperty('', property, value),
      folderId,
    });
    if (!document) throw new Error('无法新建看板笔记');
    await kb.refreshItem(document.id);
    openInWriting(document.id);
  }, [clipFolders, createDocument, kb.refreshItem, openInWriting]);
  const baseBindings = useMemo<BaseBindings>(() => ({
    files: canvasFiles, getRows: getBaseRows, openItem, openFileSection: openBaseFileSection,
    editProperty: editBaseProperty, createNote: createBaseNote, moveNote: moveBaseNote,
  }), [canvasFiles, getBaseRows, openItem, openBaseFileSection, editBaseProperty, createBaseNote, moveBaseNote]);
  const revealHeading =
    headingRequest?.view === 'writing' && headingRequest.docId === editorTabs.activeDocId
      ? headingRequest
      : null;
  const revealReading =
    headingRequest?.view === 'reading' && headingRequest.docId === readingItemId ? headingRequest : null;

  /**
   * [[文档#^ 补全选中其他文档中没有 ID 的块：在目标文档源码中写入 ^id 并保存
   * （段落/标题末尾追加，表格/代码块之后插入独立一段）
   * 链接已先插入，写回失败时提示（链接将显示为“块不存在”）
   */
  const assignBlockId = useCallback(
    async (target: string, slot: BlockIdSlot, id: string) => {
      const item = linkIndex.resolve(target);
      const content = item?.type === 'note' ? addBlockIdToMarkdown(item.content ?? '', slot, id) : null;
      if (!item || content === null) {
        setNotice(`无法为「${target}」中的块写入 ID ^${id}`);
        return;
      }
      try {
        await kb.updateItem(item.id, { content });
      } catch (error) {
        console.error('写入块 ID 失败:', error);
        setNotice(`写入块 ID 失败：${error instanceof Error ? error.message : String(error)}`);
      }
    },
    [linkIndex, kb.updateItem]
  );

  /** 写作编辑器 [[ 补全的候选：文档标题与文档属性里的别名（同名文档只列一次）。
   *  按内容生成键：只有标题或别名变了才换新数组，保存后的索引刷新不会让编辑器重新渲染 */
  const linkTargetsKey = useMemo(() => {
    const byTitle = new Map<string, string[]>();
    for (const doc of documentList) {
      const title = displayTitle(doc.title);
      byTitle.set(title, [...new Set([...(byTitle.get(title) ?? []), ...linkIndex.aliasNamesOf(doc.id)])]);
    }
    return JSON.stringify([...byTitle]);
  }, [documentList, linkIndex]);
  const linkTargets = useMemo(
    () => (JSON.parse(linkTargetsKey) as [string, string[]][]).map(([title, aliases]) => ({ title, aliases })),
    [linkTargetsKey]
  );

  /** Agent 浮窗中的条目标题 */
  const itemTitles = useMemo(
    () => new Map(kb.items.map((item) => [item.id, displayTitle(item.title)])),
    [kb.items]
  );
  const resolveItemTitle = useCallback((id: string) => itemTitles.get(id), [itemTitles]);

  // 切换文档时确保知识库中有该条目（新建文档后反向链接面板可立即使用）
  useEffect(() => {
    if (selectedDocId && !kb.items.some((item) => item.id === selectedDocId)) {
      void kb.refreshItem(selectedDocId);
    }
  }, [selectedDocId, kb.items, kb.refreshItem]);

  // ================================
  // 阅读模式
  // ================================

  const shelfItems = useMemo(() => kb.items.filter(isOnShelf), [kb.items]);
  const readingItem = useMemo(
    () => kb.items.find((item) => item.id === readingItemId) ?? null,
    [kb.items, readingItemId]
  );

  /** 阅读摘录：创建笔记、打标签并提交 AI 整理 */
  const handleCreateExcerpt = useCallback(
    async (input: CreateExcerptInput): Promise<string> => {
      const item = await knowledgeRepository.create({
        title: input.title,
        type: 'note',
        content: input.content,
        metadata: { excerptOf: input.sourceItemId },
      });
      if (input.tags.length > 0) await knowledgeRepository.setItemTags(item.id, input.tags);
      await kb.refreshItem(item.id);
      void requestProcessing(item);
      setNotice('摘录已保存到知识库');
      return item.id;
    },
    [kb.refreshItem]
  );

  // 落盘（切换知识库、关闭窗口、退出前）：写回所有文档的待保存更改（包括已关闭、仍在缓存中的文档）；
  // 各栏编辑器微防抖中的内容由 PaneEditor 自行写入并落盘
  useEffect(() => registerFlush(() => getEditorManager().flushAll()), []);

  // ================================
  // 侧栏：Ribbon 导航按钮选择面板，每个模式各自记住活动面板
  // ================================

  const activeSidebarPanel = getActiveSidebarPanel(appState);

  const recentItems = useMemo(() => sortByRecentUpdate(kb.items), [kb.items]);
  const writingItems = useMemo(
    () => kb.items.filter((item) => isWritingDocument(item) && !item.isDeleted),
    [kb.items]
  );
  const recentWritingItems = useMemo(() => sortByRecentUpdate(writingItems), [writingItems]);
  const recentlyReadItems = useMemo(() => pickRecentlyRead(kb.items), [kb.items]);
  const shelfIds = useMemo(() => new Set(shelfItems.map((item) => item.id)), [shelfItems]);
  const isShelfHit = useCallback((hit: { id: string }) => shelfIds.has(hit.id), [shelfIds]);

  /** 标签云：切换某个标签是否参与知识库条目流筛选 */
  const toggleKnowledgeTag = useCallback((tagId: string) => {
    setKnowledgeFilters((prev) => ({
      ...prev,
      tagIds: prev.tagIds.includes(tagId)
        ? prev.tagIds.filter((id) => id !== tagId)
        : [...prev.tagIds, tagId],
    }));
  }, []);
  const clearKnowledgeTags = useCallback(
    () => setKnowledgeFilters((prev) => ({ ...prev, tagIds: [] })),
    []
  );

  const openDiary = useCallback(
    async (day: string) => {
      if (!layoutScope || !dailyEnabled) return;
      try {
        await flushAll({ strict: true });
        if (layoutSource.current.scope !== layoutScope) return;
        const note = await getOrCreateDailyNote(layoutScope, day, readDailyNoteSettings(layoutScope));
        if (layoutSource.current.scope !== layoutScope) return;
        if (note.created) {
          await kb.refreshItem(note.id);
          notifyKnowledgeChanged();
        }
        if (layoutSource.current.scope === layoutScope) openInWriting(note.id);
      } catch (error) { setNotice(ipcErrorMessage(error)); }
    },
    [dailyEnabled, layoutScope, kb.refreshItem, openInWriting]
  );
  const openToday = useCallback(() => { void openDiary(localDayKey(new Date())); }, [openDiary]);
  useAppCommand('app.openDailyNote', '打开今日日记', openToday, dailyEnabled);

  /**
   * 全局搜索打开条目。精确查找的命中：写作文档在编辑器中定位源码行；
   * 可阅读的条目（网页剪藏、PDF 等）在阅读视图中按命中文字定位
   */
  const openSearchHit = useCallback(
    (id: string, location?: SourceLocation) => {
      const item = kb.items.find((candidate) => candidate.id === id);
      if (location?.text && item && !isWritingDocument(item) && (isReadableItem(item) || resolveArticle(item) !== null)) {
        openInReading(id);
        setHeadingRequest({ view: 'reading', docId: id, heading: '', location });
        return;
      }
      openItem(id);
      if (location && item && isWritingDocument(item)) {
        setHeadingRequest({ view: 'writing', docId: id, heading: '', location });
      }
    },
    [openItem, openInReading, kb.items]
  );

  const openVaultQueryHit = useCallback((id: string, location?: SourceLocation) => {
    const item = kb.items.find((candidate) => candidate.id === id);
    if (location && item && writingView === 'preview' && isWritingDocument(item)) {
      setWritingView('edit');
    }
    openSearchHit(id, location);
  }, [kb.items, openSearchHit, setWritingView, writingView]);
  const vaultQuery = useDesktopVaultQuery(queryFiles, openVaultQueryHit, !kb.loading);
  const bookmarkFiles = useMemo(() => queryFiles.filter(({ item }) => !item.isDeleted), [queryFiles]);
  const bookmarkFolders = useMemo(() => clipFolders.filter(({ relativePath }) => relativePath), [clipFolders]);
  const bookmarkScope = currentWorkspace?.id;

  useEffect(() => {
    if (!bookmarkScope || kb.loading) return;
    const filesById = new Map(bookmarkFiles.map(({ item, path }) => [item.id, path]));
    const filesByPath = new Map(bookmarkFiles.map(({ item, path }) => [path, item.id]));
    const foldersById = new Map(bookmarkFolders.map(({ id, relativePath }) => [id, relativePath]));
    const foldersByPath = new Map(bookmarkFolders.map(({ id, relativePath }) => [relativePath, id]));
    function refresh() {
      try {
        refreshBookmarkTargets(bookmarkScope!, ({ kind, value, identity }) => {
          const byId = kind === 'file' ? filesById : foldersById;
          const byPath = kind === 'file' ? filesByPath : foldersByPath;
          const current = identity && byId.get(identity);
          if (current && identity) return { value: current, identity };
          const match = byPath.get(value);
          return match ? { value, identity: match } : undefined;
        });
      } catch { setNotice('暂时无法更新书签路径'); }
    }
    function changed(event: Event) {
      if ((event as CustomEvent<string>).detail === bookmarkScope) refresh();
    }
    function changedFromWindow(event: StorageEvent) {
      if (event.key === bookmarkKey(bookmarkScope!)) refresh();
    }
    refresh();
    window.addEventListener(bookmarksChanged, changed);
    window.addEventListener('storage', changedFromWindow);
    return () => {
      window.removeEventListener(bookmarksChanged, changed);
      window.removeEventListener('storage', changedFromWindow);
    };
  }, [bookmarkScope, bookmarkFiles, bookmarkFolders, kb.loading]);

  function bindBookmark(target: BookmarkTarget): BookmarkTarget {
    if (target.kind === 'file') {
      const match = bookmarkFiles.find(({ item }) => item.id === target.identity) ?? bookmarkFiles.find(({ path }) => path === target.value);
      if (!match) throw new Error('该文件当前不在知识库中');
      return { ...target, identity: match.item.id, value: match.path };
    }
    if (target.kind === 'folder') {
      if (!target.value) return target;
      const match = bookmarkFolders.find(({ id }) => id === target.identity) ?? bookmarkFolders.find(({ relativePath }) => relativePath === target.value);
      if (!match) throw new Error('该目录当前不在知识库中');
      return { ...target, identity: match.id, value: match.relativePath };
    }
    return target;
  }

  async function openBookmark(target: BookmarkTarget): Promise<boolean> {
    const linked = bindBookmark(target);
    switch (linked.kind) {
      case 'file': {
        const match = bookmarkFiles.find(({ item }) => item.id === linked.identity);
        if (!match) return false;
        if (linked.anchor) openLinkedItem(match.item, linked.anchor);
        else openItem(match.item.id);
        break;
      }
      case 'folder':
        setSelectedFolderId(linked.identity ?? 'all');
        setSelectedKnowledgeItemId(undefined);
        setKnowledgeFilters(EMPTY_FILTERS);
        dispatch({ type: 'SET_MODE', payload: 'knowledge' });
        setKnowledgeViewRequest({ view: 'items' });
        break;
      case 'search':
        setBookmarkedQuery({ query: linked.value, display: linked.display });
        dispatch({ type: 'TOGGLE_SEARCH', payload: true });
        break;
      case 'graph':
        dispatch({ type: 'SET_MODE', payload: 'knowledge' });
        setKnowledgeViewRequest({ view: 'graph', graphBookmark: linked });
        break;
      case 'web':
        await window.electron.ipcRenderer.invoke('open-external', linked.value);
        break;
    }
    return true;
  }

  function showBookmarks(seed?: BookmarkTarget) {
    if (!currentWorkspace) return;
    const active = appState.mode === 'writing' ? selectedDocId : appState.mode === 'reading' ? readingItemId : selectedKnowledgeItemId;
    const file = bookmarkFiles.find(({ item }) => item.id === active);
    const directory = bookmarkFolders.find(({ id }) => id === selectedFolderId);
    setBookmarks({ scope: currentWorkspace.id, seed: seed ?? (file ? { kind: 'file', value: file.path, identity: file.item.id }
      : directory ? { kind: 'folder', value: directory.relativePath, identity: directory.id } : undefined) });
  }

  async function readObsidianWorkspaceBookmarks(profile?: string) {
    if (!bookmarkScope) throw new Error('请先打开 Obsidian 知识库。');
    const [text, { parseQuery }] = await Promise.all([
      window.electron.workspace.readObsidianBookmarks(bookmarkScope, profile), import('@code-reader/vault-search/query'),
    ]);
    if (text === null) throw new Error('未找到当前知识库的 Obsidian 书签。');
    return mapObsidianBookmarkTargets(parseObsidianBookmarks(text, parseQuery), {
      file: createObsidianBookmarkPathResolver(bookmarkFiles.map(({ path }) => path)),
      folder: createObsidianBookmarkPathResolver(['', ...bookmarkFolders.map(({ relativePath }) => relativePath)]),
    });
  }

  async function importObsidianWorkspaceBookmarks(entries: readonly BookmarkDraft[]) {
    if (!bookmarkScope || (await window.electron.workspace.getCurrent()).id !== bookmarkScope) {
      throw new Error('知识库已切换，请回到原知识库导入书签。');
    }
    return mergeObsidianBookmarks(bookmarkScope, entries);
  }

  /** 写作大纲：在编辑器中定位到当前文档的第 occurrence 个同名标题 */
  const revealWritingHeading = useCallback(
    (heading: string, occurrence: number) => {
      if (selectedDocId) setHeadingRequest({ view: 'writing', docId: selectedDocId, heading, occurrence });
    },
    [selectedDocId]
  );

  /** 侧栏请求在知识库工作区中显示某条目详情（工作区选中条目并重新打开已关闭的详情面板） */
  const openKnowledgeDetails = useCallback((id: string) => setKnowledgeDetailsRequest({ id }), []);

  /** 侧栏「章节」「书签」面板由阅读视图渲染到挂载点 */
  const readingNavPanel =
    activeSidebarPanel.id === 'chapters' || activeSidebarPanel.id === 'bookmarks'
      ? activeSidebarPanel.id
      : null;

  const renderKnowledgeSidebar = () => {
    switch (activeSidebarPanel.id) {
      case 'search':
        return (
          <SidebarSearch
            placeholder="搜索知识库与写作文档"
            selectedId={selectedKnowledgeItemId}
            onOpenItem={setSelectedKnowledgeItemId}
          />
        );
      case 'tags':
        return (
          <TagCloud
            tags={kb.tags}
            selectedTagIds={knowledgeFilters.tagIds}
            onToggleTag={toggleKnowledgeTag}
            onClearTags={clearKnowledgeTags}
          />
        );
      case 'recordings':
        return (
          <RecordingsPanel
            items={kb.items}
            selectedItemId={selectedKnowledgeItemId}
            onOpenDetails={openKnowledgeDetails}
            onRename={handleRenameItem}
            onDelete={kb.removeItem}
            onUpdateMetadata={handleUpdateItemMetadata}
            onError={setNotice}
          />
        );
      case 'graph':
        return (
          <GraphPanel
            index={linkIndex}
            related={relatedLinks}
            focusId={selectedKnowledgeItemId}
            onOpenItem={setSelectedKnowledgeItemId}
            onCreateNote={(title) => void createNoteFromLink(title)}
            onOpenSettings={() => dispatch({ type: 'TOGGLE_SETTINGS', payload: true })}
          />
        );
      case 'calendar':
        return (
          <CalendarPanel
            items={kb.items}
            selectedItemId={selectedKnowledgeItemId}
            onOpenItem={setSelectedKnowledgeItemId}
            diaryForDay={diaryForDay}
            onOpenDiary={(day) => void openDiary(day)}
            diaryReady={dailyEnabled}
            onDiarySettings={openDailySettings}
          />
        );
      case 'recent':
        return (
          <SidebarItemList
            items={recentItems}
            selectedId={selectedKnowledgeItemId}
            onOpen={setSelectedKnowledgeItemId}
            describe={describeUpdated}
            emptyText="知识库还没有条目"
            ariaLabel="最近更新的条目"
          />
        );
      default:
        return (
          <VirtualFolders
            folders={virtualFolders}
            items={kb.items}
            selectedFolderId={selectedFolderId}
            onFolderSelect={handleFolderSelect}
            onCreateFolder={() => handleCreateFolder(null)}
            onCreateSubfolder={handleCreateFolder}
            onEditFolder={handleEditFolder}
            onDeleteFolder={handleDeleteFolder}
            onDropItem={handleDropItemOnFolder}
            onDropFiles={appState.quickInputOpen || appState.settingsOpen ? undefined : importDroppedFiles}
            onMoveFolder={handleMoveFolder}
            canMoveFolder={canMoveFolder}
          />
        );
    }
  };

  const renderReadingSidebar = () => {
    switch (activeSidebarPanel.id) {
      case 'chapters':
      case 'bookmarks':
        return readingItem ? (
          <div ref={setReadingNavTarget} />
        ) : (
          <PanelEmpty>先在书库中选择要阅读的内容</PanelEmpty>
        );
      case 'search':
        return (
          <SidebarSearch
            placeholder="搜索书库内容"
            filterHit={isShelfHit}
            selectedId={readingItemId}
            onOpenItem={setReadingItemId}
          />
        );
      case 'recent':
        return (
          <SidebarItemList
            items={recentlyReadItems}
            selectedId={readingItemId}
            onOpen={setReadingItemId}
            describe={describeReading}
            emptyText="还没有阅读记录"
            ariaLabel="最近阅读"
          />
        );
      default:
        return (
          <ReadingShelf items={shelfItems} selectedId={readingItemId} onSelect={setReadingItemId} />
        );
    }
  };

  const renderWritingSidebar = () => {
    switch (activeSidebarPanel.id) {
      case 'outline': {
        if (!currentDocument) return <PanelEmpty>打开一个文档查看大纲</PanelEmpty>;
        const fileType = getFileTypeId(currentDocument.title);
        if (fileType === 'markdown') {
          return (
            <WritingOutline documentId={currentDocument.id} content={currentDocument.content} onSelectHeading={revealWritingHeading} />
          );
        }
        if (fileType === 'latex') {
          return (
            <LatexOutline
              key={currentDocument.id}
              content={currentDocument.content}
              onSelectHeading={revealWritingHeading}
            />
          );
        }
        return <PanelEmpty>大纲支持 Markdown 与 LaTeX 文档</PanelEmpty>;
      }
      case 'references': {
        const currentItem = writingItems.find((item) => item.id === selectedDocId);
        return currentItem ? (
          <BacklinksPanel
            item={currentItem}
            items={kb.items}
            linkIndex={linkIndex}
            related={relatedLinks}
            onOpenItem={openItem}
            onCreateNote={(title) => void createNoteFromLink(title)}
          />
        ) : (
          <PanelEmpty>打开一个文档查看反向链接与出链</PanelEmpty>
        );
      }
      case 'tags':
        return (
          <DocumentTags
            documents={writingItems}
            tags={kb.tags}
            selectedDocId={editorTabs.activeDocId}
            onOpenDocument={selectDocument}
          />
        );
      case 'recent':
        return (
          <SidebarItemList
            items={recentWritingItems}
            selectedId={editorTabs.activeDocId}
            onOpen={selectDocument}
            describe={describeUpdated}
            emptyText="还没有写作文档"
            ariaLabel="最近编辑的文档"
          />
        );
      default:
        return (
          <WritingSidebar
            documents={documentList}
            selectedDocId={editorTabs.activeDocId}
            documentsLoading={documentsLoading}
            isCollapsed={writingSidebarCollapsed}
            onToggleCollapse={() => setWritingSidebarCollapsed(!writingSidebarCollapsed)}
            onSelectDocument={selectDocument}
            onCreateDocument={createNewDocument}
            onDeleteDocument={deleteDocument}
            onOpenHelp={handleOpenWelcomeGuide}
            onOpenProjects={openWritingProjects}
            onMoveDocument={handleMoveDocument}
            onRenameDocument={handleRenameItem}
          />
        );
    }
  };

  const renderSidebarContent = () => {
    // 插件视图在各模式中相同
    if (activeSidebarPanel.id === 'plugins') return <PluginViewsPanel />;
    switch (appState.mode) {
      case 'knowledge':
        return renderKnowledgeSidebar();
      case 'reading':
        return renderReadingSidebar();
      case 'writing':
        return renderWritingSidebar();
    }
  };

  // Word count calculations - now from useDocuments hook
  const focusWordCount = docWordCount;
  const focusCharCount = docCharCount;
  const editingStructured = isStructuredFile(currentDocument?.title ?? '');

  // 页面设置入口与浮层：写作模式与专注模式的底栏共用
  const pageSettingsButton = (
    <button
      className={`footer-action-btn ${pageSettingsOpen ? 'active' : ''}`}
      onClick={() => setPageSettingsOpen((open) => !open)}
      title="页面设置（纸张、页宽、排版、打字机模式）"
      aria-expanded={pageSettingsOpen}
    >
      <LayoutTemplate size={14} />
    </button>
  );
  const pageSettingsPanel = pageSettingsOpen ? (
    <PageSettings
      settings={pageSettings.settings}
      onChange={pageSettings.updateSettings}
      onReset={pageSettings.resetSettings}
      onClose={() => setPageSettingsOpen(false)}
    />
  ) : null;

  // 视图模式切换：写作模式与专注模式的底栏共用；LaTeX 文档有自己的源码 / 预览布局，不显示
  const viewModeButtons =
    currentDocument && !editingStructured && getFileTypeId(currentDocument.title) !== 'latex'
      ? WRITING_VIEW_MODES.map(({ mode, label, icon }) => (
          <button
            key={mode}
            className={`footer-action-btn ${writingView === mode ? 'active' : ''}`}
            onClick={() => setWritingView(mode)}
            title={label}
            aria-label={label}
            aria-pressed={writingView === mode}
          >
            {icon}
          </button>
        ))
      : null;

  /** 写作编辑器的公共属性：分栏各栏与专注模式共用；定位请求只交给聚焦的一栏，视图模式按栏 */
  const writingEditorProps = (
    focused: boolean,
    view: PaneView,
    options: NonNullable<PaneEditorProps['editorProps']['options']>
  ): PaneEditorProps['editorProps'] => ({
    linkTargets,
    onWikiLinkClick: openWikiTarget,
    onNavigateAnchor: navigateWritingAnchor,
    revealHeading: focused ? revealHeading : null,
    onAssignBlockId: assignBlockId,
    mode: view,
    options: {
      showWordCount: false,
      showToolbar: false,
      showBorder: false,
      typewriterMode: pageSettings.settings.typewriter,
      contentMaxWidth: pageContentWidth,
      ...options,
    },
  });

  // 编辑会话已切换到聚焦栏的活动文档（状态栏、反向链接与版本历史作用于它）
  const sessionReady = selectedDocId !== null && selectedDocId === editorTabs.activeDocId;
  const currentKnowledgeItem =
    appState.mode === 'writing' && sessionReady ? kb.items.find((item) => item.id === selectedDocId) : undefined;

  // 写作模式的文档状态与操作：放进应用底部状态栏（类名供 E2E 定位）
  const writingStatus = (
    <EditorFooter
      hasDocument={sessionReady}
      showCounts={!editingStructured}
      charCount={focusCharCount}
      wordCount={focusWordCount}
      isDirty={editorDirty}
      isSaving={isSaving}
      lastSavedAt={lastSavedAt}
      showHints={false}
      placement="statusbar"
      className="writing-footer"
    >
      {viewModeButtons}
      {/* 反向链接面板开关 */}
      {editorTabs.activeDocId && (
        <button
          className={`footer-action-btn ${showBacklinks ? 'active' : ''}`}
          onClick={() => setShowBacklinks(!showBacklinks)}
          title="反向链接与局部图谱"
        >
          <Link2 size={14} />
          {currentKnowledgeItem && <span>{linkIndex.backlinks(currentKnowledgeItem.id).length}</span>}
        </button>
      )}
      {/* Version History Button */}
      {editorTabs.activeDocId && (
        <button className="footer-action-btn" onClick={() => setShowVersionHistory(true)} title="版本历史">
          <History size={14} />
        </button>
      )}
      {!editingStructured && pageSettingsButton}
    </EditorFooter>
  );

  // Render main content based on mode
  const renderMainContent = () => {
    switch (appState.mode) {
      case 'reading':
        return (
          <div className="reading-content">
            <ReadingView
              key={readingItem ? `${readingItem.id}:${readingItem.fileRevision ?? ''}` : 'empty'}
              item={readingItem}
              onUpdateItem={kb.updateItem}
              onCreateExcerpt={handleCreateExcerpt}
              onOpenInWriting={openInWriting}
              onWikiLinkClick={openWikiTarget}
              onNavigateAnchor={navigateReadingAnchor}
              revealTarget={revealReading}
              navPanel={readingNavPanel}
              navTarget={readingNavTarget}
            />
          </div>
        );

      case 'knowledge':
        return (
          <div className="knowledge-content">
            <KnowledgeWorkspace
              kb={kb}
              scope={knowledgeScope}
              linkIndex={linkIndex}
              related={relatedLinks}
              selectedItemId={selectedKnowledgeItemId}
              onSelectItem={setSelectedKnowledgeItemId}
              onOpenInWriting={openInWriting}
              onOpenInReading={openInReading}
              onCreateNote={(title) => void createNoteFromLink(title)}
              onRenameItem={handleRenameItem}
              onQuickCapture={() => dispatch({ type: 'OPEN_QUICK_INPUT', payload: 'text' })}
              onCollectImages={appState.quickInputOpen || appState.settingsOpen ? undefined : openImageCapture}
              onDropFiles={appState.quickInputOpen || appState.settingsOpen ? undefined : importDroppedFiles}
              onImportFiles={() => dispatch({ type: 'OPEN_QUICK_INPUT', payload: 'file' })}
              onOpenGuide={handleOpenUserGuide}
              onBrowserClipper={() => { browserClips.refresh(); setBrowserClipperOpen(true); }}
              browserClipCount={browserClips.items.length}
              onOpenSettings={() => dispatch({ type: 'TOGGLE_SETTINGS', payload: true })}
              filters={knowledgeFilters}
              onFiltersChange={setKnowledgeFilters}
              detailsRequest={knowledgeDetailsRequest}
              viewRequest={knowledgeViewRequest}
              onLayoutChange={setKnowledgeLayout}
            />
          </div>
        );

      case 'writing':
        return (
          <div className="writing-content">
            <PageSurface className="writing-body" settings={pageSettings.settings}>
            <SplitEditor
              tabs={editorTabs}
              renderPane={(docId, focused, view) => (
                <div className="writing-editor-wrapper">
                  <PaneEditor
                    docId={docId}
                    focused={focused}
                    executor={saveExecutor}
                    canvasBindings={canvasBindings}
                    baseBindings={baseBindings}
                    editorProps={writingEditorProps(focused, view, {
                      placeholder: PLACEHOLDERS.CONTENT,
                      showTitle: true,
                      titlePlaceholder: PLACEHOLDERS.TITLE,
                      onTitleBlur: handleTitleCommit,
                    })}
                  />
                </div>
              )}
              emptyPane={
                <div className="editor-empty">
                  <PenTool size={48} strokeWidth={1} />
                  <p>选择或创建一个文档开始写作</p>
                </div>
              }
            />
            {showBacklinks && currentKnowledgeItem && (
              <ResizablePanel spec={PANELS.backlinks} side="right" label="调整反向链接面板宽度">
                <BacklinksPanel
                  item={currentKnowledgeItem}
                  items={kb.items}
                  linkIndex={linkIndex}
                  related={relatedLinks}
                  onOpenItem={openItem}
                  onCreateNote={(title) => void createNoteFromLink(title)}
                  onClose={() => setShowBacklinks(false)}
                />
              </ResizablePanel>
            )}
            </PageSurface>
            {pageSettingsPanel}

            {/* Version History Panel */}
            <VersionHistory
              itemId={selectedDocId || ''}
              isOpen={showVersionHistory}
              currentContent={currentDocument?.content ?? ''}
              onClose={() => setShowVersionHistory(false)}
              onRestore={() => {
                // 版本恢复后强制重新加载文档内容
                reloadDocument();
              }}
            />
          </div>
        );

      default:
        return null;
    }
  };

  // 轻提示：普通布局与专注模式共用（如重命名后更新链接数的反馈在专注模式中也要可见）
  const noticeBar = importProgress ? (
    <div className="app-notice" role="status">正在导入文件 · {importProgress.done} / {importProgress.total}</div>
  ) : importIssue ? (
    <div className="app-notice app-import-issue" role="alert">
      <button type="button" aria-label="关闭导入结果" onClick={() => setImportIssue(undefined)}><X size={16} /></button>
      <p>{importIssue}</p>
    </div>
  ) : notice ? (
    <div className="app-notice" role="status">
      {notice}
    </div>
  ) : null;

  function captureWorkspaceLayout(): WorkspaceLayoutSnapshot {
    const available = new Set(kb.items.filter((item) => !item.isDeleted && isWritingDocument(item)).map(({ id }) => id));
    const { editor } = pruneWorkspaceTabs(editorTabs, available);
    const { mode, writingFeature, sidebarPanels, sidebarVisible } = appState;
    return {
      navigation: { mode, writingFeature, sidebarPanels, sidebarVisible },
      editor,
      widths: capturePanelSizes(),
      explorerExpanded,
      backlinks: showBacklinks,
      readingItem: readingItemId ?? null,
      knowledge: { ...knowledgeLayout, folder: selectedFolderId, item: selectedKnowledgeItemId ?? null, filters: knowledgeFilters },
    };
  }

  async function applyWorkspaceLayout(snapshot: WorkspaceLayoutSnapshot) {
    if (!layoutScope || layoutScope !== layoutSource.current.scope) throw new Error('请在原知识库加载此布局');
    await flushAll({ strict: true });
    const { scope, items, folders, tags } = layoutSource.current;
    if (scope !== layoutScope) throw new Error('知识库已切换，请重新打开布局');
    const existingItems = new Map(items.filter((item) => !item.isDeleted).map((item) => [item.id, item]));
    const available = new Set([...existingItems.values()].filter(isWritingDocument).map(({ id }) => id));
    const { editor, missing } = pruneWorkspaceTabs(snapshot.editor, available);
    const tagIds = new Set(tags.map(({ id }) => id));
    const { knowledge, navigation } = snapshot;
    const selected = knowledge.item && existingItems.has(knowledge.item) ? knowledge.item : undefined;
    const reader = snapshot.readingItem && existingItems.has(snapshot.readingItem) ? snapshot.readingItem : undefined;
    const folder = folders.some(({ id }) => id === knowledge.folder) || SMART_FOLDER_PRESETS.some(({ id }) => id === knowledge.folder)
      ? knowledge.folder : 'all';
    const nextKnowledge = { view: knowledge.view, prefs: knowledge.prefs, graphMode: selected ? knowledge.graphMode : 'global' as const };
    const writingFeature = editor.panes.some((pane) => pane.activeId)
      ? navigation.writingFeature : 'normal';
    restorePanelSizes(snapshot.widths);
    editorTabs.restoreLayout(editor);
    setExplorerExpanded(snapshot.explorerExpanded);
    setShowBacklinks(snapshot.backlinks);
    setReadingItemId(reader);
    setSelectedFolderId(folder);
    setSelectedKnowledgeItemId(selected);
    setKnowledgeFilters({ ...knowledge.filters, tagIds: knowledge.filters.tagIds.filter((id) => tagIds.has(id)) });
    setKnowledgeLayout(nextKnowledge);
    setKnowledgeViewRequest(nextKnowledge);
    dispatch({ type: 'RESTORE_LAYOUT_NAVIGATION', payload: { ...navigation, writingFeature } });
    if (missing.length > 0) setNotice(`已加载布局，跳过 ${missing.length} 个已移除的文档`);
  }

  const layoutsDialog = layoutScope && layoutDialogOpen ? (
    <WorkspaceLayouts key={layoutScope} scope={layoutScope} ready={!kb.loading}
      capture={captureWorkspaceLayout} restore={applyWorkspaceLayout} close={() => setOpenLayoutsFor(undefined)} />
  ) : null;
  const projectsDialog = layoutScope && projectsDialogOpen ? (
    <WritingProjects key={layoutScope} workspace={layoutScope}
      documents={documentList.filter(({ title }) => ['latex', 'markdown', 'plain'].includes(getFileTypeId(title)))}
      initialDocument={editorTabs.activeDocId ?? undefined} open={openInWriting} close={() => setOpenProjectsFor(undefined)}
      createDocument={async (title, type) => {
        if (title.startsWith('.') || /[\\/:*?"<>|\u0000-\u001f]/u.test(title)) throw new Error('请输入有效的章节文件名');
        if ((await window.electron.workspace.getCurrent()).id !== layoutScope) throw new Error('知识库已切换');
        const document = await createDocument({ title: ensureExtension(title, type), content: '' });
        if (!document) throw new Error('无法创建章节文档');
        return document.id;
      }} />
  ) : null;
  const dailySettingsDialog = layoutScope && dailySettingsOpen ? (
    <DailyNoteSettings key={layoutScope} scope={layoutScope} folders={clipFolders} notes={clipNotes} folderBacked={!!currentWorkspace?.folderPath}
      close={() => setOpenDailySettingsFor((scope) => scope === layoutScope ? undefined : scope)} />
  ) : null;
  const quickSwitcherDialog = quickSwitcher && quickSwitcherOpen && (
    <QuickNoteSwitcher key={quickSwitcher.scope} notes={quickNotes} recent={recentQuickNotes}
      folder={resolveFolderPath(quickSwitcher.folderId).join('/')}
      onClose={() => setQuickSwitcher((current) => current === quickSwitcher ? undefined : current)}
      onOpen={async (id) => {
        await flushAll({ strict: true });
        if (layoutSource.current.scope !== quickSwitcher.scope) throw new Error('知识库已切换，请重新打开快速切换。');
        if (!layoutSource.current.items.some((item) => item.id === id && !item.isDeleted && isWritingDocument(item))) {
          throw new Error('该笔记已移除。');
        }
        openInWriting(id);
      }}
      onCreate={async (filename) => {
        if (quickNoteFileName(filename) !== filename) throw new Error('请输入有效的 Markdown 文件名。');
        await flushAll({ strict: true });
        if (layoutSource.current.scope !== quickSwitcher.scope) throw new Error('知识库已切换，请重新打开快速切换。');
        const note = await knowledgeRepository.create({ type: 'note', title: filename, content: '', exactTitle: true,
          expectedWorkspaceId: quickSwitcher.scope, folderId: quickSwitcher.folderId });
        if (layoutSource.current.scope !== quickSwitcher.scope) return;
        await kb.refreshItem(note.id);
        if (layoutSource.current.scope === quickSwitcher.scope) openInWriting(note.id);
      }} />
  );
  const pagePreview = appState.settingsOpen || layoutDialogOpen || browserClipperOpen || quickSwitcherOpen || dailySettingsOpen ? null : (
    <PagePreview key={`${layoutScope}:${appState.mode}:${pagePreviewMode}`} mode={pagePreviewMode}
      resolve={(anchor) => resolvePagePreview(anchor, linkIndex, linkResolver)}
      readLiveContent={(id) => getEditorManager().get(id)?.model.getContent()}
      open={({ item, heading }) => {
        dispatch({ type: 'TOGGLE_SEARCH', payload: false });
        openLinkedItem(item, heading);
      }} />
  );

  // Focus mode render - clean, distraction-free with RichEditor
  if (isInFocusMode) {
    return (
      <VaultQueryContext.Provider value={vaultQuery}>
      <BaseEmbedActionsContext.Provider value={layoutScope ? baseBindings : undefined}>
      <LinkResolverContext.Provider value={linkResolver}>
      <div className="app focus-mode">
        <PageSurface className="focus-container" settings={pageSettings.settings}>
          {/* Minimal header with close button */}
          <div className="focus-header">
            <TitleInput
              className="focus-title-input"
              value={currentDocument?.title ?? ''}
              documentId={selectedDocId}
              onChange={handleTitleChange}
              onBlur={handleTitleCommit}
              placeholder={PLACEHOLDERS.TITLE}
            />
            <button
              className="focus-close"
              onClick={() => dispatch({ type: 'EXIT_FOCUS_MODE' })}
              title="退出专注模式 (Esc)"
            >
              <X size={18} />
            </button>
          </div>

          {/* 正文编辑器：编辑聚焦栏的活动文档 */}
          <div className="focus-content">
            {editorTabs.activeDocId && (
              <PaneEditor
                key={editorTabs.activeDocId}
                docId={editorTabs.activeDocId}
                focused
                executor={saveExecutor}
                canvasBindings={canvasBindings}
                baseBindings={baseBindings}
                editorProps={writingEditorProps(true, writingView, {
                  placeholder: PLACEHOLDERS.FOCUS_CONTENT,
                  minHeight: '100%',
                  showTitle: false,
                })}
              />
            )}
          </div>

          {/* Footer with stats - using shared EditorFooter component */}
          <EditorFooter
            showCounts={!editingStructured}
            charCount={focusCharCount}
            wordCount={focusWordCount}
            isDirty={editorDirty}
            isSaving={isSaving}
            lastSavedAt={lastSavedAt}
            showHints={true}
            hints={editingStructured ? [{ key: 'Esc', label: '退出' }, { key: '⌘S', label: '保存' }] : [
              { key: 'Esc', label: '退出' },
              { key: '⌘S', label: '保存' },
              { key: '⌘/', label: '预览' },
            ]}
            className="focus-footer"
          >
            {viewModeButtons}
            {/* Version History Button */}
            {selectedDocId && (
              <button
                className="footer-action-btn"
                onClick={() => setShowVersionHistory(true)}
                title="版本历史"
              >
                <History size={14} />
              </button>
            )}
            {!editingStructured && pageSettingsButton}
          </EditorFooter>
          {pageSettingsPanel}

          {/* Version History Panel in Focus Mode */}
          <VersionHistory
            itemId={selectedDocId || ''}
            isOpen={showVersionHistory}
            currentContent={currentDocument?.content ?? ''}
            onClose={() => setShowVersionHistory(false)}
            onRestore={() => {
              // 版本恢复后强制重新加载文档内容
              reloadDocument();
            }}
          />
        </PageSurface>
        {noticeBar}
        {layoutsDialog}
        {projectsDialog}
        {dailySettingsDialog}
        {quickSwitcherDialog}
        {pagePreview}
      </div>
      </LinkResolverContext.Provider>
      </BaseEmbedActionsContext.Provider>
      </VaultQueryContext.Provider>
    );
  }

  return (
    <VaultQueryContext.Provider value={vaultQuery}>
    <BaseEmbedActionsContext.Provider value={layoutScope ? baseBindings : undefined}>
    <LinkResolverContext.Provider value={linkResolver}>
    <Layout
      onQuickInput={() => dispatch({ type: 'OPEN_QUICK_INPUT', payload: 'text' })}
      onStartRecording={() => dispatch({ type: 'OPEN_QUICK_INPUT', payload: 'voice' })}
      currentMode={appState.mode}
      onModeChange={handleModeChange}
      onOpenSearch={() => dispatch({ type: 'TOGGLE_SEARCH', payload: true })}
      onOpenBookmarks={currentWorkspace ? () => showBookmarks() : undefined}
      onOpenWorkspaceLayouts={layoutScope ? openWorkspaceLayouts : undefined}
      onOpenQuickSwitcher={layoutScope ? openQuickSwitcher : undefined}
      quickSwitcherAvailable={quickSwitcherAvailable}
      navigation={navigation}
      onOpenSettings={() => dispatch({ type: 'TOGGLE_SETTINGS', payload: true })}
      onOpenGuide={handleOpenUserGuide}
      onEnterFocusMode={() => dispatch({ type: 'ENTER_FOCUS_MODE' })}
      isInFocusMode={isInFocusMode}
      activePanel={appState.sidebarVisible ? activeSidebarPanel.id : null}
      onPanelChange={(panel) => dispatch({ type: 'TOGGLE_SIDEBAR_PANEL', payload: panel })}
      statusContent={appState.mode === 'writing' ? writingStatus : null}
    >
      <div className="app-content">
        {/* Sidebar */}
        {modeConfig.ui.showSidebar && appState.sidebarVisible && (
          <ResizablePanel spec={PANELS.sidebar} side="left" label="调整侧栏宽度">
            <aside className="sidebar">
              {/* Explorer Section */}
              <div className="sidebar-section">
                <div
                  className="sidebar-section-header"
                  onClick={() => setExplorerExpanded(!explorerExpanded)}
                >
                  <span className="section-toggle">
                    {explorerExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                  </span>
                  <span className="section-title">{activeSidebarPanel.label}</span>
                </div>

                {explorerExpanded && (
                  <div className="sidebar-section-content">{renderSidebarContent()}</div>
                )}
              </div>

              {/* Quick Input Button - only show in non-writing modes */}
              {appState.mode !== 'writing' && (
                <div className="sidebar-footer">
                  <button
                    className="quick-input-trigger"
                    onClick={() => dispatch({ type: 'TOGGLE_QUICK_INPUT', payload: true })}
                    title={formatShortcutHint('快速输入', shortcuts.quickNote)}
                  >
                    <Plus size={16} />
                    <span>快速输入</span>
                  </button>
                </div>
              )}
            </aside>
          </ResizablePanel>
        )}

        {/* Main Content */}
        <main className="main-content">{renderMainContent()}</main>
      </div>

      {/* Quick Input Modal */}
      <QuickInput
        isOpen={appState.quickInputOpen}
        onClose={() => dispatch({ type: 'TOGGLE_QUICK_INPUT', payload: false })}
        onSubmit={handleQuickInputSubmit}
        initialMode={appState.quickInputMode}
        initialImages={quickImages}
      />

      {browserClipperOpen && <BrowserClipperInbox items={browserClips.items} listError={browserClips.error}
        workspace={currentWorkspace} folders={clipFolders} currentFolderId={knowledgeScope.folderId} notes={clipNotes}
        dailyDestination={dailyDestination}
        close={() => setBrowserClipperOpen(false)} refresh={browserClips.refresh} save={saveBrowserClip} />}

      {/* Search Panel */}
      <SearchPanel
        isOpen={appState.searchOpen}
        onClose={() => dispatch({ type: 'TOGGLE_SEARCH', payload: false })}
        onOpenItem={openSearchHit}
        savedQuery={bookmarkedQuery}
        onBookmarkQuery={(query, display) => {
          dispatch({ type: 'TOGGLE_SEARCH', payload: false });
          showBookmarks({ kind: 'search', value: query, display });
        }}
      />
      {bookmarks && currentWorkspace?.id === bookmarks.scope && <BookmarkPanel key={bookmarks.scope}
        className={bookmarkStyles.panel} scope={bookmarks.scope} seed={bookmarks.seed}
        files={bookmarkFiles.map(({ path }) => path)} folders={bookmarkFolders.map(({ relativePath }) => relativePath)}
        bind={bindBookmark} open={openBookmark} close={() => setBookmarks(undefined)}
        listObsidianProfiles={currentWorkspace.folderPath && !kb.loading && typeof window.electron.workspace.listObsidianProfiles === 'function'
          ? () => window.electron.workspace.listObsidianProfiles(bookmarks.scope) : undefined}
        readObsidian={currentWorkspace?.folderPath && !kb.loading ? readObsidianWorkspaceBookmarks : undefined}
        importObsidian={importObsidianWorkspaceBookmarks} />}

      {/* Settings Panel */}
      <SettingsPanel
        isOpen={appState.settingsOpen}
        pagePreviewMode={pagePreviewMode}
        onPagePreviewModeChange={changePagePreviewMode}
        obsidianMigration={currentWorkspace?.folderPath && !kb.loading ? <ObsidianSettingsMigration key={currentWorkspace.id}
          scope={currentWorkspace.id} captureLayout={captureWorkspaceLayout}
          notes={bookmarkFiles.filter(({ item }) => isWritingDocument(item)).map(({ item, path }) => ({ id: item.id, path }))} /> : undefined}
        onClose={() => dispatch({ type: 'TOGGLE_SETTINGS', payload: false })}
      />

      <WelcomeGuide isOpen={showWelcomeGuide} onClose={handleCloseWelcomeGuide} onOpenGuide={handleOpenUserGuide} />
      <UserGuide isOpen={showUserGuide} onClose={handleCloseUserGuide} />

      {/* AI 后台任务进度（任意模式可见） */}
      <AgentActivityPanel
        resolveTitle={resolveItemTitle}
        onOpenItem={openInKnowledge}
        onReviewCategorization={reviewCategorization}
      />

      {/* 知识库文件夹重命名 / 删除 */}
      <InputDialog
        isOpen={folderDialog?.action === 'rename'}
        title="重命名文件夹"
        placeholder="请输入文件夹名称"
        defaultValue={folderDialog?.folder.name ?? ''}
        onConfirm={confirmRenameFolder}
        onCancel={closeFolderDialog}
      />
      <ConfirmDialog
        isOpen={folderDialog?.action === 'delete'}
        title="删除文件夹"
        message={`确定删除文件夹「${folderDialog?.folder.name ?? ''}」吗？其中的 ${folderDialog?.folder.itemCount ?? 0} 个条目不会被删除，将变为未归档${folderDialog?.folder.children?.length ? `；${folderDialog.folder.children.length} 个子文件夹将上移一级` : ''}。`}
        confirmText="删除"
        isDanger
        onConfirm={confirmDeleteFolder}
        onCancel={closeFolderDialog}
      />

      {noticeBar}
      {layoutsDialog}
      {projectsDialog}
      {dailySettingsDialog}
      {quickSwitcherDialog}
      {pagePreview}

    </Layout>
    </LinkResolverContext.Provider>
    </BaseEmbedActionsContext.Provider>
    </VaultQueryContext.Provider>
  );
};

export default App;
