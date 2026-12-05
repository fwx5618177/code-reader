import { useEffect, useRef, useState, type PointerEvent, type RefObject } from 'react';
import type { CanvasDocument } from '@code-reader/vault-views/canvas-document';
import { zoomCamera, type Camera, type Point } from '@code-reader/vault-views/canvas-layout';
import { movableCanvasNodes, moveCanvasNodes, pinchCanvas, resizeCanvasNode } from './canvas-state';

interface SingleGesture {
  kind: 'pan' | 'move' | 'resize';
  start: Point;
  camera: Camera;
  board: CanvasDocument;
  node?: string;
  group?: ReadonlySet<string>;
  moved: boolean;
}

interface PinchGesture {
  kind: 'pinch';
  start: readonly [Point, Point];
  camera: Camera;
}

interface Options {
  surface: RefObject<HTMLDivElement>;
  board: CanvasDocument;
  camera: Camera;
  setCamera: (camera: Camera) => void;
  connecting: boolean;
  selectNode: (id: string) => void;
  tapCanvas: (position: Point) => void;
  commit: (board: CanvasDocument) => void;
}

export function useCanvasGestures(options: Options) {
  const active = useRef<SingleGesture | PinchGesture | null>(null);
  const pointers = useRef(new Map<number, Point>());
  const camera = useRef(options.camera);
  const latest = useRef(options);
  camera.current = options.camera;
  latest.current = options;
  const [draft, setDraft] = useState<CanvasDocument | null>(null);
  const draftRef = useRef<CanvasDocument | null>(null);

  function showDraft(document: CanvasDocument | null) {
    draftRef.current = document;
    setDraft(document);
  }

  function cancel() {
    active.current = null;
    pointers.current.clear();
    showDraft(null);
  }

  function updateCamera(next: Camera) {
    camera.current = next;
    latest.current.setCamera(next);
  }

  function position(event: PointerEvent<HTMLDivElement>): Point {
    const bounds = event.currentTarget.getBoundingClientRect();
    return { x: event.clientX - bounds.left, y: event.clientY - bounds.top };
  }

  function onPointerDown(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || pointers.current.size >= 2) return;
    const target = event.target as Element;
    if (!pointers.current.size && target.closest('button:not([data-canvas-handle]), a, input, audio, video')) return;
    const point = position(event);
    pointers.current.set(event.pointerId, point);
    event.currentTarget.setPointerCapture(event.pointerId);
    if (pointers.current.size === 2) {
      const [first, second] = pointers.current.values();
      if (first && second) active.current = { kind: 'pinch', start: [first, second], camera: camera.current };
      showDraft(null);
      return;
    }

    const { board, connecting } = latest.current;
    const cardId = target.closest<HTMLElement>('[data-canvas-node]')?.dataset.canvasNode;
    const node = board.nodes.find(({ id }) => id === cardId);
    const handle = target.closest<HTMLElement>('[data-canvas-handle]')?.dataset.canvasHandle;
    const kind = node && !connecting && (handle === 'move' || handle === 'resize') ? handle : 'pan';
    active.current = {
      kind, start: point, camera: camera.current, board, node: node?.id,
      group: node && kind === 'move' ? movableCanvasNodes(board.nodes, node) : undefined, moved: false,
    };
  }

  function onPointerMove(event: PointerEvent<HTMLDivElement>) {
    const gesture = active.current;
    if (!gesture || !pointers.current.has(event.pointerId)) return;
    const point = position(event);
    pointers.current.set(event.pointerId, point);
    if (gesture.kind === 'pinch') {
      const [first, second] = pointers.current.values();
      if (first && second) updateCamera(pinchCanvas(gesture.camera, gesture.start, [first, second]));
      return;
    }
    const delta = { x: point.x - gesture.start.x, y: point.y - gesture.start.y };
    if (!gesture.moved && Math.hypot(delta.x, delta.y) < 5) return;
    gesture.moved = true;
    if (gesture.kind === 'pan') {
      updateCamera({ ...gesture.camera, x: gesture.camera.x + delta.x, y: gesture.camera.y + delta.y });
      return;
    }
    const boardDelta = { x: delta.x / gesture.camera.zoom, y: delta.y / gesture.camera.zoom };
    if (gesture.kind === 'move' && gesture.group) showDraft(moveCanvasNodes(gesture.board, gesture.group, boardDelta));
    if (gesture.kind === 'resize' && gesture.node) showDraft(resizeCanvasNode(gesture.board, gesture.node, boardDelta));
  }

  function onPointerUp(event: PointerEvent<HTMLDivElement>) {
    const gesture = active.current;
    if (!gesture || !pointers.current.delete(event.pointerId)) return;
    active.current = null;
    if (gesture.kind === 'pinch') {
      const [remaining] = pointers.current;
      if (remaining) {
        active.current = {
          kind: 'pan', start: remaining[1], camera: camera.current,
          board: latest.current.board, moved: true,
        };
      }
      return;
    }
    const final = draftRef.current;
    showDraft(null);
    if (final && final !== gesture.board) latest.current.commit(final);
    if (gesture.node && (!gesture.moved || gesture.kind !== 'pan')) latest.current.selectNode(gesture.node);
    else if (!gesture.moved) latest.current.tapCanvas(position(event));
  }

  function onPointerCancel(event: PointerEvent<HTMLDivElement>) {
    if (pointers.current.has(event.pointerId)) cancel();
  }

  const { surface } = options;
  useEffect(() => {
    const element = surface.current;
    if (!element) return;
    const wheel = (event: WheelEvent) => {
      event.preventDefault();
      if (active.current) return;
      const bounds = element.getBoundingClientRect();
      const current = camera.current;
      const unit = event.deltaMode === 1 ? 18 : event.deltaMode === 2 ? bounds.height : 1;
      const center = { x: event.clientX - bounds.left, y: event.clientY - bounds.top };
      const zooming = event.ctrlKey || event.metaKey;
      const next = zooming ? zoomCamera(current, current.zoom * Math.exp(-event.deltaY * unit / 420), center)
        : { ...current, x: current.x - event.deltaX * unit, y: current.y - event.deltaY * unit };
      camera.current = next;
      latest.current.setCamera(next);
    };
    element.addEventListener('wheel', wheel, { passive: false });
    return () => element.removeEventListener('wheel', wheel);
  }, [surface]);

  return { draft, cancel, onPointerDown, onPointerMove, onPointerUp, onPointerCancel };
}
