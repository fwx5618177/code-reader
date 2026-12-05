import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from 'react';
import { BoxSelect, FileText, Link2, LocateFixed, Minus, Plus, Redo2, Save, Type, Undo2, Workflow } from 'lucide-react';
import { EMPTY_CANVAS, parseCanvas, removeNode, serializeCanvas, type CanvasDocument, type CanvasNode, type CanvasNodeKind } from '@code-reader/vault-views/canvas-document';
import { canvasColor, clippedEdgeAt, edgeCurves, facingSides, fitCanvas, INITIAL_CAMERA, zoomCamera,
  type Camera, type Point, type Viewport } from '@code-reader/vault-views/canvas-layout';
import { CanvasCardBody, nodeLabel, type CanvasBindings } from './CanvasCardBody';
import { CanvasEdges } from './CanvasEdges';
import { CanvasInspector } from './CanvasInspector';
import styles from './CanvasEditor.module.scss';

const ADD_TOOLS = [
  { type: 'text', label: '文本', icon: Type },
  { type: 'file', label: '文件', icon: FileText },
  { type: 'link', label: '网页', icon: Link2 },
  { type: 'group', label: '分组', icon: BoxSelect },
] as const;

type Selection = { kind: 'node' | 'edge'; id: string };
type Gesture = { pointer: number; start: Point; initial: Camera } & (
  { kind: 'pan' } |
  { kind: 'move' | 'resize'; node: CanvasNode; contained: ReadonlySet<string>; board: CanvasDocument }
);

function readBoard(source: string): { board: CanvasDocument; error: null } | { board: null; error: string } {
  try {
    return { board: parseCanvas(source || EMPTY_CANVAS), error: null };
  } catch (error) {
    return { board: null, error: error instanceof Error ? error.message : '文件内容无效' };
  }
}

interface CanvasEditorProps {
  documentId: string;
  source: string;
  bindings: CanvasBindings;
  onChange: (content: string) => void;
  onSave: () => Promise<void>;
}

export default function CanvasEditor({ documentId, source, bindings, onChange, onSave }: CanvasEditorProps) {
  const [loaded, setLoaded] = useState(() => readBoard(source));
  const lastBoard = useRef(loaded.board);
  const history = useRef<{ undo: CanvasDocument[]; redo: CanvasDocument[] }>({ undo: [], redo: [] });
  const editField = useRef<HTMLElement | null>(null);
  const [camera, setCamera] = useState<Camera>(INITIAL_CAMERA);
  const [viewport, setViewport] = useState<Viewport>({ width: 0, height: 0 });
  const [selection, setSelection] = useState<Selection | null>(null);
  const [connecting, setConnecting] = useState<string | null>(null);
  const [draft, setDraft] = useState<CanvasDocument | null>(null);
  const [dragging, setDragging] = useState(false);
  const [inspectorRevision, setInspectorRevision] = useState(0);
  const [saveError, setSaveError] = useState<string | null>(null);
  const surface = useRef<HTMLDivElement>(null);
  const gesture = useRef<Gesture | null>(null);
  const draftRef = useRef<CanvasDocument | null>(null);
  const didFit = useRef(false);
  const board = draft ?? loaded.board;
  const curves = useMemo(() => board ? edgeCurves(board) : [], [board]);

  useEffect(() => {
    const incoming = readBoard(source);
    lastBoard.current = incoming.board;
    history.current = { undo: [], redo: [] };
    editField.current = null;
    gesture.current = null;
    draftRef.current = null;
    setDraft(null);
    setDragging(false);
    setConnecting(null);
    setInspectorRevision((old) => old + 1);
    setLoaded(incoming);
  }, [source]);

  useLayoutEffect(() => {
    const element = surface.current;
    if (!element) return;
    const resize = () => setViewport({ width: element.clientWidth, height: element.clientHeight });
    const observer = new ResizeObserver(resize);
    resize();
    observer.observe(element);
    return () => observer.disconnect();
  }, [Boolean(loaded.board)]);

  useLayoutEffect(() => {
    if (!board || !viewport.width || !viewport.height || didFit.current) return;
    setCamera(fitCanvas(board.nodes, viewport));
    didFit.current = true;
  }, [board, viewport]);

  useEffect(() => {
    const element = surface.current;
    if (!element) return;
    const wheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey && (event.target as HTMLElement).closest(`.${styles.cardContent}`)) return;
      event.preventDefault();
      if (gesture.current) return;
      const rect = element.getBoundingClientRect();
      const point = { x: event.clientX - rect.left, y: event.clientY - rect.top };
      if (event.ctrlKey || event.metaKey) {
        const factor = Math.exp(-event.deltaY * (event.deltaMode === 1 ? 0.03 : 0.002));
        setCamera((old) => zoomCamera(old, old.zoom * factor, point));
      } else {
        const unit = event.deltaMode === 1 ? 18 : event.deltaMode === 2 ? rect.height : 1;
        setCamera((old) => ({ ...old, x: old.x - event.deltaX * unit, y: old.y - event.deltaY * unit }));
      }
    };
    element.addEventListener('wheel', wheel, { passive: false });
    return () => element.removeEventListener('wheel', wheel);
  }, [Boolean(loaded.board)]);

  const publish = useCallback((next: CanvasDocument) => {
    lastBoard.current = next;
    setLoaded({ board: next, error: null });
    onChange(serializeCanvas(next, source));
  }, [onChange, source]);

  const commit = useCallback((next: CanvasDocument, field?: HTMLElement) => {
    const previous = lastBoard.current;
    if (!previous || previous === next) return;
    const undo = history.current.undo;
    if (!field || field !== editField.current) {
      if (undo.length === 80) undo.shift();
      undo.push(previous);
    }
    editField.current = field ?? null;
    history.current.redo = [];
    publish(next);
  }, [publish]);

  function applyHistory(direction: 'undo' | 'redo') {
    const current = lastBoard.current;
    const step = history.current[direction].pop();
    if (!step || !current) return;
    history.current[direction === 'undo' ? 'redo' : 'undo'].push(current);
    editField.current = null;
    setInspectorRevision((old) => old + 1);
    publish(step);
  }

  function addNode(type: CanvasNodeKind) {
    const current = lastBoard.current;
    if (!current) return;
    const width = type === 'group' ? 540 : 300;
    const height = type === 'group' ? 330 : 172;
    const position = {
      x: Math.round((viewport.width / 2 - camera.x) / camera.zoom - width / 2),
      y: Math.round((viewport.height / 2 - camera.y) / camera.zoom - height / 2),
    };
    while (current.nodes.some((node) => node.x === position.x && node.y === position.y)) {
      position.x += 28;
      position.y += 28;
    }
    const node = { id: crypto.randomUUID(), type, ...position, width, height,
      ...(type === 'text' ? { text: '' } : type === 'file' ? { file: '' } : type === 'link' ? { url: '' } : { label: '分组' }),
    };
    const nodes = type === 'group' ? [node, ...current.nodes] : [...current.nodes, node];
    commit({ ...current, nodes });
    setConnecting(null);
    setSelection({ kind: 'node', id: node.id });
  }

  function selectNode(node: CanvasNode) {
    if (!connecting || connecting === node.id) {
      setSelection({ kind: 'node', id: node.id });
      return;
    }
    const current = lastBoard.current;
    const from = current?.nodes.find((entry) => entry.id === connecting);
    if (!current || !from) return;
    const link = { id: crypto.randomUUID(), fromNode: from.id, toNode: node.id, ...facingSides(from, node) };
    setConnecting(null);
    setSelection({ kind: 'edge', id: link.id });
    commit({ ...current, edges: [...current.edges, link] });
  }

  function removeSelection() {
    const current = lastBoard.current;
    if (!selection || !current) return;
    const next = selection.kind === 'node' ? removeNode(current, selection.id)
      : { ...current, edges: current.edges.filter((edge) => edge.id !== selection.id) };
    setConnecting(null);
    setSelection(null);
    commit(next);
  }

  function position(event: ReactPointerEvent): Point {
    const rect = surface.current!.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }

  function begin(event: ReactPointerEvent, kind: Gesture['kind'], node?: CanvasNode) {
    if (event.button !== 0 && event.button !== 1) return;
    const current = lastBoard.current;
    if (!current || gesture.current) return;
    event.preventDefault();
    event.stopPropagation();
    const start = position(event);
    if (node && connecting) {
      selectNode(node);
      return;
    }
    let movement: Gesture;
    if (node && kind !== 'pan') {
      selectNode(node);
      const contained = new Set<string>();
      if (node.type === 'group' && kind === 'move') {
        for (const card of current.nodes) {
          if (card.id !== node.id && card.x >= node.x && card.y >= node.y &&
              card.x + card.width <= node.x + node.width && card.y + card.height <= node.y + node.height) contained.add(card.id);
        }
      }
      movement = { kind, node, contained, board: current, pointer: event.pointerId, start, initial: camera };
    } else {
      const edge = event.button === 0 ? clippedEdgeAt(curves, start, camera) : undefined;
      if (edge) {
        setSelection({ kind: 'edge', id: edge });
        setConnecting(null);
        return;
      }
      setSelection(null);
      setConnecting(null);
      movement = { kind: 'pan', pointer: event.pointerId, start, initial: camera };
    }
    surface.current?.focus({ preventScroll: true });
    surface.current?.setPointerCapture(event.pointerId);
    gesture.current = movement;
    setDragging(true);
  }

  function move(event: ReactPointerEvent) {
    const active = gesture.current;
    if (!active || event.pointerId !== active.pointer) return;
    const point = position(event);
    const dx = point.x - active.start.x;
    const dy = point.y - active.start.y;
    if (active.kind === 'pan') {
      setCamera({ ...active.initial, x: active.initial.x + dx, y: active.initial.y + dy });
      return;
    }
    const x = Math.round(dx / active.initial.zoom);
    const y = Math.round(dy / active.initial.zoom);
    if (!x && !y && !draftRef.current) return;
    const nodes = active.board.nodes.map((node) => {
      if (active.kind === 'resize') return node.id === active.node.id
        ? { ...node, width: Math.max(112, node.width + x), height: Math.max(72, node.height + y) } : node;
      return node.id === active.node.id || active.contained.has(node.id) ? { ...node, x: node.x + x, y: node.y + y } : node;
    });
    const next = x || y ? { ...active.board, nodes } : null;
    draftRef.current = next;
    setDraft(next);
  }

  function finish(event: ReactPointerEvent, cancelled = false) {
    if (gesture.current?.pointer !== event.pointerId) return;
    const next = draftRef.current;
    draftRef.current = null;
    gesture.current = null;
    setDragging(false);
    setDraft(null);
    if (next && !cancelled) commit(next);
  }

  const node = selection?.kind === 'node' ? board?.nodes.find((entry) => entry.id === selection.id) : undefined;
  const edge = selection?.kind === 'edge' ? board?.edges.find((entry) => entry.id === selection.id) : undefined;
  const selectedItem = node ? { kind: 'node' as const, value: node } : edge ? { kind: 'edge' as const, value: edge } : null;
  const zoom = (factor: number) => setCamera((old) => zoomCamera(old, old.zoom * factor, { x: viewport.width / 2, y: viewport.height / 2 }));
  const save = () => {
    setSaveError(null);
    void onSave().catch((error: unknown) => setSaveError(error instanceof Error ? error.message : '保存画布失败'));
  };

  if (!board) return <div className={styles.error} role="alert"><strong>无法打开画布</strong><span>{loaded.error}</span></div>;

  return <section className={styles.editor} aria-label="画布编辑器" onKeyDown={(event) => {
    const modifier = event.metaKey || event.ctrlKey;
    const key = event.key.toLowerCase();
    if (modifier && key === 's') {
      event.preventDefault();
      event.stopPropagation();
      save();
      return;
    }
    if ((event.target as HTMLElement).closest('input, textarea, select')) return;
    if (modifier && (key === 'z' || key === 'y')) {
      event.preventDefault();
      applyHistory(key === 'y' || event.shiftKey ? 'redo' : 'undo');
    } else if (key === 'escape' && (connecting || selection)) {
      event.stopPropagation();
      setConnecting(null);
      setSelection(null);
    } else if ((key === 'delete' || key === 'backspace') && selection) {
      event.preventDefault();
      removeSelection();
    }
  }}>
    <div className={styles.toolbar} aria-label="画布工具">
      <div className={styles.toolGroup}>
        {ADD_TOOLS.map(({ type, label, icon: Icon }) => <button type="button" key={type} onClick={() => addNode(type)}>
          <Icon size={15} aria-hidden="true" />{label}
        </button>)}
        <button type="button" onClick={() => setConnecting(connecting ? null : node?.id ?? null)}
          aria-pressed={Boolean(connecting)} disabled={!node && !connecting}>
          <Workflow size={15} aria-hidden="true" />连线
        </button>
        {connecting && <span role="status">选择连线终点</span>}
      </div>
      <div className={styles.toolGroup}>
        {board.edges.length > 0 && <select aria-label="选择连线" value={edge?.id ?? ''} onChange={(event) => {
          setConnecting(null);
          setSelection(event.currentTarget.value ? { kind: 'edge', id: event.currentTarget.value } : null);
        }}>
          <option value="">选择连线</option>
          {board.edges.map((line, index) => <option key={line.id} value={line.id}>{line.label || `连线 ${index + 1}`}</option>)}
        </select>}
        <button type="button" aria-label="撤销" title="撤销" disabled={!history.current.undo.length} onClick={() => applyHistory('undo')}><Undo2 size={15} /></button>
        <button type="button" aria-label="重做" title="重做" disabled={!history.current.redo.length} onClick={() => applyHistory('redo')}><Redo2 size={15} /></button>
        <button type="button" aria-label="保存画布" title="保存画布" onClick={save}><Save size={15} /></button>
      </div>
    </div>
    {saveError && <div className={styles.saveError} role="alert">{saveError}</div>}
    <div className={styles.main}>
      <div className={styles.surfaceFrame}>
        <div ref={surface} aria-label="画布区域" tabIndex={0} className={styles.surface} data-dragging={dragging}
          onPointerDown={(event) => begin(event, 'pan')} onPointerMove={move}
          onPointerUp={(event) => finish(event)} onPointerCancel={(event) => finish(event, true)}
          onLostPointerCapture={(event) => finish(event, true)}>
          <CanvasEdges curves={curves} camera={camera} viewport={viewport} selected={edge?.id} />
          <div className={styles.world} style={{ transform: `translate(${camera.x}px,${camera.y}px) scale(${camera.zoom})` }}>
            {board.nodes.filter((card) => card.id === selection?.id ||
              (card.x * camera.zoom + camera.x < viewport.width + 120 && card.y * camera.zoom + camera.y < viewport.height + 120 &&
               (card.x + card.width) * camera.zoom + camera.x > -120 && (card.y + card.height) * camera.zoom + camera.y > -120)
            ).map((card) => <article key={card.id} className={styles.card} data-canvas-node={card.id}
              data-kind={card.type} data-selected={card.id === node?.id} aria-label={nodeLabel(card)}
              style={{ left: card.x, top: card.y, width: card.width, height: card.height, '--card-color': canvasColor(card.color) } as CSSProperties}
              onPointerDownCapture={(event) => {
                if (connecting) event.stopPropagation();
              }}
              onClickCapture={(event) => {
                if (!connecting) return;
                event.preventDefault();
                event.stopPropagation();
                selectNode(card);
              }} onPointerDown={(event) => event.stopPropagation()}>
              <button type="button" className={styles.cardHeader} aria-label={`选择${nodeLabel(card)}卡片`}
                onPointerDown={(event) => begin(event, 'move', card)} onClick={() => selectNode(card)}>{nodeLabel(card)}</button>
              <div className={styles.cardContent}>
                <CanvasCardBody node={card} documentId={documentId} bindings={bindings} />
              </div>
              {card.id === node?.id && <button type="button" className={styles.resize} aria-label="调整卡片尺寸"
                onPointerDown={(event) => begin(event, 'resize', card)} />}
            </article>)}
          </div>
          {!board.nodes.length && <p className={styles.empty}>添加文本、文件、网页或分组</p>}
        </div>
        <div className={styles.zoom} aria-label="画布缩放">
          <button type="button" aria-label="缩小" title="缩小" onClick={() => zoom(0.8)}><Minus size={15} /></button>
          <output>{Math.round(camera.zoom * 100)}%</output>
          <button type="button" aria-label="放大" title="放大" onClick={() => zoom(1.25)}><Plus size={15} /></button>
          <button type="button" aria-label="适应画布" title="适应画布" onClick={() => setCamera(fitCanvas(board.nodes, viewport))}><LocateFixed size={15} /></button>
        </div>
      </div>
      {selectedItem && <CanvasInspector key={`${selectedItem.kind}:${selectedItem.value.id}:${inspectorRevision}`}
        draft={selectedItem} files={bindings.files} onRemove={removeSelection} onClose={() => setSelection(null)}
        onEndEdit={() => { editField.current = null; }}
        onChange={(change, field) => {
          const current = lastBoard.current;
          if (!current) return;
          if (change.kind === 'node') commit({ ...current, nodes: current.nodes.map((card) => card.id === change.value.id ? change.value : card) }, field);
          else commit({ ...current, edges: current.edges.map((line) => line.id === change.value.id ? change.value : line) }, field);
        }} />}
    </div>
  </section>;
}
