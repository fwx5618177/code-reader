import { useEffect, useLayoutEffect, useRef } from 'react';
import { Map as MapLibreMap, addProtocol, removeProtocol, type StyleSpecification } from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import { clamp, type MapCamera } from './base-map-projection.js';
import { fetchBaseMapResource, isTileTemplate, mapRequestLifetime, mapResourceUrl, type BaseMapFetch } from './base-map-tiles.js';
import styles from '@code-reader/vault-views/base-layouts.module.scss';

export interface BaseMapAttribution { label: string; href?: string }
export type OnlineMapState = { status: 'loading' | 'ready' | 'failed'; attributions: readonly BaseMapAttribution[] };

const text = new TextDecoder();
let nextProtocol = 0;

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('地图来源没有返回有效的 JSON 对象');
  return value as Record<string, unknown>;
}

function tileUrls(value: unknown, base?: string): string[] {
  if (!Array.isArray(value)) throw new Error('地图资源没有提供瓦片地址');
  const urls = value.flatMap((entry: unknown) => typeof entry === 'string' ? [mapResourceUrl(entry, base)] : []);
  if (!urls.length) throw new Error('地图资源没有提供瓦片地址');
  return urls;
}

function tileStyle(json: Record<string, unknown>, urls: string[]): StyleSpecification {
  const vectorLayers = Array.isArray(json.vector_layers) ? json.vector_layers.flatMap((value: unknown) => {
    const { id } = record(value);
    return typeof id === 'string' && id ? [id] : [];
  }) : [];
  const minzoom = typeof json.minzoom === 'number' ? clamp(json.minzoom, 0, 24) : 0;
  const maxzoom = typeof json.maxzoom === 'number' ? clamp(json.maxzoom, minzoom, 24) : 22;
  const tiles = urls.map((url) => url.replaceAll('{-y}', '{y}'));
  const scheme: 'tms' | 'xyz' = json.scheme === 'tms' || urls.some((url) => url.includes('{-y}')) ? 'tms' : 'xyz';
  const common = { tiles, minzoom, maxzoom, scheme } as const;
  if (!vectorLayers.length) {
    const tileSize = json.tileSize === 512 ? 512 : 256;
    return { version: 8, sources: { base: { ...common, type: 'raster', tileSize } },
      layers: [{ id: 'base', type: 'raster', source: 'base' }] };
  }
  const layers: StyleSpecification['layers'] = [{ id: 'water', type: 'background', paint: { 'background-color': '#c7dfed' } }];
  for (const [index, layer] of vectorLayers.entries()) {
    layers.push(
      { id: `area-${index}`, type: 'fill', source: 'base', 'source-layer': layer,
        filter: ['==', ['geometry-type'], 'Polygon'], paint: { 'fill-color': '#c8d6bd', 'fill-opacity': 0.52 } },
      { id: `line-${index}`, type: 'line', source: 'base', 'source-layer': layer,
        filter: ['==', ['geometry-type'], 'LineString'], paint: { 'line-color': '#84949c', 'line-width': 0.8 } },
      { id: `point-${index}`, type: 'circle', source: 'base', 'source-layer': layer,
        filter: ['==', ['geometry-type'], 'Point'], paint: { 'circle-color': '#567687', 'circle-radius': 2 } },
    );
  }
  return { version: 8, sources: { base: { ...common, type: 'vector' } }, layers };
}

function attribution(value: unknown): BaseMapAttribution[] {
  if (typeof value !== 'string' || !value.trim()) return [];
  // 仅把供应方署名解析为文字和 HTTPS 链接，地图元数据不进入页面 HTML。
  const template = document.createElement('template');
  template.innerHTML = value;
  return [...template.content.childNodes].flatMap((child) => {
    const label = child.textContent?.trim();
    if (!label) return [];
    const href = child instanceof HTMLAnchorElement ? child.getAttribute('href') : undefined;
    try { return [{ label, href: href ? mapResourceUrl(href) : undefined }]; }
    catch { return [{ label }]; }
  });
}

function cameraOptions(camera: MapCamera) {
  const center: [number, number] = [(camera.x - 0.5) * 360,
    Math.atan(Math.sinh((0.5 - camera.y) * 2 * Math.PI)) * 180 / Math.PI];
  // Base 画布和 MapLibre 的零级世界宽度分别为 256 和 512 像素。
  return { center, zoom: camera.zoom - 1, pitch: 0, bearing: 0 };
}

export default function BaseOnlineMap({ sources, camera, read = fetchBaseMapResource, update }: {
  sources: readonly string[];
  camera: MapCamera;
  read?: BaseMapFetch;
  update(state: OnlineMapState): void;
}) {
  const container = useRef<HTMLDivElement>(null);
  const map = useRef<MapLibreMap>();
  const active = useRef(camera);
  active.current = camera;
  useLayoutEffect(() => { map.current?.jumpTo(cameraOptions(camera)); }, [camera]);
  useEffect(() => {
    const element = container.current;
    if (!element) return;
    const controller = new AbortController();
    const protocol = `code-reader-map-${++nextProtocol}`;
    const attributions = new Map<string, BaseMapAttribution>();
    const report = (status: OnlineMapState['status']) => {
      if (!controller.signal.aborted) update({ status, attributions: [...attributions.values()] });
    };
    let ready = false;
    let failed = false;
    const addAttribution = (value: unknown) => {
      const entries = attribution(value);
      for (const entry of entries) attributions.set(entry.label, entry);
      if (entries.length && ready && !failed) report('ready');
    };
    const fail = () => { failed = true; report('failed'); };
    report('loading');
    const timeout = window.setTimeout(fail, 22_000);
    addProtocol(protocol, async (params, cancellation) => {
      const request = mapRequestLifetime([controller.signal, cancellation.signal]);
      try {
        if (request.signal.aborted) throw new DOMException('地图请求已取消', 'AbortError');
        const url = mapResourceUrl(decodeURIComponent(params.url.slice(protocol.length + 3)));
        const resource = await read(url, request.signal);
        if (request.signal.aborted) throw new DOMException('地图请求已取消', 'AbortError');
        if (params.type === 'json') {
          const parsed: unknown = JSON.parse(text.decode(resource.data));
          const data = record(parsed);
          if (Array.isArray(data.tiles)) data.tiles = tileUrls(data.tiles, resource.url);
          addAttribution(data.attribution);
          return { ...resource, data };
        }
        const data = params.type === 'string' ? text.decode(resource.data) : resource.data;
        return { ...resource, data };
      } finally {
        request.release();
      }
    });

    async function open() {
      const first = sources[0];
      if (!first) throw new Error('没有配置在线底图');
      let style: StyleSpecification;
      let base = first;
      if (isTileTemplate(first)) style = tileStyle({}, sources.filter(isTileTemplate));
      else {
        const resource = await read(first, controller.signal);
        base = resource.url;
        const json = record(JSON.parse(text.decode(resource.data)));
        if (json.version === 8 && json.sources && Array.isArray(json.layers)) {
          for (const source of Object.values(record(json.sources))) addAttribution(record(source).attribution);
          style = json as unknown as StyleSpecification;
        } else {
          addAttribution(json.attribution);
          style = tileStyle(json, tileUrls(json.tiles, base));
        }
      }
      if (controller.signal.aborted || failed || !element) return;
      const instance = new MapLibreMap({
        container: element,
        style: { ...style, projection: { type: 'mercator' }, terrain: undefined },
        ...cameraOptions(active.current),
        interactive: false, minZoom: -2, maxZoom: 24,
        attributionControl: false, fadeDuration: 0,
        transformConstrain: (center, zoom) => ({ center, zoom }),
        transformRequest: (url) => ({ url: `${protocol}://${encodeURIComponent(mapResourceUrl(url, base))}` }),
      });
      map.current = instance;
      instance.on('idle', () => {
        if (ready || failed) return;
        window.clearTimeout(timeout);
        ready = true;
        report('ready');
      });
      instance.on('error', () => { window.clearTimeout(timeout); fail(); });
      instance.on('webglcontextlost', fail);
    }
    void open().catch(() => { window.clearTimeout(timeout); fail(); });
    return () => {
      controller.abort();
      window.clearTimeout(timeout);
      map.current?.remove();
      map.current = undefined;
      removeProtocol(protocol);
    };
  }, [read, sources, update]);
  return <div className={styles.onlineMap} ref={container} aria-hidden="true" />;
}
