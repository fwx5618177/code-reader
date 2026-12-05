import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  createNavigationHistory, findNavigationStep, goToNavigationStep, recordNavigation, replaceCurrentNavigation,
  type NavigationHistory,
} from '@code-reader/vault-views/navigation-history';
import type { PaneIndex, PaneView } from '../lib/editor-tabs';
import type { NavigationScroll, RevealRequest } from '../lib/markdown';
import type { AppMode } from '../types/app-modes';

export interface NavigationDestination {
  mode: AppMode;
  id: string | null;
  folder?: string;
  pane?: PaneIndex;
  paneView?: PaneView;
  focus?: boolean;
  reveal?: RevealRequest;
  scroll?: NavigationScroll;
}

export interface NavigationControls {
  back: string | undefined;
  forward: string | undefined;
  go(direction: -1 | 1): void;
}

interface NavigationOptions {
  scope: string | undefined;
  ready: boolean;
  destination: NavigationDestination;
  canVisit(entry: NavigationDestination): boolean;
  title(entry: NavigationDestination): string;
  flush(): Promise<void>;
  restore(entry: NavigationDestination): void;
  error(message: string): void;
}

type Trail = { scope: string | undefined; history: NavigationHistory<NavigationDestination> };

function sameSurface(left: NavigationDestination, right: NavigationDestination): boolean {
  return left.mode === right.mode && left.id === right.id && left.folder === right.folder && left.pane === right.pane;
}

function samePlace(left: NavigationDestination, right: NavigationDestination): boolean {
  return sameSurface(left, right) && left.reveal?.heading === right.reveal?.heading &&
    left.reveal?.occurrence === right.reveal?.occurrence && left.reveal?.location?.line === right.reveal?.location?.line &&
    left.reveal?.location?.block === right.reveal?.location?.block && left.reveal?.location?.text === right.reveal?.location?.text;
}

function isViewport(element: HTMLElement, destination: NavigationDestination): element is HTMLElement & { dataset: { navigationViewport: NavigationScroll['view'] } } {
  if (!destination.id || element.dataset.navigationDocument !== destination.id) return false;
  const view = element.dataset.navigationViewport;
  if (destination.mode === 'reading') return view === 'reading';
  if (destination.mode !== 'writing' || (view !== 'source' && view !== 'preview')) return false;
  const pane = element.closest<HTMLElement>('[data-navigation-pane]')?.dataset.navigationPane;
  return (pane === undefined || Number(pane) === destination.pane) &&
    (destination.paneView === 'split' || view === (destination.paneView === 'preview' ? 'preview' : 'source'));
}

export function useNavigationHistory(options: NavigationOptions): NavigationControls {
  const { scope, destination, ready } = options;
  const available = ready && options.canVisit(destination);
  const current = useRef(options);
  current.current = options;
  const [state, setState] = useState<Trail>(() => ({ scope, history: createNavigationHistory() }));
  const trail = useRef(state);
  const observed = useRef<NavigationDestination>();
  const handledRequests = useRef(new WeakSet<RevealRequest>());
  const lastScroll = useRef<NavigationScroll>();
  const replay = useRef<NavigationDestination>();
  const running = useRef(false);
  const [busy, setBusy] = useState(false);

  const update = useCallback((next: Trail) => {
    if (trail.current.scope === next.scope && trail.current.history === next.history) return;
    trail.current = next;
    setState(next);
  }, []);

  const capture = useCallback((target?: EventTarget | null) => {
    const active = observed.current;
    if (!active || active.mode === 'knowledge') return;
    if (target instanceof HTMLElement) {
      if (isViewport(target, active)) lastScroll.current = { view: target.dataset.navigationViewport, top: target.scrollTop };
      return;
    }
    const view = lastScroll.current?.view;
    const viewports = [...document.querySelectorAll<HTMLElement>('[data-navigation-viewport]')]
      .filter((element) => isViewport(element, active));
    const viewport = viewports.find((element) => element.dataset.navigationViewport === view) ?? viewports[0];
    if (viewport && isViewport(viewport, active)) lastScroll.current = { view: viewport.dataset.navigationViewport, top: viewport.scrollTop };
  }, []);

  const rememberScroll = useCallback((history: NavigationHistory<NavigationDestination>) => {
    const place = history.entries[history.index];
    const scroll = lastScroll.current;
    if (!place || !scroll || (place.scroll?.view === scroll.view && place.scroll.top === scroll.top)) return history;
    return replaceCurrentNavigation(history, { ...place, scroll });
  }, []);

  useLayoutEffect(() => {
    if (scope !== trail.current.scope) {
      observed.current = undefined;
      replay.current = undefined;
      lastScroll.current = undefined;
      update({ scope, history: createNavigationHistory() });
    }
    if (!scope || !available) return;

    const rawReveal = destination.reveal;
    const newReveal = rawReveal && !handledRequests.current.has(rawReveal) ? rawReveal : undefined;
    if (newReveal) handledRequests.current.add(newReveal);
    const previous = observed.current;
    observed.current = destination;
    if (replay.current) {
      const expected = replay.current;
      replay.current = undefined;
      lastScroll.current = undefined;
      if (expected.mode === destination.mode && expected.id === destination.id) {
        if (!sameSurface(expected, destination)) {
          update({ scope, history: replaceCurrentNavigation(trail.current.history, {
            ...expected, pane: destination.pane, folder: destination.folder,
          }) });
        }
        return;
      }
    }
    const history = trail.current.history;
    const place = history.entries[history.index];
    if (place && previous && sameSurface(previous, destination) && !newReveal) {
      if (place.paneView !== destination.paneView || place.focus !== destination.focus) {
        update({ scope, history: replaceCurrentNavigation(history, { ...place, paneView: destination.paneView, focus: destination.focus }) });
      }
      return;
    }

    const next = recordNavigation(rememberScroll(history), { ...destination, reveal: newReveal }, samePlace);
    lastScroll.current = undefined;
    update({ scope, history: next });
  }, [scope, destination, available, rememberScroll, update]);

  useEffect(() => {
    function captureScroll(event: Event) { capture(event.target); }
    function captureBeforeClick() { capture(); }
    window.addEventListener('scroll', captureScroll, true);
    window.addEventListener('pointerdown', captureBeforeClick, true);
    return () => {
      window.removeEventListener('scroll', captureScroll, true);
      window.removeEventListener('pointerdown', captureBeforeClick, true);
    };
  }, [capture]);

  const go = useCallback(async (direction: -1 | 1) => {
    const before = trail.current;
    const { scope, ready, canVisit, flush } = current.current;
    if (!scope || !ready || running.current || before.scope !== scope || !findNavigationStep(before.history, direction, canVisit)) return;
    running.current = true;
    setBusy(true);
    try {
      await flush();
      const latest = current.current;
      if (trail.current !== before || latest.scope !== scope || !latest.ready) return;
      const step = findNavigationStep(before.history, direction, latest.canVisit);
      if (!step) return;
      capture();
      const history = goToNavigationStep(rememberScroll(before.history), step.index);
      replay.current = step.entry;
      update({ scope, history });
      latest.restore(step.entry);
    } catch (failure) {
      current.current.error(failure instanceof Error ? failure.message : '无法切换到历史位置');
    } finally {
      running.current = false;
      setBusy(false);
    }
  }, [capture, rememberScroll, update]);

  const label = (direction: -1 | 1) => {
    if (!ready || busy || !scope || state.scope !== scope) return undefined;
    const step = findNavigationStep(state.history, direction, options.canVisit);
    return step && options.title(step.entry);
  };
  return { back: label(-1), forward: label(1), go };
}
