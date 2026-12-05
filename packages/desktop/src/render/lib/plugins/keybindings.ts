// ================================
// 插件快捷键
// - 写法：修饰键与按键以 + 连接，如 Ctrl+Alt+D、Cmd+Shift+K、Mod+Alt+1（Mod 在 macOS 为 ⌘，其他平台为 Ctrl）
// - 平台：mac / win / linux 字段覆盖通用的 key
// - 必须含 Ctrl / ⌘ / Alt 之一（F1～F12 除外），避免占用普通输入
// - 冲突：与应用快捷键相同的绑定不生效；多个插件绑定同一组合时按插件 ID 顺序先到先得，其余报告冲突
// 按 KeyboardEvent.code 匹配（macOS 上按住 ⌥ 时 key 会变成特殊字符）
// ================================

import type { PluginId, PluginKeybinding, PluginSource } from './types';
import { preferenceShortcutLabels, type PreferenceShortcutBinding } from '@code-reader/vault-sync/preferences';

export type Platform = 'mac' | 'win' | 'linux';

export interface ParsedKeybinding {
  ctrl: boolean;
  meta: boolean;
  alt: boolean;
  shift: boolean;
  /** KeyboardEvent.code，如 KeyD、Digit1、F5、BracketLeft */
  code: string;
}

const MODIFIER_ALIASES: Record<string, 'ctrl' | 'meta' | 'alt' | 'shift' | 'mod'> = {
  ctrl: 'ctrl',
  control: 'ctrl',
  cmd: 'meta',
  command: 'meta',
  meta: 'meta',
  alt: 'alt',
  option: 'alt',
  opt: 'alt',
  shift: 'shift',
  mod: 'mod',
};

const NAMED_KEYS: Record<string, { code: string; label: string }> = {
  '[': { code: 'BracketLeft', label: '[' },
  ']': { code: 'BracketRight', label: ']' },
  ';': { code: 'Semicolon', label: ';' },
  "'": { code: 'Quote', label: "'" },
  ',': { code: 'Comma', label: ',' },
  '.': { code: 'Period', label: '.' },
  '/': { code: 'Slash', label: '/' },
  '\\': { code: 'Backslash', label: '\\' },
  '`': { code: 'Backquote', label: '`' },
  '-': { code: 'Minus', label: '-' },
  '=': { code: 'Equal', label: '=' },
  space: { code: 'Space', label: 'Space' },
  tab: { code: 'Tab', label: 'Tab' },
  enter: { code: 'Enter', label: 'Enter' },
  up: { code: 'ArrowUp', label: '↑' },
  down: { code: 'ArrowDown', label: '↓' },
  left: { code: 'ArrowLeft', label: '←' },
  right: { code: 'ArrowRight', label: '→' },
};

function keyCode(key: string): string | null {
  if (/^[a-z]$/.test(key)) return `Key${key.toUpperCase()}`;
  if (/^[0-9]$/.test(key)) return `Digit${key}`;
  if (/^f([1-9]|1[0-2])$/.test(key)) return key.toUpperCase();
  return NAMED_KEYS[key]?.code ?? null;
}

function keyLabel(code: string): string {
  if (code.startsWith('Key')) return code.slice(3);
  if (code.startsWith('Digit')) return code.slice(5);
  if (/^F\d+$/.test(code)) return code;
  return Object.values(NAMED_KEYS).find((entry) => entry.code === code)?.label ?? code;
}

/**
 * 解析快捷键写法；不合法时返回 null
 */
export function parseKeybinding(text: string, platform: Platform): ParsedKeybinding | null {
  const parts = text.split('+').map((part) => part.trim().toLowerCase());
  const key = parts.pop();
  if (!key || parts.some((part) => !part)) return null;
  const parsed: ParsedKeybinding = { ctrl: false, meta: false, alt: false, shift: false, code: '' };
  for (const part of parts) {
    const modifier = MODIFIER_ALIASES[part];
    if (!modifier) return null;
    const target = modifier === 'mod' ? (platform === 'mac' ? 'meta' : 'ctrl') : modifier;
    if (parsed[target]) return null;
    parsed[target] = true;
  }
  const code = keyCode(key);
  if (!code) return null;
  parsed.code = code;
  if (!parsed.ctrl && !parsed.meta && !parsed.alt && !/^F\d+$/.test(code)) return null;
  return parsed;
}

/** 当前平台对应的写法：平台字段优先于通用的 key */
export function keybindingText(binding: PluginKeybinding, platform: Platform): string {
  return binding[platform] ?? binding.key;
}

/** 用于比较是否冲突的规范形式 */
export function keybindingId(parsed: ParsedKeybinding): string {
  return [parsed.ctrl && 'ctrl', parsed.alt && 'alt', parsed.shift && 'shift', parsed.meta && 'meta', parsed.code]
    .filter(Boolean)
    .join('+');
}

/** 显示用文字：macOS 用 ⌃⌥⇧⌘ 符号，其他平台用 Ctrl+Alt+Shift */
export function formatKeybinding(parsed: ParsedKeybinding, platform: Platform): string {
  const key = keyLabel(parsed.code);
  if (platform === 'mac') {
    return `${parsed.ctrl ? '⌃' : ''}${parsed.alt ? '⌥' : ''}${parsed.shift ? '⇧' : ''}${parsed.meta ? '⌘' : ''}${key}`;
  }
  return [parsed.ctrl && 'Ctrl', parsed.meta && 'Win', parsed.alt && 'Alt', parsed.shift && 'Shift', key]
    .filter(Boolean)
    .join('+');
}

export function matchesKeyboardEvent(
  parsed: ParsedKeybinding,
  event: Pick<KeyboardEvent, 'code' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'>
): boolean {
  return (
    event.code === parsed.code &&
    event.ctrlKey === parsed.ctrl &&
    event.metaKey === parsed.meta &&
    event.altKey === parsed.alt &&
    event.shiftKey === parsed.shift
  );
}

export function currentPlatform(): Platform {
  const platform = typeof window !== 'undefined' ? window.electron?.platform : undefined;
  if (platform === 'darwin') return 'mac';
  if (platform === 'win32') return 'win';
  if (platform) return 'linux';
  return typeof navigator !== 'undefined' && /mac/i.test(navigator.platform) ? 'mac' : 'linux';
}

export type AppShortcut = keyof typeof preferenceShortcutLabels;
export type ShortcutOverrides = Partial<Record<string, PreferenceShortcutBinding>>;
export const appShortcutIds = Object.keys(preferenceShortcutLabels) as AppShortcut[];

export function isAppShortcut(id: string): id is AppShortcut {
  return Object.prototype.hasOwnProperty.call(preferenceShortcutLabels, id);
}
const defaultKeys: Record<AppShortcut, string> = {
  quickNote: 'Mod+N', quickRecording: 'Mod+Shift+R', quickSwitcher: 'Mod+O', search: 'Mod+P', palette: 'Mod+Shift+P', settings: 'Mod+,',
  sidebar: 'Mod+B', save: 'Mod+S', preview: 'Mod+/', splitPreview: 'Mod+Shift+/', knowledge: 'Mod+1',
  writing: 'Mod+2', reading: 'Mod+3', focus: 'Mod+Shift+F', closeTab: 'Mod+W', reopenTab: 'Mod+Shift+T',
  nextTab: 'Ctrl+Tab', previousTab: 'Ctrl+Shift+Tab', splitEditor: 'Mod+\\',
};

/** 编辑器与原生菜单所需的组合；应用默认键在对应场景可复用其中的组合。 */
export const RESERVED_KEYBINDINGS = [
  { key: 'F1', label: '使用指南' },
  { key: 'Mod+B', label: '粗体' },
  { key: 'Mod+W', label: '关闭窗口' },
  { key: 'Mod+Z', label: '撤销' },
  { key: 'Mod+Shift+Z', label: '重做' },
  { key: 'Mod+Y', label: '重做' },
  { key: 'Mod+A', label: '全选' },
  { key: 'Mod+C', label: '复制' },
  { key: 'Mod+V', label: '粘贴' },
  { key: 'Mod+X', label: '剪切' },
  { key: 'Mod+F', label: '查找' },
  { key: 'Mod+H', label: '替换或隐藏窗口' },
  { key: 'Mod+I', label: '斜体' },
  { key: 'Mod+E', label: '行内代码' },
  { key: 'Mod+K', label: '插入链接' },
  { key: 'Mod+Shift+X', label: '删除线' },
  { key: 'Ctrl+Space', label: '补全' },
  { key: 'Mod+Enter', label: '提交公式或插入行' },
  { key: 'Mod+Shift+Enter', label: '在上方插入行' },
  { key: 'Mod+Alt+Left', label: '在左侧插入列' },
  { key: 'Mod+Alt+Right', label: '在右侧插入列' },
  { key: 'Alt+Up', label: '上移段落' },
  { key: 'Alt+Down', label: '下移段落' },
  { key: 'Mod+Shift+M', label: 'LaTeX 诊断面板' },
  { key: 'F8', label: '跳到下一处 LaTeX 诊断' },
  { key: 'Mod+Alt+[', label: '折叠' },
  { key: 'Mod+Alt+]', label: '展开' },
  { key: 'Mod+Q', label: '退出应用' },
  { key: 'Mod+M', label: '最小化窗口' },
  { key: 'Mod+=', label: '放大' },
  { key: 'Mod+-', label: '缩小' },
  { key: 'Mod+0', label: '重置缩放' },
  { key: 'Mod+Alt+I', label: '开发者工具' },
  { key: 'Ctrl+Shift+I', label: '开发者工具' },
  { key: 'Alt+F4', label: '关闭窗口' },
];

function defaultBindings(id: AppShortcut, platform: Platform): ParsedKeybinding[] {
  const key = defaultKeys[id];
  const binding = parseKeybinding(key, platform)!;
  // 保留原来默认快捷键同时识别 Ctrl 和 Command 的行为。
  return key.startsWith('Mod+') ? [binding, { ...binding, ctrl: !binding.ctrl, meta: !binding.meta }] : [binding];
}

export interface AppShortcutBinding {
  bindings: ParsedKeybinding[];
  choices: ShortcutChoice[];
  conflict?: string;
}

export interface ShortcutChoice {
  key: string;
  label: string;
  conflict?: string;
}

export function shortcutValues(value: PreferenceShortcutBinding | undefined): readonly string[] {
  if (value === undefined) return ['default'];
  if (value === null) return [];
  return typeof value === 'string' ? [value] : value;
}

export function resolveAppShortcuts(overrides: ShortcutOverrides, platform: Platform): Record<AppShortcut, AppShortcutBinding> {
  const owners = new Map<string, string>();
  for (const { key, label } of RESERVED_KEYBINDINGS) owners.set(keybindingId(parseKeybinding(key, platform)!), label);
  const fixed = new Set(owners.keys());
  const resolved = {} as Record<AppShortcut, AppShortcutBinding>;
  const claim = (id: AppShortcut, bindings: ParsedKeybinding[]) => {
    resolved[id].bindings.push(...bindings);
    for (const binding of bindings) owners.set(keybindingId(binding), preferenceShortcutLabels[id]);
  };
  for (const id of appShortcutIds) {
    resolved[id] = { bindings: [], choices: [] };
    if (shortcutValues(overrides[id]).includes('default')) claim(id, defaultBindings(id, platform));
  }
  for (const id of appShortcutIds) {
    for (const key of shortcutValues(overrides[id])) {
      if (key === 'default') {
        resolved[id].choices.push({ key, label: formatKeybinding(defaultBindings(id, platform)[0]!, platform) });
        continue;
      }
      const binding = parseKeybinding(key, platform);
      const conflict = binding ? owners.get(keybindingId(binding)) : '当前平台无法使用此组合';
      if (binding && !conflict) claim(id, [binding]);
      if (conflict) resolved[id].conflict ??= conflict;
      resolved[id].choices.push({ key, label: binding ? formatKeybinding(binding, platform) : key, conflict });
    }
  }
  for (const id of appShortcutIds) {
    const conflict = resolved[id].conflict;
    if (conflict && !resolved[id].bindings.length) {
      claim(id, defaultBindings(id, platform).filter((binding) => {
        const key = keybindingId(binding);
        return !owners.has(key) || fixed.has(key);
      }));
    }
  }
  return resolved;
}

export function shouldIgnoreShortcut(event: KeyboardEvent): boolean {
  return event.defaultPrevented || event.isComposing || event.getModifierState('AltGraph') ||
    (event.target instanceof Element && !!event.target.closest('[data-shortcut-recorder]'));
}

export function matchesAppShortcut(binding: AppShortcutBinding, event: KeyboardEvent): boolean {
  const code = event.code || keyCode(event.key.toLowerCase()) || '';
  if (event.code) return binding.bindings.some((parsed) => matchesKeyboardEvent(parsed, event));
  return binding.bindings.some((parsed) => matchesKeyboardEvent(parsed, {
    code, ctrlKey: event.ctrlKey, metaKey: event.metaKey, altKey: event.altKey, shiftKey: event.shiftKey,
  }));
}

export function recordKeybinding(event: KeyboardEvent, platform: Platform): string | null {
  if (event.isComposing || event.getModifierState('AltGraph') ||
      (!event.metaKey && !event.ctrlKey && !/^F\d+$/u.test(event.code))) return null;
  return portableKeybinding({ code: event.code, ctrl: event.ctrlKey, meta: event.metaKey, alt: event.altKey, shift: event.shiftKey }, platform);
}

export function portableKeybinding(binding: ParsedKeybinding, platform: Platform): string | null {
  const symbol = /^(?:Key[A-Z]|Digit[0-9]|F(?:[1-9]|1[0-2]))$/u.test(binding.code)
    ? keyLabel(binding.code) : Object.keys(NAMED_KEYS).find((key) => NAMED_KEYS[key]?.code === binding.code);
  if (!symbol) return null;
  const text = [binding.ctrl && (platform === 'mac' || binding.meta ? 'Ctrl' : 'Mod'),
    binding.meta && (platform === 'mac' && !binding.ctrl ? 'Mod' : 'Meta'),
    binding.alt && 'Alt', binding.shift && 'Shift', symbol].filter(Boolean).join('+');
  return parseKeybinding(text, platform) ? text : null;
}
export interface KeybindingEntry {
  pluginId: PluginId;
  pluginName: string;
  binding: PluginKeybinding;
  commandTitle: string;
  shortcutId?: string;
  fromManifest?: boolean;
}

export function pluginCommandShortcutId(source: PluginSource, pluginId: string, commandId: string): string {
  return `plugin:${source}:${pluginId}:${commandId}`;
}

export function pluginShortcutEntries(command: { pluginId: PluginId; pluginName: string; title: string; commandId: string; shortcutId: string },
  defaults: readonly PluginKeybinding[], value: PreferenceShortcutBinding | undefined): KeybindingEntry[] {
  // 为编辑器命令新增快捷键时保留编辑器焦点限制。
  const when = defaults.some((binding) => binding.when === 'editorFocus') ? 'editorFocus' : undefined;
  const details = { pluginId: command.pluginId, pluginName: command.pluginName, commandTitle: command.title, shortcutId: command.shortcutId };
  return shortcutValues(value).flatMap<KeybindingEntry>((key) => key === 'default'
    ? defaults.map((binding) => ({ ...details, binding, fromManifest: true }))
    : [{ ...details, binding: { command: command.commandId, key, when }, fromManifest: false }]);
}

export interface ResolvedKeybinding extends KeybindingEntry {
  parsed: ParsedKeybinding;
  /** 显示用文字 */
  label: string;
  /** 与之冲突而未生效的原因；为空表示生效 */
  conflict: string | null;
}

/**
 * 计算当前平台下各插件快捷键是否生效（entries 应按插件 ID 排序，靠前者优先）
 */
export function resolveKeybindings(entries: readonly KeybindingEntry[], platform: Platform, overrides: ShortcutOverrides = {}): ResolvedKeybinding[] {
  const owners = new Map<string, string>();
  for (const reserved of RESERVED_KEYBINDINGS) {
    const parsed = parseKeybinding(reserved.key, platform);
    if (parsed) owners.set(keybindingId(parsed), `应用快捷键「${reserved.label}」`);
  }
  const appCommands = resolveAppShortcuts(overrides, platform);
  for (const id of appShortcutIds) {
    for (const binding of appCommands[id].bindings) owners.set(keybindingId(binding), `应用快捷键「${preferenceShortcutLabels[id]}」`);
  }

  const result: ResolvedKeybinding[] = [];
  for (const entry of entries) {
    const parsed = parseKeybinding(keybindingText(entry.binding, platform), platform);
    if (!parsed) continue;
    const id = keybindingId(parsed);
    const owner = owners.get(id);
    if (!owner) owners.set(id, `插件「${entry.pluginName}」的命令「${entry.commandTitle}」`);
    result.push({
      ...entry,
      parsed,
      label: formatKeybinding(parsed, platform),
      conflict: owner ? `与${owner}冲突，未生效` : null,
    });
  }
  return result;
}
