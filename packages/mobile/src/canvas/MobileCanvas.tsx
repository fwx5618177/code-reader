import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react';
import {
  parseCanvas, removeNode, type CanvasDocument, type CanvasEdge, type CanvasNode, type CanvasNodeKind,
} from '@code-reader/vault-views/canvas-document';
import {
  canvasColor, clippedEdgeAt, edgeCurves, facingSides, fitCanvas, INITIAL_CAMERA, MAX_ZOOM, MIN_ZOOM,
  zoomCamera, type Camera, type Point, type Viewport,
} from '@code-reader/vault-views/canvas-layout';
import {
  ArrowDownRight, CirclePlus, Link2, ListTree, Maximize, Minus, Move, Pencil, Plus, Redo2, Trash2, Undo2,
} from 'lucide-react';
import { attachmentMimeType } from '@code-reader/reading-formats/attachments';
import { isStructuredFile } from '@code-reader/reading-formats/document-extensions';
import { canvasEntryLookup } from '../canvas-links';
import type { VaultEntry } from '../native-vault';
import { createUuid } from '../uuid';
import { CanvasConnections } from './CanvasConnections';
import { CanvasPreview, canvasNodeLabel, type PreviewContext } from './CanvasPreview';
import { AddCanvasCard, CanvasEdgeList, CanvasEdgeSheet, CanvasNodeSheet, cardKinds } from './CanvasSheets';
import { commitCanvas, createCanvasHistory, historyStep, receiveCanvasSource, type CanvasHistory } from './canvas-state';
import { useCanvasGestures } from './use-canvas-gestures';
import styles from './MobileCanvas.module.scss';

export interface MobileCanvasProps {
  source: string;
  path: string;
  folderId: string;
  files: readonly VaultEntry[];
  onChange: (source: string) => void;
  onOpen: (path: string, anchor?: string | null) => void;
  onReference: (origin: string, target: string, anchor: string | null) => void;
  onExternal: (url: string) => void;
}

type Selection = { kind: 'node' | 'edge'; id: string };
type Panel = { kind: 'add' | 'edges' } | { kind: 'create'; node: CanvasNode } | Selection;

function ToolButton({ label, text, disabled, onClick, children }: {
  label: string; text?: string; disabled?: boolean; onClick: () => void; children: ReactNode;
}) {
  return <button type="button" className={text ? styles.textTool : styles.iconButton} title={label} aria-label={label}
    disabled={disabled} onClick={onClick}>
    {children}{text && <span>{text}</span>}
  </button>;
}

function Card({ node, selected, detailed, context, pick }: {
  node: CanvasNode; selected: boolean; detailed: boolean; context: PreviewContext; pick: () => void;
}) {
  const title = canvasNodeLabel(node);
  const kind = cardKinds[node.type as CanvasNodeKind];
  const Icon = kind?.icon;
  const geometry = {
    transform: `translate(${node.x}px, ${node.y}px)`, width: node.width, height: node.height,
    '--card-color': canvasColor(node.color),
  } as CSSProperties;
  return <article className={node.type === 'group' ? styles.groupCard : styles.card}
    style={geometry} data-canvas-node={node.id} data-selected={selected} aria-label={title}>
    <button type="button" className={styles.cardHandle} data-canvas-handle="move" aria-label={`选择 ${title}`}
      aria-pressed={selected} onClick={(event) => { if (event.detail === 0) pick(); }}>
      {Icon && <Icon size={14} aria-hidden="true" />}<span>{title}</span>
    </button>
    <div className={styles.cardBody}><CanvasPreview node={node} context={context} detailed={detailed} /></div>
    {selected && <>
      <button type="button" className={styles.moveGrip} data-canvas-handle="move" aria-label={`拖动 ${title}`}>
        <Move size={17} aria-hidden="true" />
      </button>
      <button type="button" className={styles.resizeGrip} data-canvas-handle="resize" aria-label={`调整 ${title} 尺寸`}>
        <ArrowDownRight size={17} aria-hidden="true" />
      </button>
    </>}
  </article>;
}

function visibleCard(node: CanvasNode, camera: Camera, viewport: Viewport): boolean {
  const x = node.x * camera.zoom + camera.x;
  const y = node.y * camera.zoom + camera.y;
  return x < viewport.width + 80 && x + node.width * camera.zoom > -80 &&
    y < viewport.height + 80 && y + node.height * camera.zoom > -80;
}

function createNode(type: CanvasNodeKind, camera: Camera, viewport: Viewport, nodes: readonly CanvasNode[]): CanvasNode {
  const width = type === 'group' ? 440 : 265;
  const height = type === 'group' ? 295 : 170;
  let x = Math.round((viewport.width / 2 - camera.x) / camera.zoom - width / 2);
  let y = Math.round((viewport.height / 2 - camera.y) / camera.zoom - height / 2);
  while (nodes.some((node) => node.x === x && node.y === y)) {
    x += 24;
    y += 24;
  }
  return {
    id: createUuid(), type, width, height, x, y,
    ...(type === 'text' ? { text: '' } : type === 'link' ? { url: '' } : type === 'file' ? { file: '' } : { label: '分组' }),
  };
}

function CanvasSurface({ document, history, commit, step, context }: {
  document: CanvasDocument; history: CanvasHistory; commit: (document: CanvasDocument) => void;
  step: (direction: 'undo' | 'redo') => void; context: PreviewContext;
}) {
  const surface = useRef<HTMLDivElement>(null);
  const documentRef = useRef(document);
  documentRef.current = document;
  const [viewport, setViewport] = useState<Viewport>({ width: 0, height: 0 });
  const [camera, setCamera] = useState(INITIAL_CAMERA);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [connectFrom, setConnectFrom] = useState<string | null>(null);
  const [panel, setPanel] = useState<Panel | null>(null);
  const selectedNode = selection?.kind === 'node' ? document.nodes.find((node) => node.id === selection.id) : undefined;
  const selectedEdge = selection?.kind === 'edge' ? document.edges.find((edge) => edge.id === selection.id) : undefined;
  const checkedSource = connectFrom && document.nodes.some(({ id }) => id === connectFrom) ? connectFrom : null;
  const baseCurves = useMemo(() => edgeCurves(document), [document]);

  useLayoutEffect(() => {
    const target = surface.current;
    if (!target) return;
    let fitted = false;
    const resize = () => {
      const next = { width: target.clientWidth, height: target.clientHeight };
      setViewport(next);
      if (!fitted && next.width && next.height) {
        fitted = true;
        setCamera(fitCanvas(documentRef.current.nodes, next));
      }
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(target);
    return () => observer.disconnect();
  }, []);

  function chooseNode(id: string) {
    if (checkedSource && checkedSource !== id) {
      const from = document.nodes.find((node) => node.id === checkedSource);
      const to = document.nodes.find((node) => node.id === id);
      if (from && to) {
        const edge: CanvasEdge = { id: createUuid(), fromNode: from.id, toNode: to.id, ...facingSides(from, to) };
        commit({ ...document, edges: [...document.edges, edge] });
        setSelection({ kind: 'edge', id: edge.id });
        setConnectFrom(null);
        return;
      }
    }
    setSelection({ kind: 'node', id });
  }

  function tapCanvas(position: Point) {
    if (checkedSource) return;
    const id = clippedEdgeAt(baseCurves, position, camera);
    setSelection(id ? { kind: 'edge', id } : null);
  }

  const gestures = useCanvasGestures({ surface, board: document, camera, setCamera, connecting: Boolean(checkedSource),
    selectNode: chooseNode, tapCanvas, commit });
  const canvas = gestures.draft ?? document;
  const draftCurves = useMemo(() => gestures.draft ? edgeCurves(gestures.draft) : null, [gestures.draft]);
  const curves = draftCurves ?? baseCurves;
  const visible = canvas.nodes.filter((node) => visibleCard(node, camera, viewport));
  const detail = camera.zoom >= 0.35;
  const sceneStyle = {
    transform: `translate(${camera.x}px, ${camera.y}px) scale(${camera.zoom})`, '--canvas-zoom': camera.zoom,
  } as CSSProperties;
  const renderCard = (node: CanvasNode) => <Card key={node.id} node={node} context={context} detailed={detail}
    selected={selectedNode?.id === node.id} pick={() => chooseNode(node.id)} />;

  function applyHistory(direction: 'undo' | 'redo') {
    gestures.cancel();
    setConnectFrom(null);
    setPanel(null);
    step(direction);
  }

  function removeSelection() {
    if (selectedNode) commit(removeNode(document, selectedNode.id));
    else if (selectedEdge) commit({ ...document, edges: document.edges.filter(({ id }) => id !== selectedEdge.id) });
    setSelection(null);
    setConnectFrom(null);
  }

  function changeZoom(factor: number) {
    setCamera((old) => zoomCamera(old, old.zoom * factor, { x: viewport.width / 2, y: viewport.height / 2 }));
  }

  function keyboard(event: KeyboardEvent<HTMLElement>) {
    if ((event.target as Element).closest('textarea, input, select, [role=dialog]')) return;
    const key = event.key.toLowerCase();
    if ((event.ctrlKey || event.metaKey) && (key === 'z' || key === 'y')) {
      event.preventDefault();
      applyHistory(key === 'y' || event.shiftKey ? 'redo' : 'undo');
    } else if (key === 'escape') {
      setConnectFrom(null);
      setSelection(null);
    } else if ((key === 'delete' || key === 'backspace') && (selectedNode || selectedEdge)) {
      event.preventDefault();
      removeSelection();
    }
  }

  const editable = panel?.kind === 'node' ? document.nodes.find(({ id }) => id === panel.id) : undefined;
  const editableEdge = panel?.kind === 'edge' ? document.edges.find(({ id }) => id === panel.id) : undefined;
  const close = () => setPanel(null);
  const editSelection = () => { if (selection) setPanel(selection); };
  const fileOptions = useMemo(() => context.paths.filter((path) => path !== context.canvasPath), [context.canvasPath, context.paths]);

  return <section className={styles.workspace} aria-label="画布编辑器" onKeyDown={keyboard}>
    <div className={styles.toolbar} role="group" aria-label="画布工具">
      <ToolButton label="添加卡片" text="添加" onClick={() => setPanel({ kind: 'add' })}><CirclePlus size={19} aria-hidden="true" /></ToolButton>
      <div className={styles.toolbarGroup}>
        <ToolButton label="撤销" disabled={!history.undo.length} onClick={() => applyHistory('undo')}><Undo2 size={20} aria-hidden="true" /></ToolButton>
        <ToolButton label="重做" disabled={!history.redo.length} onClick={() => applyHistory('redo')}><Redo2 size={20} aria-hidden="true" /></ToolButton>
      </div>
      <div className={styles.toolbarEnd}>
        <ToolButton label="连线列表" disabled={!document.edges.length} onClick={() => setPanel({ kind: 'edges' })}><ListTree size={20} aria-hidden="true" /></ToolButton>
        <ToolButton label="适配画布视图" onClick={() => setCamera(fitCanvas(document.nodes, viewport))}><Maximize size={19} aria-hidden="true" /></ToolButton>
      </div>
    </div>
    <div className={styles.stage}>
      <div ref={surface} className={styles.surface} aria-label="画布视口" tabIndex={0}
        style={{ '--grid-x': `${camera.x % 18}px`, '--grid-y': `${camera.y % 18}px` } as CSSProperties}
        onPointerDown={gestures.onPointerDown} onPointerMove={gestures.onPointerMove}
        onPointerUp={gestures.onPointerUp} onPointerCancel={gestures.onPointerCancel}
        onLostPointerCapture={gestures.onPointerCancel}>
        <div className={styles.groupLayer} style={sceneStyle}>{visible.filter((node) => node.type === 'group').map(renderCard)}</div>
        <CanvasConnections curves={curves} camera={camera} viewport={viewport} selected={selectedEdge?.id} />
        <div className={styles.cardLayer} style={sceneStyle}>{visible.filter((node) => node.type !== 'group').map(renderCard)}</div>
        {!canvas.nodes.length && <p className={styles.empty}>画布里还没有卡片</p>}
      </div>
      <div className={styles.zoomTools} role="group" aria-label="缩放">
        <ToolButton label="缩小画布" disabled={camera.zoom <= MIN_ZOOM} onClick={() => changeZoom(1 / 1.25)}><Minus size={19} aria-hidden="true" /></ToolButton>
        <span aria-label="当前缩放">{Math.round(camera.zoom * 100)}%</span>
        <ToolButton label="放大画布" disabled={camera.zoom >= MAX_ZOOM} onClick={() => changeZoom(1.25)}><Plus size={19} aria-hidden="true" /></ToolButton>
      </div>
    </div>
    {checkedSource ? <div className={styles.actionBar}>
      <span role="status">轻触目标卡片</span>
      <button type="button" className={styles.textTool} onClick={() => setConnectFrom(null)}>取消连线</button>
    </div> : (selectedNode || selectedEdge) && <div className={styles.actionBar}>
      <span>{selectedNode ? canvasNodeLabel(selectedNode) : selectedEdge?.label || '连线'}</span>
      <ToolButton label={selectedNode ? '编辑卡片' : '编辑连线'} text="编辑" onClick={editSelection}><Pencil size={17} aria-hidden="true" /></ToolButton>
      {selectedNode && <ToolButton label="从此卡片连线" text="连线" onClick={() => setConnectFrom(selectedNode.id)}>
        <Link2 size={18} aria-hidden="true" />
      </ToolButton>}
      <ToolButton label={selectedNode ? '删除卡片' : '删除连线'} onClick={removeSelection}><Trash2 size={18} aria-hidden="true" /></ToolButton>
    </div>}
    {panel?.kind === 'add' && <AddCanvasCard close={close}
      add={(kind) => setPanel({ kind: 'create', node: createNode(kind, camera, viewport, document.nodes) })} />}
    {panel?.kind === 'create' && <CanvasNodeSheet key={panel.node.id} initial={panel.node} creating paths={fileOptions} close={close}
      save={(node) => {
        commit({ ...document, nodes: [...document.nodes, node] });
        setSelection({ kind: 'node', id: node.id });
        setConnectFrom(null);
        close();
      }} />}
    {editable && <CanvasNodeSheet key={editable.id} initial={editable} creating={false} paths={fileOptions} close={close}
      save={(node) => {
        if (node !== editable) commit({ ...document, nodes: document.nodes.map((item) => item.id === node.id ? node : item) });
        close();
      }} />}
    {panel?.kind === 'edges' && <CanvasEdgeList edges={document.edges} nodes={document.nodes} close={close}
      choose={(edge) => { setSelection({ kind: 'edge', id: edge.id }); setPanel({ kind: 'edge', id: edge.id }); }} />}
    {editableEdge && <CanvasEdgeSheet key={editableEdge.id} initial={editableEdge} nodes={document.nodes} close={close} save={(edge) => {
      if (edge !== editableEdge) commit({ ...document, edges: document.edges.map((item) => item.id === edge.id ? edge : item) });
      close();
    }} />}
  </section>;
}

function CanvasSession({ source, path, folderId, files, onChange, onOpen, onReference, onExternal }: MobileCanvasProps) {
  const [history, setHistory] = useState(() => createCanvasHistory(source));
  const [externalVersion, setExternalVersion] = useState(0);
  const latest = useRef(history);
  useLayoutEffect(() => {
    const next = receiveCanvasSource(latest.current, source);
    if (next === latest.current) return;
    latest.current = next;
    setHistory(next);
    setExternalVersion((old) => old + 1);
  }, [source]);

  const loaded = useMemo(() => {
    try { return { document: parseCanvas(history.current) }; }
    catch (error) { return { error: error instanceof Error ? error.message : '无法解析 JSON Canvas' }; }
  }, [history.current]);
  const paths = useMemo(() => files.map((file) => file.path), [files]);
  const attachmentPaths = useMemo(() => paths.filter((file) => attachmentMimeType(file)), [paths]);
  const structuredPaths = useMemo(() => paths.filter(isStructuredFile), [paths]);
  const fileIndex = useMemo(() => new Map(files.map((file) => [file.path, file])), [files]);
  const resolve = useMemo(() => canvasEntryLookup(paths), [paths]);
  const context = useMemo(() => ({
    folderId, canvasPath: path, paths, attachmentPaths, structuredPaths, files: fileIndex, resolve, onOpen, onReference, onExternal,
  }), [attachmentPaths, fileIndex, folderId, onExternal, onOpen, onReference, path, paths, resolve, structuredPaths]);

  function publish(next: CanvasHistory) {
    if (next === latest.current) return;
    latest.current = next;
    setHistory(next);
    onChange(next.current);
  }

  if (!loaded.document) return <section className={styles.loadError} role="alert">
    <h2>无法打开画布</h2><p>{loaded.error}</p>
    <details><summary>查看原始内容</summary><pre>{history.current}</pre></details>
  </section>;
  return <CanvasSurface key={externalVersion} document={loaded.document} context={context} history={history}
    commit={(document) => publish(commitCanvas(latest.current, document))}
    step={(direction) => publish(historyStep(latest.current, direction))} />;
}

export default function MobileCanvas(props: MobileCanvasProps) {
  return <CanvasSession key={JSON.stringify([props.folderId, props.path])} {...props} />;
}
