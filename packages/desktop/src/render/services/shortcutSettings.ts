import { isShortcutProfileBinding, isShortcutProfileId, preferenceShortcutLabels, type PreferenceShortcutBinding } from '@code-reader/vault-sync/preferences';
import { appShortcutIds, currentPlatform, formatKeybinding, isAppShortcut, keybindingId, matchesAppShortcut, resolveAppShortcuts,
  shortcutValues, shouldIgnoreShortcut, type AppShortcut, type ShortcutOverrides } from '../lib/plugins/keybindings';

const storageKey = 'code-reader:keyboard-shortcuts';

function normalize(data: unknown): ShortcutOverrides {
  if (!data || typeof data !== 'object') return {};
  return Object.fromEntries(Object.entries(data).filter(([id, value]) => isShortcutProfileId(id) && isShortcutProfileBinding(value) &&
    !(value === 'default' && isAppShortcut(id)))) as ShortcutOverrides;
}

function read(): ShortcutOverrides {
  try { return normalize(JSON.parse(localStorage.getItem(storageKey) ?? '{}')); }
  catch { return {}; }
}

let overrides = read();
let resolved = resolveAppShortcuts(overrides, currentPlatform());
let display = displayBindings();
const listeners = new Set<() => void>();

function displayBindings(): Partial<Record<AppShortcut, string>> {
  const platform = currentPlatform();
  return Object.fromEntries(appShortcutIds.flatMap((id) => {
    const entry = resolved[id];
    const active = entry.choices.filter((choice) => !choice.conflict).map((choice) => choice.label);
    const [fallback] = entry.bindings;
    if (active.length > 0) return [[id, active.join(' / ')]];
    return fallback ? [[id, formatKeybinding(fallback, platform)]] : [];
  }));
}

function useOverrides(values: ShortcutOverrides): void {
  overrides = values;
  resolved = resolveAppShortcuts(overrides, currentPlatform());
  display = displayBindings();
  for (const listener of listeners) listener();
}

function save(values: ShortcutOverrides): void {
  localStorage.setItem(storageKey, JSON.stringify(values));
  useOverrides(values);
}

if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event) => {
    if (event.key === storageKey || event.key === null) useOverrides(read());
  });
}

export const shortcutSettings = {
  snapshot: () => overrides,
  display: () => display,
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  },
  matches(id: AppShortcut, event: KeyboardEvent): boolean {
    return !shouldIgnoreShortcut(event) && matchesAppShortcut(resolved[id], event);
  },
  set(id: string, value: PreferenceShortcutBinding | undefined): void {
    const previous = read();
    const current = { ...previous };
    if (!isShortcutProfileId(id) || (value !== undefined && !isShortcutProfileBinding(value))) throw new Error('快捷键设置无效');
    if (value === undefined && isAppShortcut(id)) delete current[id];
    else current[id] = value === undefined ? 'default' : value;
    if (isAppShortcut(id) && value !== null) {
      const platform = currentPlatform();
      const next = resolveAppShortcuts(current, platform);
      const beforeValues = shortcutValues(previous[id]);
      const invalid = next[id].choices.find((choice) => choice.conflict && !beforeValues.includes(choice.key));
      if (invalid) throw new Error(`与「${invalid.conflict}」冲突`);
      const before = resolveAppShortcuts(previous, platform);
      const used = new Set(next[id].bindings.map(keybindingId));
      const other = appShortcutIds.find((key) => key !== id && before[key].bindings.some((binding) => used.has(keybindingId(binding))));
      if (other) throw new Error(`与「${preferenceShortcutLabels[other]}」冲突`);
    }
    save(current);
  },
  profile(): Record<string, PreferenceShortcutBinding> {
    const current = read();
    const values: Record<string, PreferenceShortcutBinding> = {};
    for (const id of appShortcutIds) values[id] = 'default';
    for (const [id, value] of Object.entries(current)) if (value !== undefined) values[id] = value;
    return values;
  },
  applyProfile(values: Record<string, PreferenceShortcutBinding>): void {
    save(normalize({ ...read(), ...values }));
  },
};
