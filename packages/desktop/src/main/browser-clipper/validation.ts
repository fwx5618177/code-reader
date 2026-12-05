import { parseWebClipDestination } from '@code-reader/vault-views/web-clip-note';
import type { BrowserClip, BrowserClipSummary } from '../../shared/browser-clipper';

export const maxRequestBytes = 4 * 1024 * 1024;
export const tokenPattern = /^[A-Za-z0-9_-]{43}$/u;
const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;
const chromeOrigin = /^chrome-extension:\/\/[a-p]{32}$/u;
const firefoxOrigin = /^moz-extension:\/\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function clipId(value: unknown): string | null {
  return typeof value === 'string' && uuidPattern.test(value) ? value.toLowerCase() : null;
}

export function validExtensionOrigin(origin: string | undefined): origin is string {
  return origin !== undefined && (chromeOrigin.test(origin) || firefoxOrigin.test(origin));
}

function sourceUrl(raw: string): URL | null {
  if (raw.length > 4096 || /[\u0000-\u001f\u007f-\u009f\\]/u.test(raw) || !/^https?:\/\//iu.test(raw)) return null;
  try {
    const url = new URL(raw);
    return url.hostname && !url.username && !url.password && url.href.length <= 4096 ? url : null;
  } catch {
    return null;
  }
}

export function validateClip(value: unknown): BrowserClip | null {
  if (!isRecord(value)) return null;
  const { version, title, url, mode, markdown, capturedAt } = value;
  const id = clipId(value.id);
  if (version !== 1 || !id || typeof title !== 'string' || title.length > 512 || typeof url !== 'string' ||
      (mode !== 'article' && mode !== 'selection' && mode !== 'link') || typeof markdown !== 'string' ||
      /[\u0000\uD800-\uDFFF]/u.test(markdown) || typeof capturedAt !== 'number' || !Number.isSafeInteger(capturedAt) ||
      capturedAt <= 0 || capturedAt > 8_640_000_000_000_000) return null;
  const source = sourceUrl(url);
  if (!source) return null;
  const displayTitle = title.replace(/[\u0000-\u001f\u007f-\u009f\uD800-\uDFFF]/gu, ' ').replace(/\s+/gu, ' ').trim();
  try {
    const destination = parseWebClipDestination(value.destination);
    return { version, id, title: displayTitle || source.hostname, url: source.href, mode, markdown, capturedAt,
      ...(destination ? { destination } : {}) };
  } catch {
    return null;
  }
}

export function summarizeClip(clip: BrowserClip): BrowserClipSummary {
  const { markdown: _markdown, ...summary } = clip;
  return summary;
}
