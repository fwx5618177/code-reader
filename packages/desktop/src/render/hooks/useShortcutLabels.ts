import { useSyncExternalStore } from 'react';
import { shortcutSettings } from '../services/shortcutSettings';

export function useShortcutLabels() {
  return useSyncExternalStore(shortcutSettings.subscribe, shortcutSettings.display);
}

export function formatShortcutHint(label: string, shortcut?: string): string {
  return shortcut ? `${label} (${shortcut})` : label;
}
