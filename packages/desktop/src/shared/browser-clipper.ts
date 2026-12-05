import type { WebClipDestination } from '@code-reader/vault-views/web-clip-note';

export type BrowserClipMode = 'article' | 'selection' | 'link';

export interface BrowserClip {
  version: 1;
  id: string;
  title: string;
  url: string;
  mode: BrowserClipMode;
  markdown: string;
  capturedAt: number;
  destination?: WebClipDestination;
}

export type BrowserClipSummary = Omit<BrowserClip, 'markdown'>;

export interface BrowserClipReceipt extends BrowserClip {
  receipt: string;
}

export interface BrowserClipperStatus {
  enabled: boolean;
  listening: boolean;
  pairingCode: string | null;
  error: string | null;
}

export const browserClipperChannels = {
  status: 'browser-clipper:status',
  setEnabled: 'browser-clipper:set-enabled',
  resetPairing: 'browser-clipper:reset-pairing',
  list: 'browser-clipper:list',
  read: 'browser-clipper:read',
  remove: 'browser-clipper:remove',
  changed: 'browser-clipper:changed',
} as const;
