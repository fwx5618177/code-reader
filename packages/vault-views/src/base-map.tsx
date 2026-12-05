import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent } from 'react';
import type { AdvancedBaseLayoutProps } from './base-layouts.js';
import { baseText } from './base-expression.js';
import { baseColumnTitle } from './base-query.js';
import {
  clamp, fitMap, markersFor, moveCamera, parseCoordinates, project, screenPoint, worldSize,
  type MapCamera, type MapPoint,
} from './base-map-projection.js';
import land from './base-map-land.json';
import { mapSources } from './base-map-tiles.js';
import type { OnlineMapState } from './base-map-online.js';
import styles from '@code-reader/vault-views/base-layouts.module.scss';

// 以 Web Mercator 投影固定的 Natural Earth 1:110m 公共领域底图，点位始终在本机计算。
const projectedLand = land.polygons.map((polygon) => polygon.map((ring) =>
  ring.map(([longitude, latitude]) => project(latitude!, longitude!))));
const BaseOnlineMap = lazy(() => import('./base-map-online.js'));
const symbols: Readonly<Record<string, string>> = {
  landmark: '▥', utensils: '♨', home: '⌂', mountain: '▲', tree: '♣', star: '★', heart: '♥',
  flag: '⚑', coffee: '♨', camera: '◎', building: '▥', fish: '≈', museum: '▥', church: '†',
};

function numberOption(options: AdvancedBaseLayoutProps['view']['options'], key: string, fallback: number): number {
  const value = options?.get(key);
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function markerColor(value: string | undefined, css: CSSStyleDeclaration): string {
  const resolved = value?.replace(/^var\((--[\w-]+)\)$/u, (_, variable: string) => css.getPropertyValue(variable).trim());
  return resolved && CSS.supports('color', resolved) ? resolved : mapColor(css, '--base-map-pin', '#3563ad');
}

function mapColor(css: CSSStyleDeclaration, property: string, fallback: string): string {
  const value = css.getPropertyValue(property).trim();
  return CSS.supports('color', value) ? value : fallback;
}

function pointerSpread(points: ReadonlyMap<number, MapPoint>) {
  const [a, b] = [...points.values()];
  if (!a) return undefined;
  return b ? { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, distance: Math.hypot(a.x - b.x, a.y - b.y) }
    : { ...a, distance: 0 };
}

export default function BaseMap({ base, view, result, onOpen, renderValue, fetchMapResource }: AdvancedBaseLayoutProps) {
  const host = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const pointers = useRef(new Map<number, MapPoint>());
  const moved = useRef(false);
  const travelled = useRef(0);
  const [width, setWidth] = useState(0);
  const [appearance, setAppearance] = useState(0);
  const [camera, setCamera] = useState<MapCamera>();
  const [selection, setSelection] = useState<string>();
  const [showList, setShowList] = useState(false);
  const [listLimit, setListLimit] = useState(30);
  const [consent, setConsent] = useState<string>();
  const [network, setNetwork] = useState<{ key: string; state: OnlineMapState }>();
  const height = clamp(numberOption(view.options, 'mapHeight', 330), 200, 800);
  const size = useMemo(() => ({ width, height }), [height, width]);
  const minimum = clamp(numberOption(view.options, 'minZoom', 0), 0, 24);
  const maximum = clamp(numberOption(view.options, 'maxZoom', 18), minimum, 24);
  const markers = useMemo(() => markersFor(view, result.groups.flatMap((group) => group.rows)), [result.groups, view]);
  const fitted = useMemo(() => fitMap(size, markers, minimum, maximum), [size, markers, minimum, maximum]);
  const initial = useMemo(() => {
    const coordinates = parseCoordinates(result.mapCenter);
    return { ...(coordinates ? project(...coordinates) : fitted),
      zoom: clamp(numberOption(view.options, 'defaultZoom', fitted.zoom), minimum, maximum) };
  }, [result.mapCenter, fitted, view.options, minimum, maximum]);
  const active = camera ?? initial;
  const positions = useMemo(() => markers.map((marker) => ({ marker, screen: screenPoint(marker.point, active, size) })), [markers, active, size]);
  const selected = markers.find(({ row }) => row.row.id === selection);
  const day = view.options?.get('mapStyle') ?? view.options?.get('mapTiles');
  const night = view.options?.get('mapStyleDark') ?? view.options?.get('mapTilesDark');
  const allTiles = useMemo(() => ({ day: mapSources(day), night: mapSources(night) }), [day, night]);
  const sourceKey = JSON.stringify(allTiles);
  const hasTiles = Boolean(allTiles.day.length || allTiles.night.length);
  const online = hasTiles && consent === sourceKey;
  const [dark, setDark] = useState(false);
  const sources = dark && allTiles.night.length ? allTiles.night : allTiles.day.length ? allTiles.day : allTiles.night;
  const networkKey = JSON.stringify(sources);
  const onlineState = online && network?.key === networkKey ? network.state : undefined;
  const loaded = onlineState?.status === 'ready';
  const updateNetwork = useCallback((state: OnlineMapState) => setNetwork({ key: networkKey, state }), [networkKey]);

  useLayoutEffect(() => {
    const element = host.current;
    if (!element) return;
    const resize = new ResizeObserver(([entry]) => setWidth(Math.round(entry?.contentRect.width ?? 0)));
    resize.observe(element);
    const theme = new MutationObserver(() => setAppearance((revision) => revision + 1));
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style', 'data-theme'] });
    return () => { resize.disconnect(); theme.disconnect(); };
  }, []);

  useEffect(() => {
    const element = canvas.current;
    if (!element || width < 1) return;
    const context = element.getContext('2d');
    if (!context) return;
    const ratio = clamp(window.devicePixelRatio || 1, 1, 2);
    element.width = Math.round(width * ratio);
    element.height = Math.round(height * ratio);
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    const css = getComputedStyle(element);
    setDark(css.colorScheme.includes('dark') || (css.colorScheme === 'normal' &&
      (document.documentElement.dataset.theme === 'dark' || document.documentElement.classList.contains('dark'))));
    if (!loaded) {
      context.fillStyle = mapColor(css, '--base-map-water', '#c7dfed');
      context.fillRect(0, 0, width, height);
      context.fillStyle = mapColor(css, '--base-map-land', '#e0e8d6');
      context.strokeStyle = mapColor(css, '--base-map-coast', '#829486');
      context.lineWidth = 0.8;
      const scale = worldSize(active.zoom);
      const offset = { x: width / 2 - active.x * scale, y: height / 2 - active.y * scale };
      const repeats = Math.ceil(width / (2 * scale)) + 1;
      context.beginPath();
      for (let repeat = -repeats; repeat <= repeats; repeat++) {
        const shift = offset.x + repeat * scale;
        if (shift >= width || shift + scale <= 0) continue;
        for (const polygon of projectedLand) for (const ring of polygon) {
          const first = ring[0];
          if (!first) continue;
          context.moveTo(shift + first.x * scale, offset.y + first.y * scale);
          for (const { x, y } of ring.slice(1)) context.lineTo(shift + x * scale, offset.y + y * scale);
          context.closePath();
        }
      }
      context.fill('evenodd');
      context.stroke();
    }
    for (const { marker, screen } of positions) {
      const { x, y } = screen;
      if (x < -20 || x > width + 20 || y < -20 || y > height + 20) continue;
      const focused = marker.row.row.id === selection;
      context.fillStyle = markerColor(marker.color, css);
      context.strokeStyle = mapColor(css, '--base-map-marker-outline', '#fff');
      context.lineWidth = focused ? 3 : 1.5;
      context.beginPath();
      context.arc(x, y, marker.size + (focused ? 2 : 0), 0, Math.PI * 2);
      context.fill();
      context.stroke();
      const symbol = marker.icon && (Object.hasOwn(symbols, marker.icon) ? symbols[marker.icon]
        : /^\p{Extended_Pictographic}\uFE0F?$/u.test(marker.icon) ? marker.icon : undefined);
      if (symbol) {
        context.fillStyle = '#fff';
        context.font = 'bold 11px sans-serif';
        context.textAlign = 'center';
        context.textBaseline = 'middle';
        context.fillText(symbol, x, y + 0.5);
      }
    }
  }, [active, appearance, height, loaded, positions, selection, width]);

  function zoomBy(amount: number, at?: MapPoint) {
    setCamera((current) => {
      const before = current ?? initial;
      return moveCamera(before, 0, 0, clamp(before.zoom + amount, minimum, maximum), at);
    });
  }

  useEffect(() => {
    const element = canvas.current;
    if (!element) return;
    function wheel(event: WheelEvent) {
      if (!event.ctrlKey && document.activeElement !== element) return;
      event.preventDefault();
      const rect = element!.getBoundingClientRect();
      const at = { x: event.clientX - rect.left - width / 2, y: event.clientY - rect.top - height / 2 };
      setCamera((current) => {
        const before = current ?? initial;
        return moveCamera(before, 0, 0, clamp(before.zoom - clamp(event.deltaY / 175, -1, 1), minimum, maximum), at);
      });
    }
    element.addEventListener('wheel', wheel, { passive: false });
    return () => element.removeEventListener('wheel', wheel);
  }, [height, initial, maximum, minimum, width]);

  function location(event: PointerEvent<HTMLCanvasElement>): MapPoint {
    const rect = event.currentTarget.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }

  function finishPointer(event: PointerEvent<HTMLCanvasElement>) {
    if (!pointers.current.delete(event.pointerId) || pointers.current.size || moved.current || event.type === 'pointercancel') return;
    const position = location(event);
    let closest: string | undefined;
    let range = Number.POSITIVE_INFINITY;
    for (const { marker, screen } of positions) {
      const distance = Math.hypot(screen.x - position.x, screen.y - position.y);
      if (distance > range || distance > Math.max(marker.size + 4, 17)) continue;
      range = distance;
      closest = marker.row.row.id;
    }
    setSelection(closest);
  }

  return <section className={styles.map} aria-label="Base 地图">
    <div className={styles.mapControls}>
      <button type="button" onClick={() => zoomBy(1)} aria-label="放大地图" disabled={active.zoom >= maximum}>＋</button>
      <button type="button" onClick={() => zoomBy(-1)} aria-label="缩小地图" disabled={active.zoom <= minimum}>−</button>
      <button type="button" onClick={() => setCamera(fitted)}>显示全部标记</button>
      {hasTiles && <button type="button" aria-pressed={online} onClick={() => {
        setNetwork(undefined);
        setConsent(online ? undefined : sourceKey);
      }}>在线底图</button>}
      <span>{markers.length} 个位置</span>
    </div>
    {online && !loaded && <p role="status">{onlineState?.status === 'failed' ? '在线底图无法加载，正在使用离线底图' : '正在加载在线底图…'}</p>}
    <div className={styles.mapHost} ref={host}>
      {online && onlineState?.status !== 'failed' && <Suspense fallback={null}>
        <BaseOnlineMap key={networkKey} sources={sources} camera={active} read={fetchMapResource} update={updateNetwork} />
      </Suspense>}
      <canvas ref={canvas} className={styles.mapCanvas} data-online={loaded} width={width || 600} height={height} tabIndex={0}
        aria-label="地理标记地图，可用方向键平移，按加号或减号缩放" onPointerDown={(event) => {
          if (event.button !== 0) return;
          if (!pointers.current.size) { travelled.current = 0; moved.current = false; }
          pointers.current.set(event.pointerId, location(event));
          if (pointers.current.size > 1) moved.current = true;
          event.currentTarget.setPointerCapture(event.pointerId);
        }} onPointerMove={(event) => {
          if (!pointers.current.has(event.pointerId)) return;
          const before = pointerSpread(pointers.current);
          pointers.current.set(event.pointerId, location(event));
          const after = pointerSpread(pointers.current);
          if (!before || !after) return;
          const dx = after.x - before.x;
          const dy = after.y - before.y;
          travelled.current += Math.hypot(dx, dy);
          if (!moved.current && travelled.current <= 4) return;
          moved.current = true;
          const delta = before.distance > 0 && after.distance > 0 ? Math.log2(after.distance / before.distance) : 0;
          const at = { x: before.x - width / 2, y: before.y - height / 2 };
          setCamera((current) => {
            const previous = current ?? initial;
            return moveCamera(previous, dx, dy, clamp(previous.zoom + delta, minimum, maximum), at);
          });
        }} onPointerUp={finishPointer} onPointerCancel={finishPointer} onKeyDown={(event) => {
          const directions: Record<string, readonly [number, number]> = { ArrowUp: [0, 40], ArrowDown: [0, -40], ArrowLeft: [40, 0], ArrowRight: [-40, 0] };
          const direction = directions[event.key];
          if (!direction && !['+', '=', '-'].includes(event.key)) return;
          event.preventDefault();
          if (direction) setCamera((current) => moveCamera(current ?? initial, ...direction));
          else zoomBy(event.key === '-' ? -1 : 1);
        }} />
      <span className={styles.attribution}>
        {loaded ? onlineState.attributions.map(({ label, href }) => href
          ? <a key={label} href={href} target="_blank" rel="noopener noreferrer">{label}</a> : <span key={label}>{label}</span>) : 'Natural Earth'}
      </span>
    </div>
    {selected && <section className={styles.place} aria-label="位置详情">
      <header>
        {onOpen ? <button type="button" onClick={() => onOpen(selected.row)}>{selected.title}</button> : <strong>{selected.title}</strong>}
        <span>{selected.coordinates.join(', ')}</span>
        <button type="button" onClick={() => setSelection(undefined)} aria-label="关闭位置详情">×</button>
      </header>
      <dl className={styles.properties}>{view.columns.filter((column) => !['file.name', 'file.basename', 'file.path'].includes(column)).map((column) => <div key={column}>
        <dt>{baseColumnTitle(base, column)}</dt><dd>{renderValue ? renderValue(selected.row, column) : baseText(selected.row.values.get(column))}</dd>
      </div>)}</dl>
    </section>}
    {!markers.length ? <p>当前结果中没有有效的经纬度。</p> : <details className={styles.placeList} onToggle={(event) => setShowList(event.currentTarget.open)}>
      <summary>位置列表</summary>
      {showList && <>
        <ul>{markers.slice(0, listLimit).map(({ row, point, coordinates, title }) => <li key={row.row.id}>
          <button type="button" onClick={() => { setSelection(row.row.id); setCamera({ ...point, zoom: active.zoom }); }}>{title}</button>
          <span>{coordinates.join(', ')}</span>
        </li>)}</ul>
        {listLimit < markers.length && <button type="button" onClick={() => setListLimit((limit) => limit + 30)}>显示更多位置</button>}
      </>}
    </details>}
  </section>;
}
