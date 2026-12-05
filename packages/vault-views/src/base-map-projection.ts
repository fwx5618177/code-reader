import type { BaseResultRow, BaseView } from './base-query.js';
import { baseText } from './base-expression.js';

export interface MapPoint { x: number; y: number }
export interface MapSize { width: number; height: number }
export interface MapCamera extends MapPoint { zoom: number }
export interface MapMarker {
  row: BaseResultRow;
  point: MapPoint;
  coordinates: readonly [number, number];
  color?: string;
  icon?: string;
  size: number;
  title: string;
}

const MAX_LATITUDE = 85.05112878;
export const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(high, value));
export const worldSize = (zoom: number) => 256 * 2 ** zoom;
const wrapped = (value: number) => (value % 1 + 1) % 1;

function coordinateNumber(value: unknown): number {
  if (typeof value === 'number') return value;
  return typeof value === 'string' && value.trim() ? Number(value) : Number.NaN;
}

export function parseCoordinates(value: unknown): readonly [number, number] | undefined {
  const parts = typeof value === 'string' ? value.trim().replace(/^\[|\]$/gu, '').split(/[,，]/u) : value;
  if (!Array.isArray(parts) || parts.length !== 2) return undefined;
  const latitude = coordinateNumber(parts[0]);
  const longitude = coordinateNumber(parts[1]);
  return Number.isFinite(latitude) && Number.isFinite(longitude) && Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180
    ? [latitude, longitude] : undefined;
}

export function project(latitude: number, longitude: number): MapPoint {
  const sine = Math.sin(clamp(latitude, -MAX_LATITUDE, MAX_LATITUDE) * Math.PI / 180);
  return { x: (longitude + 180) / 360, y: 0.5 - Math.log((1 + sine) / (1 - sine)) / (4 * Math.PI) };
}

export function markersFor(view: BaseView, rows: readonly BaseResultRow[]): MapMarker[] {
  const option = (key: string) => { const value = view.options?.get(key); return typeof value === 'string' ? value : undefined; };
  const coordinateProperty = option('coordinates');
  const latitude = option('latitude');
  const longitude = option('longitude');
  const color = option('markerColor');
  const icon = option('markerIcon');
  const size = option('markerSize');
  const title = option('title');
  return rows.flatMap((row) => {
    const coordinates = coordinateProperty ? parseCoordinates(row.values.get(coordinateProperty))
      : latitude && longitude ? parseCoordinates([row.values.get(latitude), row.values.get(longitude)])
      : parseCoordinates(row.values.get('note.coordinates') ?? row.row.note.get('coordinates')) ??
        parseCoordinates(row.values.get('note.location') ?? row.row.note.get('location'));
    const diameter = coordinateNumber(size ? row.values.get(size) : view.options?.get('markerSize'));
    return coordinates ? [{ row, point: project(...coordinates), coordinates,
      color: color ? baseText(row.values.get(color)) : undefined, icon: icon ? baseText(row.values.get(icon)) : undefined,
      size: Number.isFinite(diameter) ? clamp(diameter / 2, 4, 22) : 8,
      title: (title ? baseText(row.values.get(title)) : '') || baseText(row.row.file.get('name')) || '未命名' }] : [];
  });
}

function longitudeExtent(markers: readonly MapMarker[]): readonly [center: number, span: number] {
  const sorted = markers.map(({ point }) => wrapped(point.x)).sort((a, b) => a - b);
  const first = sorted[0] ?? 0.5;
  let gap = first + 1 - (sorted.at(-1) ?? first);
  let start = first;
  for (let i = 1; i < sorted.length; i++) {
    const left = sorted[i - 1]!;
    const right = sorted[i]!;
    if (right - left > gap) { gap = right - left; start = right; }
  }
  const span = 1 - gap;
  return [wrapped(start + span / 2), span];
}

export function fitMap(size: MapSize, markers: readonly MapMarker[], low: number, high: number): MapCamera {
  if (!markers.length) return { x: 0.5, y: 0.48, zoom: clamp(Math.log2(Math.max(256, size.width) / 256), low, high) };
  const [x, span] = longitudeExtent(markers);
  let north = 1;
  let south = 0;
  for (const { point } of markers) { north = Math.min(north, point.y); south = Math.max(south, point.y); }
  const horizontal = Math.max(1, size.width - 72) / Math.max(0.00001, span);
  const vertical = Math.max(1, size.height - 72) / Math.max(0.00001, south - north);
  return { x, y: (north + south) / 2, zoom: clamp(Math.min(11, Math.log2(Math.min(horizontal, vertical) / 256)), low, high) };
}

export function screenPoint(point: MapPoint, camera: MapCamera, size: MapSize): MapPoint {
  const scale = worldSize(camera.zoom);
  return { x: size.width / 2 + (wrapped(point.x - camera.x + 0.5) - 0.5) * scale,
    y: size.height / 2 + (point.y - camera.y) * scale };
}

export function moveCamera(camera: MapCamera, dx: number, dy: number, zoom = camera.zoom, at?: MapPoint): MapCamera {
  const oldScale = worldSize(camera.zoom);
  const newScale = worldSize(zoom);
  return { zoom, x: wrapped(camera.x - dx / newScale + (at?.x ?? 0) * (1 / oldScale - 1 / newScale)),
    y: clamp(camera.y - dy / newScale + (at?.y ?? 0) * (1 / oldScale - 1 / newScale), 0, 1) };
}
