import type { PreferenceAppearance } from '@code-reader/vault-sync/preferences';

const storageKey = 'code-reader.mobile.appearance';
const defaultAccent = '#176448';
const fallback: PreferenceAppearance = { mode: 'system', accent: defaultAccent, reduceMotion: false };
export const appearanceEvent = 'code-reader:mobile-appearance';

export function loadAppearance(): PreferenceAppearance {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey) ?? 'null') as Partial<PreferenceAppearance> | null;
    const accent = saved?.accent;
    return {
      mode: saved?.mode === 'light' || saved?.mode === 'dark' ? saved.mode : 'system',
      accent: typeof accent === 'string' && accent.length === 7 && /^#[0-9a-f]{6}$/iu.test(accent) ? accent.toLowerCase() : defaultAccent,
      reduceMotion: saved?.reduceMotion === true,
    };
  } catch { return { ...fallback }; }
}

function buttonText(accent: string): string {
  const channels = [1, 3, 5].map((offset) => parseInt(accent.slice(offset, offset + 2), 16) / 255)
    .map((value) => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
  const luminance = channels[0]! * 0.2126 + channels[1]! * 0.7152 + channels[2]! * 0.0722;
  return luminance > 0.179 ? '#000000' : '#ffffff';
}

function applyAppearance(value: PreferenceAppearance): void {
  const root = document.documentElement;
  root.dataset.theme = value.mode === 'system' ? (window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light') : value.mode;
  root.classList.toggle('reduce-motion', value.reduceMotion);
  if (value.accent === defaultAccent) {
    for (const variable of ['--accent', '--accent-action', '--accent-text']) root.style.removeProperty(variable);
  } else {
    root.style.setProperty('--accent', `color-mix(in srgb, ${value.accent} 60%, var(--text))`);
    root.style.setProperty('--accent-action', value.accent);
    root.style.setProperty('--accent-text', buttonText(value.accent));
  }
  window.dispatchEvent(new Event(appearanceEvent));
}

export function saveAppearance(value: PreferenceAppearance): void {
  localStorage.setItem(storageKey, JSON.stringify(value));
  applyAppearance(value);
}

export function initializeAppearance(): void {
  applyAppearance(loadAppearance());
  window.matchMedia?.('(prefers-color-scheme: dark)').addEventListener('change', () => {
    const value = loadAppearance();
    if (value.mode === 'system') applyAppearance(value);
  });
}
