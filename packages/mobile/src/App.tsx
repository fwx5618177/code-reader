import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { ArrowLeft, ArrowRight, AudioLines, Bold, Bookmark, BookOpen, CalendarDays, Ellipsis, FileSearch, FileText, FolderOpen, FolderPlus, Image, Link2, MessageCircleQuestion, Network, Plus, RefreshCw, Save, Search, Sigma, Smartphone, Sparkles, Table2, Tags, Trash2, Video, Workflow, X } from 'lucide-react';
import { attachmentMimeType, mediaKindForMime } from '@code-reader/reading-formats/attachments';
import { isBaseFile, isCanvasFile } from '@code-reader/reading-formats/document-extensions';
import { BookmarkPanel, BookmarkSearchControls } from '@code-reader/vault-views/bookmark-panel';
import { relocateBookmarks, type BookmarkSearchDisplay, type BookmarkTarget } from '@code-reader/vault-views/bookmarks';
import { createObsidianBookmarkPathResolver, mapObsidianBookmarkTargets, mergeObsidianBookmarks, parseObsidianBookmarks,
  type BookmarkDraft } from '@code-reader/vault-views/obsidian-bookmarks';
import { createNavigationHistory, findNavigationStep, goToNavigationStep, recordNavigation, replaceCurrentNavigation } from '@code-reader/vault-views/navigation-history';
import { QuickNoteSwitcher, useRecentQuickNotes } from '@code-reader/vault-views/quick-note-switcher';
import type { QuickNoteCandidate } from '@code-reader/vault-views/quick-notes';
import { DEFAULT_DAILY_NOTE_SETTINGS, readDailyNoteSettings, saveDailyNoteSettings, type DailyNoteOptions, type DailyNoteSettings } from '@code-reader/vault-views/daily-notes';
import bookmarkStyles from '@code-reader/vault-views/bookmarks.module.scss';
import { VaultLinkIndex, type VaultLinks } from './graph/vault-link-index';
import { mobileShell, mobileVault, type VaultEntry, type VaultFolder } from './native-vault';
import { listDrafts, readDraft } from './drafts';
import { DailyNoteDialog } from './DailyNoteDialog';
import { ObsidianAppearanceDialog } from './ObsidianAppearanceDialog';
import { ensureDailyDirectory, planDailyFile, readDailyContent } from './daily-note-files';
import { runVaultOperation } from './vault-operation';
import type { SourceControls } from './SourceEditor';
import type { LatexPreviewControls } from './LatexPreview';
import type { RichMarkdownControls } from './RichMarkdownEditor';
import type { BaseCardSeed, BaseNoteEdit } from './bases/base-note-write';
import { useNote } from './use-note';
import { retainAttachment } from './use-attachment';
import { createVaultFileResolver, makeExcerpt } from './reading-links';
import { migrateReaderPositions } from './reader-position';
import { SyncPanel } from './sync/SyncPanel';
import { ShareInbox, ShareInboxButton, useShareInbox } from './ShareInbox';
import { RecordingControl } from './RecordingControl';
import type { AiIntent } from './AiWorkbench';
import type { ClassificationProposal } from './ai/classification';
import { useClassificationSchedule } from './ai/classification-schedule';
import { QueryPreviewContext } from './search/query-preview-context';
import { useVaultSearch } from '@code-reader/vault-search/react';
import type { SearchExcerpt, SearchLocation } from '@code-reader/vault-search/text';
import type { IndexedDraft } from '@code-reader/vault-search/engine';
import { mobileSearchTransport } from './search/mobile-transport';
import { directoryPath, fileName, folderName, isAtOrBelow, isLatex, isMarkdown, noteTitle, pathAfterRelocation, titleAsPath } from './vault-paths';
import { FolderBrowser } from './organize/FolderBrowser';
import { OrganizeDialog, type OrganizeIntent } from './organize/OrganizeDialog';
import { TrashDialog } from './organize/TrashDialog';
import { useOrganizer, type OrganizeCommand } from './organize/use-organizer';
import organizeStyles from './organize/organize.module.scss';
import styles from './Workspace.module.scss';

type NoteMode = 'edit' | 'rich' | 'preview' | 'links' | 'split';
interface ContentTarget {
  path: string;
  view: NoteMode;
  anchor: string | null;
  location?: SearchLocation;
  structuredSource: boolean;
}

function sameContentLocation(left: ContentTarget, right: ContentTarget): boolean {
  const a = left.location;
  const b = right.location;
  return left.path === right.path && left.anchor === right.anchor && a?.from === b?.from && a?.to === b?.to
    && a?.line === b?.line && a?.term === b?.term && a?.anchor?.before === b?.anchor?.before && a?.anchor?.after === b?.anchor?.after;
}

interface NoteMatch { entry: VaultEntry; excerpt?: SearchExcerpt; location?: SearchLocation }
type NewFileType = 'markdown' | 'latex' | 'canvas' | 'base';
const fileTypes = {
  markdown: { extension: '.md', title: 'Markdown' },
  latex: { extension: '.tex', title: 'LaTeX' },
  canvas: { extension: '.canvas', title: '画布' },
  base: { extension: '.base', title: 'Base' },
} as const;
const messageOf = (failure: unknown) => failure instanceof Error ? failure.message : String(failure);
const earlierDate = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric' });
const compareEntries = (a: VaultEntry, b: VaultEntry) => b.modified - a.modified || a.path.localeCompare(b.path, 'zh-CN');
const sameEntry = (a: VaultEntry, b: VaultEntry) => a.path === b.path && a.modified === b.modified && a.size === b.size && a.created === b.created;
const sameDraft = (a: IndexedDraft, b: IndexedDraft) => a.path === b.path && a.content === b.content;
function keepEqual<T>(previous: T[], next: T[], equal: (a: T, b: T) => boolean): T[] {
  return previous.length === next.length && previous.every((value, index) => equal(value, next[index]!)) ? previous : next;
}
const SourceEditor = lazy(async () => ({ default: (await import('./SourceEditor')).SourceEditor }));
const RichMarkdownEditor = lazy(() => import('./RichMarkdownEditor'));
const NotePreview = lazy(async () => ({ default: (await import('./NotePreview')).NotePreview }));
const LatexPreview = lazy(() => import('./LatexPreview'));
const AttachmentReader = lazy(() => import('./AttachmentReader'));
const MobileCanvas = lazy(() => import('./canvas/MobileCanvas'));
const MobileBase = lazy(() => import('./bases/MobileBase'));
const MobileGraph = lazy(() => import('./graph/MobileGraph'));
const AiWorkbench = lazy(async () => ({ default: (await import('./AiWorkbench')).AiWorkbench }));
const ClassificationDialog = lazy(() => import('./ClassificationDialog'));
const TranscriptionDialog = lazy(() => import('./TranscriptionDialog'));

async function initialDocument(type: NewFileType): Promise<string> {
  if (type === 'canvas') return (await import('@code-reader/vault-views/canvas-document')).EMPTY_CANVAS;
  if (type === 'base') return (await import('@code-reader/vault-views/base-query')).EMPTY_BASE;
  return '';
}

function iconFor(path: string) {
  if (isCanvasFile(path)) return Workflow;
  if (isBaseFile(path)) return Table2;
  const type = attachmentMimeType(path);
  switch (type && mediaKindForMime(type)) {
    case 'image': return Image;
    case 'video': return Video;
    case 'audio': return AudioLines;
    default: return type === 'application/epub+zip' ? BookOpen : FileText;
  }
}

function NoteRows({ matches, open, organize }: {
  matches: readonly NoteMatch[];
  open: (path: string, location?: SearchLocation) => void;
  organize?: (path: string) => void;
}) {
  return <ul className={styles.list}>{matches.map(({ entry, excerpt: snippet, location }) => {
    const Icon = iconFor(entry.path);
    return <li key={entry.path} className={organize ? styles.manageRow : undefined}>
    <button type="button" className={styles.noteRow} onClick={() => open(entry.path, location)} aria-label={`打开 ${entry.path}`}>
      <span className={styles.noteIcon}><Icon size={19} /></span>
      <span className={styles.noteSummary}>
        <strong>{noteTitle(entry.path)}</strong>
        {snippet ? <span>{snippet.text.slice(0, snippet.from)}<mark>{snippet.text.slice(snippet.from, snippet.to)}</mark>{snippet.text.slice(snippet.to)}</span>
          : <span>{folderName(entry.path) || fileName(entry.path)}</span>}
        {location && <span>{folderName(entry.path) ? `${folderName(entry.path)} · ` : ''}第 {location.line} 行</span>}
      </span>
      {entry.modified > 0 && <time dateTime={new Date(entry.modified).toISOString()}>{earlierDate.format(entry.modified)}</time>}
      <ArrowRight size={15} className={styles.rowArrow} />
    </button>
    {organize && <button type="button" className={styles.iconButton} aria-label={`整理 ${entry.path}`} onClick={() => organize(entry.path)}>
      <Ellipsis size={19} aria-hidden="true" />
    </button>}
    </li>;
  })}</ul>;
}

export default function App() {
  const [folder, setFolder] = useState<VaultFolder | null>(null);
  const [files, setFiles] = useState<VaultEntry[]>([]);
  const [folders, setFolders] = useState<string[]>([]);
  const [directory, setDirectory] = useState<string | null>('');
  const [organizeIntent, setOrganizeIntent] = useState<OrganizeIntent | null>(null);
  const [library, setLibrary] = useState(true);
  const [loading, setLoading] = useState(mobileShell);
  const [query, setQuery] = useState('');
  const [searchDisplay, setSearchDisplay] = useState<BookmarkSearchDisplay>({});
  const [catalogId, setCatalogId] = useState<string>();
  const [searchFiles, setSearchFiles] = useState<VaultEntry[]>([]);
  const [changedSearchFiles, setChangedSearchFiles] = useState<string[]>([]);
  const [drafts, setDrafts] = useState<IndexedDraft[]>([]);
  const [searchRefresh, setSearchRefresh] = useState(0);
  const [searchLocation, setSearchLocation] = useState<SearchLocation>();
  const [structuredSource, setStructuredSource] = useState(false);
  const [visualVisited, setVisualVisited] = useState(false);
  const [mode, setMode] = useState<NoteMode>('edit');
  const [heading, setHeading] = useState<string | null>(null);
  const [contentHistory, setContentHistory] = useState(createNavigationHistory<ContentTarget>);
  const [quickFolder, setQuickFolder] = useState<string>();
  const [quickAliases, setQuickAliases] = useState<{ files: readonly VaultEntry[]; index: VaultLinkIndex; values: ReadonlyMap<string, readonly string[]> }>();
  const [dailyOpen, setDailyOpen] = useState(false);
  const [obsidianAppearanceScope, setObsidianAppearanceScope] = useState<string>();
  const [changedDailySettings, setChangedDailySettings] = useState<{ scope: string; value: DailyNoteSettings }>();
  const [graph, setGraph] = useState<{ focus?: string; bookmark?: Extract<BookmarkTarget, { kind: 'graph' }> } | null>(null);
  const [indexed, setIndexed] = useState<{ index: VaultLinkIndex; snapshot: VaultLinks }>();
  const [findingLinks, setFindingLinks] = useState(true);
  const [newNote, setNewNote] = useState<{
    from: string;
    title: string;
    content?: string;
    type?: NewFileType;
    baseCard?: { folderId: string; seed: BaseCardSeed };
  } | null>(null);
  const [attachment, setAttachment] = useState<{ path: string; anchor: string | null } | null>(null);
  const [openingAttachment, setOpeningAttachment] = useState(false);
  const [syncOpen, setSyncOpen] = useState(false);
  const [bookmarks, setBookmarks] = useState<{ scope: string; seed?: BookmarkTarget }>();
  const [trashOpen, setTrashOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [shareCaptureId, setShareCaptureId] = useState<string>();
  const [recordingNote, setRecordingNote] = useState<{ folderId: string; path: string }>();
  const [aiSession, setAiSession] = useState<{ intent: AiIntent; directory: string; reviewingSource: boolean }>();
  const [classification, setClassification] = useState<{ path?: string }>();
  const [transcription, setTranscription] = useState<{ path: string; notePath?: string }>();
  const [visibleLimit, setVisibleLimit] = useState(80);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const source = useRef<SourceControls>(null);
  const richEditor = useRef<RichMarkdownControls>(null);
  const latexPreview = useRef<LatexPreviewControls | null>(null);
  const latexSourceLine = useRef(1);
  const revealLatexPreview = useCallback((line: number) => {
    latexSourceLine.current = line;
    latexPreview.current?.revealLine(line);
  }, []);
  const attachLatexPreview = useCallback((controls: LatexPreviewControls | null) => {
    latexPreview.current = controls;
    controls?.revealLine(latexSourceLine.current);
  }, []);
  const frame = useRef<HTMLDivElement>(null);
  const listRequest = useRef(0);
  const activeFolder = useRef<string>();
  const pendingLink = useRef<AbortController>();
  const pendingNavigation = useRef<AbortController>();
  const attachmentLease = useRef<() => void>();
  const navigation = useRef(0);
  const savedSearchPaths = useRef(new Set<string>());
  const folderId = folder?.id;
  const dailySettings = useMemo(() => folderId === undefined ? DEFAULT_DAILY_NOTE_SETTINGS
    : changedDailySettings?.scope === folderId ? changedDailySettings.value : readDailyNoteSettings(folderId), [changedDailySettings, folderId]);
  const linkIndex = useMemo(() => folderId ? new VaultLinkIndex(folderId) : null, [folderId]);
  const organizer = useOrganizer(folderId, linkIndex);
  const shareInbox = useShareInbox();
  useClassificationSchedule(folderId, Boolean(mobileShell && folderId && folderId === catalogId && library && !loading && !syncOpen
    && !newNote && !graph && quickFolder === undefined && !dailyOpen && !bookmarks && !organizeIntent && !trashOpen
    && !shareOpen && !aiSession && !classification && !transcription && !organizer.busy), files, folders);
  const searchText = query.trim();
  const search = useVaultSearch(folderId === catalogId ? folderId : undefined, searchFiles, drafts, searchText, visibleLimit,
    searchRefresh, changedSearchFiles, mobileSearchTransport, searchDisplay);

  const trackSaved = useCallback((path: string, size: number) => {
    linkIndex?.invalidate(path);
    savedSearchPaths.current.add(path);
    setFiles((previous) => {
      const sameFile = previous.find((entry) => entry.path === path);
      return [
        { ...sameFile, path, size, modified: Math.max(Date.now(), 1 + (sameFile?.modified ?? 0)) },
        ...previous.filter((entry) => entry.path !== path),
      ].sort(compareEntries);
    });
  }, [linkIndex]);
  const editor = useNote(trackSaved);
  const { note, saving, busy, open: openDocument, finish: finishNote, save: saveNote } = editor;
  const flushActiveEditor = useCallback(() => {
    if ((richEditor.current?.flush() ?? source.current?.flush() ?? true)) return true;
    setNotice('请先确认当前编辑。');
    return false;
  }, []);
  const finishDocument = useCallback(async () => flushActiveEditor() && await finishNote(), [finishNote, flushActiveEditor]);
  const saveDocument = useCallback(async () => flushActiveEditor() && await saveNote(), [flushActiveEditor, saveNote]);
  const openNote = useRef(note);
  openNote.current = note;
  const previewVisible = !library && !graph && !attachment && Boolean(note && (mode === 'preview' || isCanvasFile(note.path)));
  const visibleQuickNote = !library && !graph && !attachment && note?.folderId === folderId && note && isMarkdown(note.path) ? note.path : undefined;
  const recentQuickNotes = useRecentQuickNotes(folderId, visibleQuickNote);
  const quickOpen = quickFolder !== undefined;
  const currentQuickAliases = quickAliases?.files === files && quickAliases.index === linkIndex ? quickAliases.values : undefined;
  const quickNotes = useMemo<QuickNoteCandidate[]>(() => quickOpen ? files.flatMap(({ path, modified }) => isMarkdown(path)
    ? [{ id: path, path, modifiedAt: modified, aliases: currentQuickAliases?.get(path) }] : []) : [], [currentQuickAliases, files, quickOpen]);
  const snapshot = indexed?.index === linkIndex ? indexed.snapshot : undefined;
  const viewingLinks = Boolean(graph || (!library && mode === 'links'));
  const paths = useMemo(() => files.map(({ path }) => path), [files]);
  const markdownPaths = useMemo(() => paths.filter(isMarkdown), [paths]);
  const findFile = useMemo(() => createVaultFileResolver(paths), [paths]);
  const attachmentPaths = useMemo(() => paths.filter((path) => attachmentMimeType(path)), [paths]);
  const structuredPaths = useMemo(() => paths.filter((path) => isCanvasFile(path) || isBaseFile(path)), [paths]);

  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    const fit = () => {
      frame.current?.style.setProperty('--visible-height', `${viewport.height}px`);
      frame.current?.style.setProperty('--visible-top', `${viewport.offsetTop}px`);
    };
    fit();
    viewport.addEventListener('resize', fit);
    viewport.addEventListener('scroll', fit);
    return () => {
      viewport.removeEventListener('resize', fit);
      viewport.removeEventListener('scroll', fit);
    };
  }, []);

  const load = useCallback(async (value: VaultFolder | null, verify = false) => {
    if (value?.id !== activeFolder.current) return undefined;
    const request = ++listRequest.current;
    setLoading(true);
    setError('');
    try {
      const catalog = value ? await mobileVault.list({ folderId: value.id }) : { files: [], folders: [] };
      const { files: entries } = catalog;
      const known = new Set(entries.map(({ path }) => path));
      const recovered = value ? await listDrafts(value.id).catch(() => []) : [];
      const missing = recovered.filter(({ path }) => !known.has(path)).map(({ path }) => ({ path, size: 0, modified: 0 }));
      if (request !== listRequest.current || value?.id !== activeFolder.current) return undefined;
      setFolder(value);
      const nextFolders = [...catalog.folders].sort((left, right) => left.localeCompare(right, 'zh-CN'));
      const folderPaths = new Set(nextFolders);
      setFolders((previous) => keepEqual(previous, nextFolders, (left, right) => left === right));
      setDirectory((previous) => {
        let parent = previous;
        while (parent && !folderPaths.has(parent)) parent = folderName(parent);
        return parent;
      });
      const sorted = [...entries, ...missing].sort(compareEntries);
      setFiles((previous) => keepEqual(previous, sorted, sameEntry));
      setSearchFiles((previous) => keepEqual(previous, sorted, sameEntry));
      setDrafts((previous) => keepEqual(previous, recovered.map(({ path, content }) => ({ path, content })), sameDraft));
      if (savedSearchPaths.current.size > 0) {
        setChangedSearchFiles([...savedSearchPaths.current]);
        savedSearchPaths.current.clear();
      }
      setCatalogId(value?.id);
      if (verify) setSearchRefresh((current) => current + 1);
      return catalog;
    } catch (failure) {
      if (request === listRequest.current && value?.id === activeFolder.current) {
        setFolder(value);
        setError(messageOf(failure));
      }
      return undefined;
    } finally {
      if (request === listRequest.current && value?.id === activeFolder.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!mobileShell) return;
    void mobileVault.currentFolder().then(({ folder: stored }) => {
      activeFolder.current = stored?.id;
      return load(stored);
    }).catch((failure: unknown) => {
      setError(messageOf(failure));
      setLoading(false);
    });
  }, [load]);

  useEffect(() => {
    const resume = () => { if (folder && (library || graph || previewVisible) && document.visibilityState === 'visible') void load(folder); };
    document.addEventListener('visibilitychange', resume);
    return () => document.removeEventListener('visibilitychange', resume);
  }, [folder, graph, library, load, previewVisible]);

  useEffect(() => {
    if (folder && previewVisible && savedSearchPaths.current.size > 0) void load(folder);
  }, [files, folder, load, previewVisible]);

  useEffect(() => {
    if (!linkIndex || !viewingLinks) return;
    const controller = new AbortController();
    setFindingLinks(true);
    void linkIndex.update(files, controller.signal).then((next) => {
      if (controller.signal.aborted) return;
      setIndexed({ index: linkIndex, snapshot: next });
      setFindingLinks(false);
    }).catch((failure: unknown) => {
      if (controller.signal.aborted) return;
      setError(messageOf(failure));
      setFindingLinks(false);
    });
    return () => controller.abort();
  }, [files, linkIndex, viewingLinks]);

  useEffect(() => {
    if (!quickOpen || !linkIndex || currentQuickAliases) return;
    const controller = new AbortController();
    void linkIndex.readNoteAliases(files, controller.signal).then((values) => {
      if (!controller.signal.aborted) setQuickAliases({ files, index: linkIndex, values });
    }).catch(() => {
      if (!controller.signal.aborted) setQuickAliases({ files, index: linkIndex, values: new Map() });
    });
    return () => controller.abort();
  }, [currentQuickAliases, files, linkIndex, quickOpen]);

  useEffect(() => () => pendingLink.current?.abort(), [linkIndex, note?.id]);
  useEffect(() => () => {
    pendingNavigation.current?.abort();
    attachmentLease.current?.();
  }, []);

  const dismissAttachment = useCallback(() => {
    attachmentLease.current?.();
    attachmentLease.current = undefined;
    setAttachment(null);
  }, []);

  async function chooseFolder() {
    if (organizer.busy) return;
    pendingLink.current?.abort();
    pendingNavigation.current?.abort();
    if (!await finishDocument()) return;
    setError('');
    setNotice('');
    try {
      const picked = (await mobileVault.selectFolder()).folder;
      if (!picked) return;
      activeFolder.current = picked.id;
      setQuickFolder(undefined);
      setDailyOpen(false);
      setClassification(undefined);
      if (picked.id !== folder?.id) {
        pendingLink.current?.abort();
        pendingNavigation.current?.abort();
        setContentHistory(createNavigationHistory<ContentTarget>());
        setQuickAliases(undefined);
        editor.forget();
        setAiSession(undefined);
        setTranscription(undefined);
        setSyncOpen(false);
        setIndexed(undefined);
        setCatalogId(undefined);
        setDrafts([]);
        setChangedSearchFiles([]);
        savedSearchPaths.current.clear();
        setFolder(picked);
        setFiles([]);
        setFolders([]);
        setDirectory('');
      }
      setQuery('');
      setSearchDisplay({});
      setVisibleLimit(80);
      setGraph(null);
      dismissAttachment();
      setLibrary(true);
      await load(picked);
    } catch (failure) {
      setError(messageOf(failure));
    }
  }

  const navigateTo = useCallback(async (target: ContentTarget, action: 'record' | 'reload' | number = 'record'): Promise<boolean> => {
    if (!folder || activeFolder.current !== folder.id || !flushActiveEditor()) return false;
    navigation.current += 1;
    pendingLink.current?.abort();
    pendingNavigation.current?.abort();
    const controller = new AbortController();
    pendingNavigation.current = controller;
    const { signal } = controller;
    const isCurrent = () => !signal.aborted && activeFolder.current === folder.id;
    const { path, view, anchor, location } = target;
    setError('');
    setNotice('');
    if (attachmentMimeType(path)) {
      setOpeningAttachment(true);
      const endOpening = () => setOpeningAttachment(false);
      signal.addEventListener('abort', endOpening, { once: true });
      try {
        if (!await finishDocument() || !isCurrent()) return false;
        const lease = retainAttachment(folder.id, path);
        signal.addEventListener('abort', lease.release, { once: true });
        try {
          await lease.ready;
          if (!isCurrent()) return false;
          attachmentLease.current?.();
          attachmentLease.current = lease.release;
          setAttachment({ path, anchor });
        } finally {
          signal.removeEventListener('abort', lease.release);
          if (attachmentLease.current !== lease.release) lease.release();
        }
      } catch (failure) {
        if (isCurrent()) setError(messageOf(failure));
        return false;
      } finally {
        signal.removeEventListener('abort', endOpening);
        if (pendingNavigation.current === controller && isCurrent()) endOpening();
      }
    } else {
      const active = openNote.current;
      const sameVisibleNote = (anchor !== null || typeof action === 'number') && action !== 'reload'
        && !library && !attachment && !graph && active?.folderId === folder.id && active.path === path;
      if ((!sameVisibleNote && !await openDocument(folder, path, signal)) || !isCurrent()) return false;
      if (active?.path !== path) latexSourceLine.current = 1;
      setGraph(null);
      dismissAttachment();
      setMode(view);
      setHeading(anchor);
      setSearchLocation(location);
      setStructuredSource(target.structuredSource);
      if (!sameVisibleNote || !target.structuredSource) setVisualVisited(!target.structuredSource);
      setLibrary(false);
    }
    if (action !== 'reload') setContentHistory((current) => {
      if (typeof action === 'number') return goToNavigationStep(current, action);
      const next = recordNavigation(current, target, sameContentLocation);
      return next === current ? replaceCurrentNavigation(current, target) : next;
    });
    return true;
  }, [attachment, dismissAttachment, finishDocument, flushActiveEditor, folder, graph, library, openDocument]);

  const show = useCallback((path: string, view: NoteMode = 'edit', anchor: string | null = null, location?: SearchLocation) => {
    if (attachmentMimeType(path)) return navigateTo({ path, view: 'preview', anchor, structuredSource: false });
    const openSource = Boolean(location && (isCanvasFile(path) || isBaseFile(path)));
    return navigateTo({ path, view, anchor, location, structuredSource: openSource });
  }, [navigateTo]);

  const openFromView = useCallback((path: string, anchor?: string | null) => {
    void show(path, anchor ? 'preview' : 'edit', anchor ?? null);
  }, [show]);

  const openSearchHit = useCallback((path: string, location?: SearchLocation) => { void show(path, 'edit', null, location); }, [show]);

  const openExternal = useCallback((url: string) => {
    void mobileVault.openExternal({ url }).catch((failure: unknown) => setError(messageOf(failure)));
  }, []);

  const saveFromView = useCallback(() => { void saveDocument(); }, [saveDocument]);

  const openReference = useCallback(async (origin: string, target: string, anchor: string | null) => {
    pendingLink.current?.abort();
    pendingNavigation.current?.abort();
    const controller = new AbortController();
    pendingLink.current = controller;
    let entry = findFile(target, origin);
    if (!entry && linkIndex && target && !target.includes('/')) {
      try {
        const links = await linkIndex.update(files, controller.signal);
        entry = links.resolve(target, origin);
      } catch (failure) {
        if (!controller.signal.aborted) setError(messageOf(failure));
      }
    }
    if (controller.signal.aborted) return;
    if (!entry) { setNotice(`找不到「${target}」对应的文件`); return; }
    await show(entry, 'preview', anchor);
  }, [files, findFile, linkIndex, show]);

  const closeGraph = () => {
    pendingLink.current?.abort();
    pendingNavigation.current?.abort();
    setGraph(null);
  };

  const currentNoteTarget = note ? { path: note.path, view: mode, anchor: heading, location: searchLocation, structuredSource } : null;

  function closeAttachment() {
    navigation.current += 1;
    pendingLink.current?.abort();
    pendingNavigation.current?.abort();
    dismissAttachment();
    setError('');
    if (!library && !graph && currentNoteTarget) {
      setContentHistory((current) => {
        const matches = (entry: ContentTarget) => sameContentLocation(entry, currentNoteTarget);
        const previous = findNavigationStep(current, -1, matches) ?? findNavigationStep(current, 1, matches);
        return previous ? goToNavigationStep(current, previous.index) : recordNavigation(current, currentNoteTarget, sameContentLocation);
      });
    }
  }

  function changeNoteView(view: NoteMode, sourceView = structuredSource) {
    if (!flushActiveEditor()) return;
    setMode(view);
    setStructuredSource(sourceView);
    if (!sourceView) setVisualVisited(true);
    if (currentNoteTarget) setContentHistory((current) => current.entries[current.index]?.path === currentNoteTarget.path
      ? replaceCurrentNavigation(current, { ...currentNoteTarget, view, structuredSource: sourceView }) : current);
  }

  const refresh = () => {
    linkIndex?.invalidate();
    setQuickAliases(undefined);
    void load(folder, true);
  };

  async function openImportedNote(path: string) {
    if (!folder || activeFolder.current !== folder.id) return;
    linkIndex?.invalidate();
    await load(folder, true);
    if (activeFolder.current === folder.id) await show(path, 'preview');
  }

  async function beforeSharedNoteWrite({ folderId, path }: { folderId: string; path: string }) {
    if (activeFolder.current !== folderId) throw new Error('当前知识库已切换，请切回原知识库后重试。');
    const current = openNote.current;
    if (current?.folderId === folderId && current.path === path) {
      // 第一次可能只等待正在运行的保存，第二次处理排队中的最新编辑。
      if (current.conflict !== undefined || !(await saveDocument()) || !(await saveDocument())) {
        throw new Error('当前笔记还有未保存的编辑，请处理后重试。');
      }
    } else {
      const draft = await readDraft(folderId, path).catch(() => {
        throw new Error('暂时无法核对目标笔记的本机草稿，请稍后重试。');
      });
      if (draft) throw new Error('目标笔记有本机草稿，请打开并保存该笔记后重试。');
    }
  }

  async function dailyDraftPaths(scope: string): Promise<readonly string[]> {
    return (await listDrafts(scope).catch(() => {
      throw new Error('暂时无法核对本机日记草稿，请稍后重试。');
    })).map(({ path }) => path);
  }

  async function openDailyNote(day: string): Promise<void> {
    if (!folder) throw new Error('请先打开知识库。');
    const scope = folder.id;
    const path = await runVaultOperation(scope, async () => {
      const catalog = await mobileVault.list({ folderId: scope });
      const storedPaths = catalog.files.map(({ path }) => path);
      const recovered = await dailyDraftPaths(scope).catch((failure: unknown) => {
        if (planDailyFile(day, dailySettings, storedPaths, catalog.folders).exists) return [];
        throw failure;
      });
      const target = planDailyFile(day, dailySettings, [...storedPaths, ...recovered], catalog.folders);
      if (target.exists) return target.path;
      if (!await finishDocument()) throw new Error('请先处理当前笔记的草稿。');
      const address = { folderId: scope, path: target.path };
      await beforeSharedNoteWrite(address);
      const content = await readDailyContent(mobileVault, scope, day, target.path, dailySettings.template, undefined, dailySettings.locale);
      const directory = folderName(target.path);
      if (!catalog.folders.includes(directory)) await ensureDailyDirectory(mobileVault, scope, directory);
      if (activeFolder.current !== scope) throw new Error('当前知识库已切换，请切回原知识库后重试。');
      const result = await mobileVault.write({ ...address, content, expected: null });
      if (result.outcome === 'saved') trackSaved(target.path, new TextEncoder().encode(content).length);
      else if (!result.current) throw new Error('日记已变化，请刷新知识库后重试。');
      return target.path;
    });
    if (!await show(path)) throw new Error('无法打开日记，请核对文件后重试。');
  }

  function updateDailySettings(options: DailyNoteOptions) {
    if (!folder || folder.id !== activeFolder.current) throw new Error('当前知识库已切换。');
    setChangedDailySettings({ scope: folder.id, value: saveDailyNoteSettings(folder.id, options) });
  }

  async function listObsidianProfiles(): Promise<string[]> {
    const scope = folder?.id;
    if (!scope || scope !== activeFolder.current) throw new Error('当前知识库已切换。');
    const { profiles } = await mobileVault.listObsidianProfiles({ folderId: scope });
    if (scope !== activeFolder.current) throw new Error('当前知识库已切换。');
    return profiles;
  }

  async function readObsidianDailySettings(profile?: string, locale?: DailyNoteOptions['locale']): Promise<DailyNoteOptions> {
    if (!folder || folder.id !== activeFolder.current) throw new Error('当前知识库已切换。');
    const scope = folder.id;
    const [{ text }, { parseObsidianDailyNoteSettings }] = await Promise.all([
      mobileVault.readObsidianDailyNotes({ folderId: scope, ...(profile ? { profile } : {}) }),
      import('@code-reader/vault-views/obsidian-daily-notes'),
    ]);
    if (scope !== activeFolder.current) throw new Error('当前知识库已切换。');
    if (text === null) throw new Error('未找到当前知识库的 Obsidian 日记设置。');
    return parseObsidianDailyNoteSettings(text, markdownPaths, locale);
  }

  async function sharedNoteWritten({ folderId, path }: { folderId: string; path: string }) {
    if (folder?.id !== folderId || activeFolder.current !== folderId) return;
    linkIndex?.invalidate(path);
    savedSearchPaths.current.add(path);
    if (openNote.current?.folderId !== folderId || openNote.current.path !== path) return;
    pendingNavigation.current?.abort();
    editor.forget();
    await openDocument(folder, path);
  }

  async function applyClassificationTags(proposal: ClassificationProposal): Promise<string> {
    if (!folder) throw new Error('请先打开知识库。');
    const scope = folder.id;
    const [{ writeClassificationTags }, { invalidateBaseNote }] = await Promise.all([
      import('./ai/classification'), import('./bases/use-base-rows'),
    ]);
    return runVaultOperation(scope, async () => {
      const address = { folderId: scope, path: proposal.path };
      await beforeSharedNoteWrite(address);
      const { revision, size } = await writeClassificationTags(scope, proposal);
      if (size !== undefined && activeFolder.current === scope) {
        invalidateBaseNote(scope, proposal.path);
        trackSaved(proposal.path, size);
        await sharedNoteWritten(address);
      }
      return revision;
    });
  }

  async function moveClassifiedNote(proposal: ClassificationProposal, directory: string): Promise<void> {
    if (!folder || folder.id !== activeFolder.current) throw new Error('当前知识库已切换。');
    const target = directory ? `${directory}/${fileName(proposal.path)}` : fileName(proposal.path);
    let reason = '无法移动笔记，请检查目标目录和待处理的文件移动。';
    if (target !== proposal.path && !await applyOrganization({
      kind: 'file', path: proposal.path, target, expectedRevision: proposal.revision,
    }, (failure) => { reason = failure; })) throw new Error(reason);
  }

  async function editBaseProperty(edit: BaseNoteEdit): Promise<void> {
    const [{ editBaseNote }, { invalidateBaseNote }] = await Promise.all([
      import('./bases/base-note-write'),
      import('./bases/use-base-rows'),
    ]);
    await runVaultOperation(edit.folderId, async () => {
      await beforeSharedNoteWrite(edit);
      const size = await editBaseNote(mobileVault, edit);
      if (size === null || activeFolder.current !== edit.folderId) return;
      invalidateBaseNote(edit.folderId, edit.path);
      trackSaved(edit.path, size);
      await sharedNoteWritten(edit);
    });
  }

  async function moveBaseFile(path: string, directory: string): Promise<void> {
    if (!folder || folder.id !== activeFolder.current) throw new Error('当前知识库已切换。');
    if (directory && !folders.includes(directory)) throw new Error('目标文件夹已移走、删除或不可访问。');
    const target = directory ? `${directory}/${fileName(path)}` : fileName(path);
    if (target !== path && !await applyOrganization({ kind: 'file', path, target })) {
      throw new Error('文件未能移到目标文件夹，请检查目录后重试。');
    }
  }

  function createBaseCard(origin: string, seed: BaseCardSeed) {
    if (!folder || folder.id !== activeFolder.current) throw new Error('当前知识库已切换。');
    const directory = 'directory' in seed ? seed.directory : folderName(origin);
    if (directory && !folders.includes(directory)) throw new Error('目标文件夹已移走、删除或不可访问。');
    setError('');
    setNewNote({ from: directory ? `${directory}/` : '', title: '', type: 'markdown', baseCard: { folderId: folder.id, seed } });
  }

  const browse = (path: string | null) => {
    navigation.current += 1;
    setDirectory(path);
    setVisibleLimit(80);
  };

  function openOrganizer(intent: OrganizeIntent) {
    organizer.resetError();
    setNotice('');
    setOrganizeIntent(intent);
  }

  async function applyOrganization(command?: OrganizeCommand, onError?: (message: string) => void) {
    if (!folder) return false;
    const startedAt = navigation.current;
    pendingLink.current?.abort();
    pendingNavigation.current?.abort();
    const operation = await organizer.run(command, finishDocument, onError);
    if (activeFolder.current !== folder.id) return false;
    if (!operation) {
      if (command?.kind !== 'directory' && command?.kind !== 'restore') await load(folder);
      return false;
    }
    setOrganizeIntent(null);
    if (operation.kind === 'directory') {
      await load(folder);
      setNotice(`已创建文件夹「${fileName(operation.target)}」`);
      return true;
    }

    linkIndex?.invalidate();
    setQuickAliases(undefined);
    setIndexed(undefined);
    if (operation.kind === 'trash') {
      const affected = (path: string) => operation.itemKind === 'directory' ? isAtOrBelow(path, operation.path) : path === operation.path;
      if (navigation.current === startedAt) {
        if (attachment && affected(attachment.path)) closeAttachment();
        if (note && affected(note.path)) {
          editor.forget();
          setLibrary(true);
        }
      }
      await load(folder);
      setNotice(`「${fileName(operation.path)}」已移至回收站`);
      return true;
    }
    if (operation.kind === 'restore') {
      await load(folder, true);
      setNotice(`已恢复到「${operation.target}」`);
      return true;
    }
    const mapped = (path: string) => pathAfterRelocation(path, operation.path, operation.target, operation.kind === 'folder');
    if (operation.result.rebindPaths) {
      for (const { path } of files) {
        const next = mapped(path);
        if (next !== path) savedSearchPaths.current.add(next);
      }
    }
    for (const path of operation.result.updated) savedSearchPaths.current.add(path);
    const catalog = await load(folder);
    if (activeFolder.current !== folder.id) return false;
    const rebind = operation.result.rebindPaths && catalog
      && !catalog.folders.includes(operation.path) && !catalog.files.some(({ path }) => path === operation.path);
    const nextPath = rebind ? mapped : (path: string) => path;
    if (rebind) migrateReaderPositions(folder.id, mapped);
    let bookmarkWarning = false;
    if (rebind) {
      try { relocateBookmarks(folder.id, mapped); } catch { bookmarkWarning = true; }
      setContentHistory((current) => ({
        ...current,
        entries: current.entries.map((entry) => {
          const path = mapped(entry.path);
          return path === entry.path ? entry : { ...entry, path };
        }),
      }));
    }
    if (navigation.current === startedAt) {
      if (directory !== null && nextPath(directory) !== directory) setDirectory(nextPath(directory));
      if (attachment && nextPath(attachment.path) !== attachment.path) {
        dismissAttachment();
        await navigateTo({ ...attachment, path: nextPath(attachment.path), view: 'preview', structuredSource: false }, 'reload');
      } else if (note && currentNoteTarget && (nextPath(note.path) !== note.path || operation.result.updated.includes(note.path))) {
        editor.forget();
        if (!library) await navigateTo({ ...currentNoteTarget, path: nextPath(note.path) }, 'reload');
      }
    }
    const { updated, pending, skipped } = operation.result;
    const messages = [`${operation.kind === 'folder' ? '文件夹' : '文件'}现在位于「${operation.target}」`];
    if (updated.length) messages.push(`已更新 ${updated.length} 份文件中的引用`);
    if (pending.length) messages.push(`${pending.length} 份引用更新待处理，可在知识库查看`);
    if (skipped.length) messages.push(`${skipped.length} 份文件无法读取，请检查其中的引用`);
    if (bookmarkWarning) messages.push('无法更新本机书签中的路径');
    setNotice(messages.join('。'));
    return true;
  }

  async function openLocalGraph() {
    const request = ++navigation.current;
    pendingLink.current?.abort();
    pendingNavigation.current?.abort();
    if (note && await finishDocument() && request === navigation.current && activeFolder.current === note.folderId) {
      setGraph({ focus: note.path });
    }
  }

  async function returnToLibrary() {
    const request = ++navigation.current;
    pendingLink.current?.abort();
    pendingNavigation.current?.abort();
    if (await finishDocument() && request === navigation.current && activeFolder.current === folder?.id) {
      setLibrary(true);
      void load(folder);
    }
  }

  async function createNote(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!folder || !newNote) return;
    const type = newNote.type ?? 'markdown';
    const card = newNote.baseCard;
    if (card && card.folderId !== folder.id) { setError('当前知识库已切换。'); return; }
    const path = titleAsPath(newNote.title, newNote.from, fileTypes[type].extension);
    if (!path) { setError('请输入有效的文件名'); return; }
    setError('');
    try {
      const create = () => writeNewDocument(path, async () => {
        const content = newNote.content ?? await initialDocument(type);
        if (!card) return content;
        await beforeSharedNoteWrite({ folderId: folder.id, path });
        const { seed } = card;
        if ('directory' in seed || seed.value === undefined) return content;
        const { property, value } = seed;
        const { writeBaseProperty } = await import('@code-reader/vault-views/base-properties');
        return writeBaseProperty(content, property, value);
      });
      if (await (card ? runVaultOperation(folder.id, create) : create())) {
        setNewNote(null);
        await show(path);
      }
    } catch (failure) {
      setError(messageOf(failure));
    }
  }

  async function writeNewDocument(path: string, initialContent: () => string | Promise<string>): Promise<boolean> {
    if (!folder || activeFolder.current !== folder.id || !await finishDocument()) return false;
    const content = await initialContent();
    if (activeFolder.current !== folder.id) return false;
    const result = await mobileVault.write({ folderId: folder.id, path, content, expected: null });
    if (activeFolder.current !== folder.id) return false;
    if (result.outcome === 'conflict') throw new Error('该目录已有同名文件');
    trackSaved(path, new TextEncoder().encode(content).length);
    return true;
  }

  async function createQuickNote(filename: string): Promise<boolean> {
    if (quickFolder === undefined) return false;
    const path = isMarkdown(filename) ? directoryPath(quickFolder, filename) : undefined;
    if (!path) throw new Error('请输入有效的文件名');
    return await writeNewDocument(path, () => '') && show(path);
  }

  function excerpt(text: string, location: string) {
    if (!attachment || !text.trim()) return;
    setError('');
    const filename = fileName(attachment.path);
    const stem = filename.slice(0, filename.lastIndexOf('.')).replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').trim();
    setNewNote({ from: attachment.path, title: `${[...stem].slice(0, 36).join('')} 摘录`, content: makeExcerpt(attachment.path, text, location) });
  }

  const entriesByPath = useMemo(() => new Map(files.map((entry) => [entry.path, entry])), [files]);
  const bookmarkPaths = useMemo(() => files.map(({ path }) => path), [files]);

  function bindBookmark(target: BookmarkTarget): BookmarkTarget {
    if (target.kind === 'file' && !entriesByPath.has(target.value)) throw new Error('该文件当前不在知识库中');
    if (target.kind === 'folder' && target.value && !folders.includes(target.value)) throw new Error('该目录当前不在知识库中');
    return target;
  }

  function showBookmarks() {
    if (!folder) return;
    let seed: BookmarkTarget | undefined;
    if (attachment) seed = { kind: 'file', value: attachment.path, anchor: attachment.anchor ?? undefined };
    else if (graph && !graph.focus) seed = graph.bookmark ?? { kind: 'graph', value: '' };
    else if (!library && note) seed = { kind: 'file', value: note.path, anchor: heading ?? undefined };
    else if (query.trim()) seed = { kind: 'search', value: query.trim(), display: searchDisplay };
    else if (directory) seed = { kind: 'folder', value: directory };
    setBookmarks({ scope: folder.id, seed });
  }

  async function openBookmark(target: BookmarkTarget): Promise<boolean> {
    const linked = bindBookmark(target);
    if (linked.kind === 'web') {
      await mobileVault.openExternal({ url: linked.value });
      return true;
    }
    if (linked.kind === 'file') {
      return show(linked.value, linked.anchor ? 'preview' : 'edit', linked.anchor ?? null);
    }
    const request = ++navigation.current;
    pendingLink.current?.abort();
    pendingNavigation.current?.abort();
    if (!await finishDocument() || request !== navigation.current || activeFolder.current !== folder?.id) return false;
    dismissAttachment();
    setLibrary(true);
    setGraph(linked.kind === 'graph' ? { bookmark: linked } : null);
    setQuery(linked.kind === 'search' ? linked.value : '');
    setSearchDisplay(linked.kind === 'search' ? linked.display ?? {} : {});
    if (linked.kind === 'folder') browse(linked.value);
    return true;
  }

  async function readObsidianWorkspaceBookmarks(profile?: string) {
    const scope = folder?.id;
    if (!scope || activeFolder.current !== scope) throw new Error('知识库已切换。');
    const [{ text }, { parseQuery }] = await Promise.all([
      mobileVault.readObsidianBookmarks({ folderId: scope, ...(profile ? { profile } : {}) }), import('@code-reader/vault-search/query'),
    ]);
    if (activeFolder.current !== scope) throw new Error('知识库已切换。');
    if (text === null) throw new Error('未找到当前知识库的 Obsidian 书签。');
    return mapObsidianBookmarkTargets(parseObsidianBookmarks(text, parseQuery), {
      file: createObsidianBookmarkPathResolver(bookmarkPaths),
      folder: createObsidianBookmarkPathResolver(['', ...folders]),
    });
  }

  async function importObsidianWorkspaceBookmarks(entries: readonly BookmarkDraft[]) {
    const scope = folder?.id;
    if (!scope || activeFolder.current !== scope) throw new Error('知识库已切换，请回到原知识库导入书签。');
    return mergeObsidianBookmarks(scope, entries);
  }

  const directoryFiles = useMemo(() => directory === null ? files : files.filter(({ path }) => folderName(path) === directory), [files, directory]);
  const matches: NoteMatch[] = searchText ? search.hits.flatMap(({ path, location, excerpt }) => {
    const entry = entriesByPath.get(path);
    return entry ? [{ entry, location, excerpt: searchDisplay.collapsed ? undefined : excerpt }] : [];
  }) : directoryFiles.slice(0, visibleLimit).map((entry) => ({ entry }));
  const indexing = search.progress && search.progress.completed < search.progress.total;
  const matchCount = searchText ? search.total : directoryFiles.length;
  const markdownMode = Boolean(note && isMarkdown(note.path));
  const latexMode = Boolean(note && isLatex(note.path));
  const canvasMode = Boolean(note && isCanvasFile(note.path));
  const baseMode = Boolean(note && isBaseFile(note.path));
  const hasStructuredView = canvasMode || baseMode;
  const backlinkPaths = snapshot?.incoming.get(note?.path ?? '');
  const backlinks = useMemo(() => {
    if (!backlinkPaths?.length) return [];
    const sources = new Set(backlinkPaths);
    return files.filter(({ path }) => sources.has(path));
  }, [backlinkPaths, files]);
  const status = saving ? '正在保存' : note?.conflict !== undefined ? '原文件已变化' : note?.saved !== note?.text ? '等待保存' : '已保存';
  const canVisit = (target: ContentTarget) => entriesByPath.has(target.path);
  const previousContent = findNavigationStep(contentHistory, -1, canVisit);
  const nextContent = findNavigationStep(contentHistory, 1, canVisit);
  const historyBusy = busy || openingAttachment || organizer.busy;
  const historyVisible = Boolean(attachment || (!library && !graph && note));
  const quickVisible = Boolean(folder && !attachment && !graph && (library || note));
  return <QueryPreviewContext.Provider value={folderId && folderId === catalogId ? {
    subscribe: search.subscribe, open: openSearchHit, progress: search.progress, error: search.serviceError,
  } : null}><div ref={frame} className={styles.app}>
    <header className={styles.header}>
      {attachment ? <>
        <button className={styles.iconButton} type="button" aria-label="关闭附件阅读" onClick={closeAttachment}><ArrowLeft size={22} /></button>
        <div className={styles.heading}><span>{folderName(attachment.path) || folder?.name || '知识库'}</span><h1>{fileName(attachment.path)}</h1></div>
        <button className={styles.iconButton} type="button" aria-label={`整理 ${attachment.path}`} disabled={organizer.busy}
          onClick={() => openOrganizer({ kind: 'file', path: attachment.path })}><Ellipsis size={20} /></button>
      </> : graph ? <>
        <button className={styles.iconButton} type="button" aria-label="关闭图谱" onClick={closeGraph}><ArrowLeft size={22} /></button>
        <div className={styles.heading}><span>{graph.focus ? noteTitle(graph.focus) : folder?.name}</span><h1>{graph.focus ? '局部图谱' : '知识库图谱'}</h1></div>
        <button className={styles.iconButton} type="button" aria-label="刷新图谱" disabled={loading} onClick={refresh}><RefreshCw size={20} /></button>
      </> : library ? <>
        <span className={styles.appMark}><BookOpen size={23} /></span>
        <div className={styles.heading}><span>Code Reader</span><h1>知识库</h1></div>
        {folder && <button className={styles.iconButton} type="button" aria-label="打开知识库图谱" onClick={() => {
          navigation.current += 1;
          pendingLink.current?.abort();
          pendingNavigation.current?.abort();
          setGraph({});
        }}><Network size={20} /></button>}
        {folder && <button className={styles.iconButton} type="button" aria-label="知识库同步" onClick={() => setSyncOpen(true)}><Smartphone size={20} /></button>}
        {folder && <button className={styles.iconButton} type="button" aria-label="刷新文件" disabled={loading} onClick={refresh}><RefreshCw size={20} /></button>}
      </> : <>
        <button className={styles.iconButton} type="button" aria-label="返回知识库" onClick={() => void returnToLibrary()}><ArrowLeft size={22} /></button>
        <div className={styles.heading}><span>{folderName(note?.path ?? '') || folder?.name || '知识库'}</span><h1>{note ? noteTitle(note.path) : '笔记'}</h1></div>
        {note && <button className={styles.iconButton} type="button" aria-label="打开局部图谱" disabled={busy} onClick={() => void openLocalGraph()}><Network size={20} /></button>}
        {note && <button className={styles.iconButton} type="button" aria-label={`整理 ${note.path}`} disabled={organizer.busy || busy}
          onClick={() => openOrganizer({ kind: 'file', path: note.path })}><Ellipsis size={20} /></button>}
        <button className={styles.iconButton} type="button" aria-label="保存笔记" disabled={!note || saving || note.conflict !== undefined} onClick={saveFromView}><Save size={21} /></button>
      </>}
      {folder && <button className={styles.iconButton} type="button" aria-label="知识库书签" disabled={organizer.busy} onClick={showBookmarks}>
        <Bookmark size={20} />
      </button>}
    </header>

    {(historyVisible || quickVisible) && <div className={styles.workspaceActions}>
      {historyVisible && <nav className={styles.navigationHistory} aria-label="文件导航历史">
        <button className={styles.secondary} type="button" aria-label="后退" disabled={!previousContent || historyBusy}
          onClick={() => { if (previousContent) void navigateTo(previousContent.entry, previousContent.index); }}>
          <ArrowLeft size={17} aria-hidden="true" />后退
        </button>
        <button className={styles.secondary} type="button" aria-label="前进" disabled={!nextContent || historyBusy}
          onClick={() => { if (nextContent) void navigateTo(nextContent.entry, nextContent.index); }}>
          前进<ArrowRight size={17} aria-hidden="true" />
        </button>
      </nav>}
      {quickVisible && <button className={styles.secondary} type="button" aria-haspopup="dialog"
        disabled={historyBusy || folderId !== catalogId}
        onClick={() => setQuickFolder(!library && note ? folderName(note.path) : directory ?? '')}>
        <FileSearch size={17} aria-hidden="true" />快速切换笔记
      </button>}
      {quickVisible && library && <button className={styles.secondary} type="button" aria-haspopup="dialog"
        disabled={historyBusy || folderId !== catalogId} onClick={() => setDailyOpen(true)}>
        <CalendarDays size={17} aria-hidden="true" />日记
      </button>}
      {quickVisible && library && mobileShell && typeof mobileVault.readObsidianAppearance === 'function' && <button className={styles.secondary} type="button"
        aria-haspopup="dialog" disabled={historyBusy || folderId !== catalogId} onClick={() => setObsidianAppearanceScope(folderId)}>
        迁移 Obsidian 外观
      </button>}
    </div>}

    <RecordingControl
      available={(library || Boolean(note && isMarkdown(note.path))) &&
        !attachment && !graph && !shareOpen && !aiSession && !newNote && !organizeIntent && !trashOpen && !syncOpen && !quickOpen && !dailyOpen}
      disabled={organizer.busy} onInboxChanged={shareInbox.refresh} onCapture={(id) => {
        setError('');
        setShareCaptureId(id);
        setRecordingNote(!library && note && isMarkdown(note.path) ? { folderId: note.folderId, path: note.path } : undefined);
        setShareOpen(true);
        void shareInbox.refresh();
      }} />
    {(error || editor.error || editor.draftError || notice) && <div role="status" className={styles.banner}>{error || editor.error || editor.draftError || notice}</div>}
    {aiSession?.reviewingSource && <div className={styles.aiReturn}>
      <button type="button" className={styles.secondary} disabled={busy} onClick={() => setAiSession({ ...aiSession, reviewingSource: false })}>
        <Sparkles size={16} aria-hidden="true" />返回 AI 结果
      </button>
    </div>}

    {graph && !attachment && <Suspense fallback={<p className={styles.empty}>正在打开图谱</p>}>
      <MobileGraph focus={graph.focus} snapshot={snapshot} loading={loading || findingLinks}
        bookmark={graph.bookmark} queryCount={files.length} subscribe={folderId === catalogId ? search.subscribe : undefined}
        open={(path) => { if (path === graph.focus) closeGraph(); else void show(path, 'preview'); }} />
    </Suspense>}

    {attachment && folder ? <main className={styles.editorArea}>
      <Suspense fallback={<p className={styles.empty}>正在打开附件</p>}>
        <AttachmentReader key={JSON.stringify(attachment)} folderId={folder.id} path={attachment.path} anchor={attachment.anchor} excerpt={excerpt}
          onTranscribe={mobileShell ? (path) => setTranscription({ path }) : undefined} />
      </Suspense>
    </main> : library ? <main className={styles.library} hidden={Boolean(graph)}>
      {mobileShell && <div className={styles.libraryActions}>
        <ShareInboxButton count={shareInbox.items.length} disabled={organizer.busy} open={() => {
          setError('');
          setShareCaptureId(undefined);
          setRecordingNote(undefined);
          setShareOpen(true);
          void shareInbox.refresh();
        }} />
        {folder && !aiSession && <button type="button" className={styles.secondary} disabled={organizer.busy || folder.id !== catalogId}
          onClick={() => setAiSession({ intent: { kind: 'ask' }, directory: directory ?? '', reviewingSource: false })}>
          <MessageCircleQuestion size={18} aria-hidden="true" />问知识库
        </button>}
        {folder && <button type="button" className={styles.secondary} disabled={organizer.busy || folder.id !== catalogId || Boolean(aiSession)}
          onClick={() => setClassification({})}><Tags size={18} aria-hidden="true" />AI 整理</button>}
      </div>}
      {folder ? <>
        <div className={styles.folderBar}>
          <button className={styles.folderButton} type="button" onClick={() => void chooseFolder()} aria-label="更换知识库文件夹" disabled={organizer.busy}>
            <FolderOpen size={18} /> <span>{folder.name}</span>
          </button>
          <div className={styles.folderActions}>
            <button className={styles.iconButton} type="button" aria-label="打开回收站" title="回收站" disabled={organizer.busy}
              onClick={() => { organizer.resetError(); setTrashOpen(true); }}><Trash2 size={19} /></button>
            <button className={styles.iconButton} type="button" aria-label="新建文件夹" disabled={organizer.busy}
              onClick={() => openOrganizer({ kind: 'directory', parent: directory ?? '' })}><FolderPlus size={19} /></button>
            <button className={styles.primary} type="button" onClick={() => setNewNote({ from: directory ? `${directory}/` : '', title: '' })}><Plus size={17} /> 新建</button>
          </div>
        </div>
        <label className={styles.search}><Search size={19} /><input type="search" aria-label="搜索笔记" placeholder="搜索文件名、路径或正文" value={query}
          onChange={(event) => { setQuery(event.currentTarget.value); setVisibleLimit(80); }} /></label>
        <details className={styles.searchHelp}><summary>搜索语法</summary>
          <p>用空格查找多个词，用双引号查找短语。支持 <code>file:</code>、<code>path:</code>、<code>content:</code>、<code>OR</code> 和前置 <code>-</code>。</p>
          <p>用 <code>tag:#项目</code> 查找标签及子标签，用 <code>[状态:进行中]</code> 或 <code>[分值:&gt;=80]</code> 查询文档属性。</p>
          <p>用 <code>line:</code>、<code>block:</code>、<code>section:</code> 限定同一行、块或章节，用 <code>task:</code>、<code>task-todo:</code>、<code>task-done:</code> 查找任务。</p>
          <p><code>tag:#项目 [状态:进行中] block:(预算 OR 报价) -草稿</code></p>
          <p>用 <code>content:/待办[0-9]+/i</code> 搜索正则表达式。把查询写进 <code>query</code> 代码块可在笔记预览中显示结果。</p>
        </details>
        {organizer.job && <section className={organizeStyles.pending} aria-label="待处理的文件移动">
          <p>{organizer.job.phase === 'moved' ? '待更新引用' : '待确认移动'} · {organizer.job.target}</p>
          {organizer.job.patches.length > 0 && <ul>{organizer.job.patches.map(({ path }) => <li key={path}>
            <button type="button" className={organizeStyles.pendingLink} disabled={organizer.busy} onClick={() => void show(path)}>{path}</button>
          </li>)}</ul>}
          {organizer.job.phase === 'moved' && <p>如果引用文件已被修改，可打开上面的文件手动核对链接。</p>}
          {!organizeIntent && organizer.error && <p className={styles.formError} role="alert">{organizer.error}</p>}
          <div className={organizeStyles.modes}>
            <button className={styles.secondary} type="button" disabled={organizer.busy} onClick={() => void applyOrganization()}>重试</button>
            <button className={styles.secondary} type="button" disabled={organizer.busy} onClick={() => void organizer.discard()}>清除待处理记录</button>
          </div>
        </section>}
        {!searchText && <FolderBrowser current={directory} folders={folders} browse={browse} busy={organizer.busy}
          organize={(path) => openOrganizer({ kind: 'folder', path })} />}
        <div className={styles.listHeader}><h2>{searchText ? '搜索结果' : '文件'}</h2>
          <span role="status">{search.pending ? '正在搜索' : `${matchCount} 项`}{indexing && ` · 已索引 ${search.progress!.completed}/${search.progress!.total}`}</span>
        </div>
        {searchText && <BookmarkSearchControls className={styles.searchHelp} display={searchDisplay} update={(next) => {
          setSearchDisplay(next); setVisibleLimit(80);
        }} />}
        {searchText && search.error && <p className={styles.searchStatus} role="status">{search.error}</p>}
        {searchText && search.progress && !search.progress.persistent && <p className={styles.searchStatus}>本机索引暂时无法持久保存</p>}
        {searchText && Boolean(search.progress?.unreadable) && <p className={styles.searchStatus}>{search.progress?.unreadable} 个原文件的正文暂时无法读取</p>}
        {loading && !files.length ? <p className={styles.empty}>正在读取文件夹</p> : null}
        {!search.pending && !loading && !indexing && !matches.length && !(searchText && search.error) ? <p className={styles.empty}>{searchText ? '没有匹配的文件' : '这个文件夹还没有笔记'}</p> : null}
        <NoteRows matches={matches} open={openSearchHit} organize={(path) => openOrganizer({ kind: 'file', path })} />
        {matchCount > visibleLimit && <button className={styles.more} type="button" onClick={() => setVisibleLimit(visibleLimit + 80)}>显示更多</button>}
      </> : <section className={styles.start}>
        <div className={styles.startMark}><FolderOpen size={36} strokeWidth={1.45} /></div>
        <h2>{loading ? '正在打开知识库' : '打开文件夹知识库'}</h2>
        {!loading && <><p>选择已有的笔记目录，也可以从空文件夹开始。编辑会保存到原文件。</p>
          <button className={styles.primary} type="button" disabled={!mobileShell} onClick={() => void chooseFolder()}><FolderOpen size={18} /> 选择文件夹</button>
          {!mobileShell && <p>请在 iOS 或 Android 应用中打开。</p>}</>}
      </section>}
    </main> : note && <>
      {hasStructuredView ? <nav className={styles.tabs} aria-label="文件视图" hidden={Boolean(graph)}>
        <button type="button" aria-pressed={!structuredSource} onClick={() => changeNoteView(mode, false)}>{canvasMode ? '画布' : 'Base'}</button>
        <button type="button" aria-pressed={structuredSource} onClick={() => changeNoteView(mode, true)}>源码</button>
      </nav> : <nav className={styles.tabs} aria-label="笔记模式" hidden={Boolean(graph)}>
        <button type="button" aria-pressed={mode === 'edit'} onClick={() => changeNoteView('edit')}>{latexMode || markdownMode ? '源码' : '编辑'}</button>
        {latexMode && <><button type="button" aria-pressed={mode === 'preview'} onClick={() => changeNoteView('preview')}>预览</button>
          <button type="button" aria-pressed={mode === 'split'} onClick={() => changeNoteView('split')}>分栏</button></>}
        {markdownMode && <><button type="button" aria-pressed={mode === 'rich'} onClick={() => changeNoteView('rich')}>格式编辑</button>
          <button type="button" aria-pressed={mode === 'preview'} onClick={() => changeNoteView('preview')}>预览</button>
          <button type="button" aria-pressed={mode === 'links'} onClick={() => changeNoteView('links')}>反向链接</button></>}
      </nav>}
      {note.conflict !== undefined && <section className={styles.conflict} aria-label="原文件冲突" hidden={Boolean(graph)}>
        <p>{note.conflict ? '原文件已在其他位置修改。' : '原文件已移走或删除。'}</p>
        <button className={styles.secondary} type="button" disabled={saving} onClick={() => void editor.saveCopy()}>另存冲突副本</button>
        {note.conflict && <details><summary>查看磁盘版本</summary><pre>{note.conflict.content}</pre></details>}
      </section>}
      <main className={latexMode && mode === 'split' ? `${styles.editorArea} ${styles.latexSplit}` : styles.editorArea} hidden={Boolean(graph)}>
        <Suspense fallback={<p className={styles.empty}>正在打开笔记</p>}>
          {hasStructuredView && visualVisited && <div className={styles.structuredView} hidden={structuredSource}>
            {canvasMode ? <MobileCanvas key={note.id} source={note.text} path={note.path} folderId={note.folderId}
              files={files} onChange={editor.input} onOpen={openFromView} onReference={openReference} onExternal={openExternal} /> :
              <MobileBase key={note.id} source={note.text} path={note.path} folderId={note.folderId}
                files={files} anchor={heading} onChange={editor.input} onOpen={openFromView} onSaved={trackSaved} onSave={saveFromView}
                onNoteEdit={editBaseProperty} onMoveFile={moveBaseFile} onCreateCard={(seed) => createBaseCard(note.path, seed)} />}
          </div>}
          {mode !== 'rich' && (!hasStructuredView || structuredSource) &&
            <SourceEditor key={note.id} ref={source} source={note.text} markdownMode={markdownMode} latexMode={latexMode}
                active={mode === 'edit' || mode === 'split' || (!markdownMode && !latexMode)}
                location={searchLocation} readOnly={hasStructuredView} onVisibleLine={!graph && latexMode && mode === 'split' ? revealLatexPreview : undefined}
                onEdit={editor.input} onSave={saveFromView} />}
          {mode === 'rich' && markdownMode && <RichMarkdownEditor key={`rich-${note.id}`} ref={richEditor} source={note.text}
            onEdit={editor.input} onSave={saveFromView} onSource={() => changeNoteView('edit')} />}
          {latexMode && <Suspense fallback={mode !== 'edit' && <p className={styles.empty}>正在打开 LaTeX 预览</p>}>
            <LatexPreview key={`latex-${note.id}`} ref={attachLatexPreview} source={note.text}
              visible={!graph && (mode === 'preview' || mode === 'split')} followSource={!graph && mode === 'split'} onExternal={openExternal} />
          </Suspense>}
          {mode === 'preview' && markdownMode && folder && <NotePreview source={note.text} heading={heading}
            onLink={(target, anchor) => void openReference(note.path, target, anchor)}
            folderId={folder.id} path={note.path} files={files} attachmentPaths={attachmentPaths} structuredPaths={structuredPaths}
            onExternal={openExternal} onTranscribe={mobileShell ? (path) => setTranscription({ path, notePath: note.path }) : undefined}
            onNoteEdit={editBaseProperty} onMoveBaseFile={moveBaseFile} />}
        </Suspense>
        {mode === 'links' && markdownMode && <div className={styles.links}>
          {findingLinks ? <p className={styles.empty}>正在查找引用</p> : backlinks.length ?
            <NoteRows matches={backlinks.map((entry) => ({ entry }))} open={(path) => void show(path, 'preview')} /> :
            <p className={styles.empty}>没有其他文件引用本文</p>}
          {snapshot && snapshot.unreadable.length > 0 && <p className={styles.empty}>{snapshot.unreadable.length} 个原文件暂时无法读取</p>}
        </div>}
      </main>
      <footer className={styles.toolbar} hidden={Boolean(graph)}>
        {mode === 'edit' && markdownMode && <div className={styles.tools}>
          <button className={styles.iconButton} type="button" aria-label="加粗" onMouseDown={(event) => event.preventDefault()} onClick={() => source.current?.wrap('**', '**')}><Bold size={18} /></button>
          <button className={styles.iconButton} type="button" aria-label="插入双向链接" onMouseDown={(event) => event.preventDefault()} onClick={() => source.current?.wrap('[[', ']]')}><Link2 size={19} /></button>
          <button className={styles.iconButton} type="button" aria-label="插入行内公式" onMouseDown={(event) => event.preventDefault()} onClick={() => source.current?.wrap('$', '$')}><Sigma size={19} /></button>
          <button className={styles.iconButton} type="button" aria-label="在当前目录新建" onClick={() => setNewNote({ from: note.path, title: '' })}><Plus size={20} /></button>
        </div>}
        {mobileShell && markdownMode && !aiSession && <button type="button" className={styles.iconButton} aria-label="AI 摘要" title="AI 摘要"
          disabled={busy || organizer.busy} onMouseDown={(event) => event.preventDefault()} onClick={() => {
            const range = mode === 'edit' ? source.current?.selectedText() : undefined;
            const selected = range?.text.trim() ? range : undefined;
            setAiSession({ intent: { kind: 'summary', path: note.path, text: selected?.text ?? note.text, location: selected?.location },
              directory: folderName(note.path), reviewingSource: false });
          }}><Sparkles size={18} aria-hidden="true" /></button>}
        {mobileShell && markdownMode && !aiSession && <button className={styles.iconButton} type="button" aria-label="AI 整理当前笔记" title="AI 整理当前笔记"
          disabled={busy || organizer.busy} onClick={() => setClassification({ path: note.path })}><Tags size={18} aria-hidden="true" /></button>}
        <span role="status">{status}</span>
      </footer>
    </>}

    {(busy || openingAttachment) && <span className={styles.readingStatus} role="status">{openingAttachment ? '正在打开附件' : '正在打开笔记'}</span>}
    {bookmarks && folder?.id === bookmarks.scope && <BookmarkPanel key={`bookmarks-${bookmarks.scope}`} className={bookmarkStyles.panel}
      scope={bookmarks.scope} seed={bookmarks.seed} files={bookmarkPaths} folders={folders}
      bind={bindBookmark} open={openBookmark} close={() => setBookmarks(undefined)}
      listObsidianProfiles={mobileShell && !loading && typeof mobileVault.listObsidianProfiles === 'function' ? listObsidianProfiles : undefined}
      readObsidian={mobileShell && !loading ? readObsidianWorkspaceBookmarks : undefined}
      importObsidian={importObsidianWorkspaceBookmarks} />}
    {folder && quickFolder !== undefined && <QuickNoteSwitcher key={`quick-notes-${folder.id}`} notes={quickNotes} recent={recentQuickNotes}
      folder={quickFolder} loadingAliases={!currentQuickAliases}
      onOpen={(path) => isMarkdown(path) && entriesByPath.has(path) && (path === visibleQuickNote || show(path))}
      onCreate={createQuickNote} onClose={() => setQuickFolder(undefined)} />}
    {folder && dailyOpen && <DailyNoteDialog key={`daily-${folder.id}`} settings={dailySettings} directories={folders} notes={markdownPaths}
      save={updateDailySettings} listObsidianProfiles={typeof mobileVault.listObsidianProfiles === 'function' ? listObsidianProfiles : undefined}
      readObsidian={readObsidianDailySettings} open={openDailyNote} close={() => setDailyOpen(false)} />}
    {folder && obsidianAppearanceScope === folder.id && <ObsidianAppearanceDialog key={folder.id} scope={folder.id}
      close={() => setObsidianAppearanceScope(undefined)} />}
    {folder && <SyncPanel key={folder.id} vault={folder} open={syncOpen} available={library && !attachment && !newNote && !graph && !organizeIntent && !trashOpen && !shareOpen && !aiSession && !classification && !transcription && !organizer.busy && !quickOpen && !dailyOpen}
      close={() => setSyncOpen(false)} refresh={load} />}
    {shareOpen && <ShareInbox inbox={shareInbox} folder={folder} directories={folders} markdownPaths={markdownPaths} currentDirectory={directory ?? ''} dailySettings={dailySettings}
      initialCaptureId={shareCaptureId} loadingFolder={loading} folderError={error}
      appendTarget={recordingNote && note?.folderId === recordingNote.folderId && note.path === recordingNote.path
        ? { ...recordingNote, title: noteTitle(recordingNote.path) } : undefined}
      writeHooks={{ beforeNoteWrite: beforeSharedNoteWrite, noteWritten: sharedNoteWritten, dailyDraftPaths }}
      close={() => setShareOpen(false)} chooseFolder={chooseFolder} imported={(path) => {
        setShareOpen(false);
        return openImportedNote(path);
      }} />}
    {folder && aiSession && <Suspense fallback={<p className={styles.readingStatus} role="status">正在打开 AI 工作台</p>}>
      <AiWorkbench intent={aiSession.intent} folder={folder} directory={aiSession.directory} active={!aiSession.reviewingSource}
        subscribe={folder.id === catalogId ? search.subscribe : undefined} searchError={search.serviceError} progress={search.progress}
        close={() => setAiSession(undefined)} saved={(path) => {
          setAiSession(undefined);
          return openImportedNote(path);
        }} openSource={(item) => {
          setAiSession({ ...aiSession, reviewingSource: true });
          void show(item.path, item.location ? 'edit' : 'preview', null, item.location);
        }} />
    </Suspense>}
    {folder && classification && <Suspense fallback={<p className={styles.readingStatus} role="status">正在打开 AI 整理</p>}>
      <ClassificationDialog key={folder.id} folderId={folder.id} directories={folders} notes={markdownPaths} initialPath={classification.path}
        close={() => setClassification(undefined)} writeTags={applyClassificationTags} move={moveClassifiedNote} />
    </Suspense>}
    {folder && transcription && <Suspense fallback={<p className={styles.readingStatus} role="status">正在打开录音转写</p>}>
      <TranscriptionDialog folderId={folder.id} path={transcription.path}
        directory={transcription.notePath ? folderName(transcription.notePath) : directory ?? ''}
        append={note && transcription.notePath === note.path && note.folderId === folder.id ? { path: note.path, save: saveDocument } : undefined}
        close={() => setTranscription(undefined)} saved={(path) => {
          setTranscription(undefined);
          return openImportedNote(path);
        }} />
    </Suspense>}
    {folder && trashOpen && <TrashDialog key={folder.id} folderId={folder.id} directories={folders} busy={organizer.busy} error={organizer.error}
      close={() => { setTrashOpen(false); organizer.resetError(); }} clearError={organizer.resetError}
      restore={(item, directory) => applyOrganization({ kind: 'restore', item, directory })} />}
    {organizeIntent && <OrganizeDialog intent={organizeIntent} directories={folders} busy={organizer.busy} error={organizer.error}
      close={() => { setOrganizeIntent(null); organizer.resetError(); }} resetError={organizer.resetError} trash={() => {
        if (organizeIntent.kind !== 'directory') void applyOrganization({ kind: 'trash', path: organizeIntent.path,
          itemKind: organizeIntent.kind === 'folder' ? 'directory' : 'file' });
      }} submit={(target) => {
        const command: OrganizeCommand = organizeIntent.kind === 'directory' ? { kind: 'directory', target } : { ...organizeIntent, target };
        void applyOrganization(command);
      }} />}
    {newNote && <div className={styles.overlay}>
      <form className={styles.create} aria-label="新建笔记" role="dialog" aria-modal="true" onSubmit={(event) => void createNote(event)}>
        <div className={styles.createHeader}><h2>{newNote.content ? '保存摘录' : '新建笔记'}</h2><button type="button" className={styles.iconButton} aria-label="取消新建" onClick={() => { setNewNote(null); setError(''); }}><X size={20} /></button></div>
        {error && <p className={styles.formError}>{error}</p>}
        {newNote.content === undefined && !newNote.baseCard && <label>文档类型
          <select aria-label="文档类型" value={newNote.type ?? 'markdown'} onChange={(event) => {
            setNewNote({ ...newNote, type: event.currentTarget.value as NewFileType });
          }}>
            <option value="markdown">Markdown</option>
            <option value="latex">LaTeX (.tex)</option>
            <option value="canvas">画布</option>
            <option value="base">Base</option>
          </select>
        </label>}
        <label>文件名<input autoFocus aria-label="文件名" value={newNote.title} onChange={(event) => setNewNote({ ...newNote, title: event.currentTarget.value })} placeholder="输入笔记名称" /></label>
        <button className={styles.primary} type="submit" disabled={!newNote.title.trim()}>创建 {fileTypes[newNote.type ?? 'markdown'].title}</button>
      </form>
    </div>}
  </div></QueryPreviewContext.Provider>;
}
