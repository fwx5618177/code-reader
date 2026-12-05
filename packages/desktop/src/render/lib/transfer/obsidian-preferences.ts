import { isShortcutProfileBinding, preferenceShortcutLabels, type PreferenceShortcutBinding } from '@code-reader/vault-sync/preferences';
import { currentPlatform, keybindingId, parseKeybinding, type AppShortcut } from '../plugins/keybindings';

const commandIds = new Map<string, AppShortcut>([
  ['global-search:open', 'search'], ['switcher:open', 'quickSwitcher'], ['command-palette:open', 'palette'],
  ['app:open-settings', 'settings'], ['editor:save-file', 'save'], ['markdown:toggle-preview', 'preview'],
  ['workspace:close', 'closeTab'], ['workspace:undo-close-pane', 'reopenTab'],
  ['workspace:next-tab', 'nextTab'], ['workspace:previous-tab', 'previousTab'],
]);
const keyNames: Record<string, string> = { ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right', ' ': 'Space' };

export function obsidianRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export function readObsidianRecord(text: string): Record<string, unknown> {
  const value = obsidianRecord(JSON.parse(text.replace(/^\uFEFF/u, '')));
  if (!value) throw new Error('Obsidian 配置需要 JSON 对象。');
  return value;
}

export function parseObsidianHotkeys(text: string) {
  const source = readObsidianRecord(text);
  const shortcuts: { id: AppShortcut; label: string; binding: PreferenceShortcutBinding }[] = [];
  const issues: string[] = [];
  const platform = currentPlatform();
  let ignored = 0;
  for (const [command, value] of Object.entries(source)) {
    const id = commandIds.get(command);
    if (!id) { ignored++; continue; }
    const keys = new Map<string, string>();
    if (!Array.isArray(value) || value.length > 16) {
      issues.push(`无法识别「${preferenceShortcutLabels[id]}」的快捷键。`);
      continue;
    }
    for (const entry of value) {
      const key = obsidianRecord(entry);
      if (typeof key?.key !== 'string' || !Array.isArray(key.modifiers) ||
        !key.modifiers.every((part) => ['Mod', 'Meta', 'Ctrl', 'Alt', 'Shift'].includes(part))) continue;
      const name = Object.prototype.hasOwnProperty.call(keyNames, key.key) ? keyNames[key.key]! : key.key;
      const binding = [...key.modifiers, name].join('+');
      const parsed = isShortcutProfileBinding(binding) ? parseKeybinding(binding, platform) : null;
      if (parsed) keys.set(keybindingId(parsed), binding);
    }
    const values = [...keys.values()];
    if (value.length && !values.length) issues.push(`无法识别「${preferenceShortcutLabels[id]}」的快捷键。`);
    else {
      shortcuts.push({ id, label: preferenceShortcutLabels[id], binding: values.length > 1 ? values : values[0] ?? null });
      if (values.length < value.length) issues.push(`「${preferenceShortcutLabels[id]}」只保留可识别且不重复的组合。`);
    }
  }
  if (ignored) issues.push(`${ignored} 个 Obsidian 命令没有对应的 Code Reader 快捷键。`);
  return { shortcuts, issues };
}
