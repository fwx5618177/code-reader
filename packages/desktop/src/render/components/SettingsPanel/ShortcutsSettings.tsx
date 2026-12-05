import React, { useEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent } from 'react';
import { preferenceShortcutLabels, type PreferenceShortcutBinding } from '@code-reader/vault-sync/preferences';
import { appShortcutIds, currentPlatform, keybindingId, parseKeybinding, pluginShortcutEntries, portableKeybinding,
  recordKeybinding, resolveAppShortcuts, resolveKeybindings, shortcutValues, type ShortcutChoice } from '../../lib/plugins/keybindings';
import { pluginService, type ContributedCommand } from '../../services/pluginService';
import { shortcutSettings } from '../../services/shortcutSettings';
import styles from './SettingsPanel.module.scss';

interface EditableChoice extends ShortcutChoice {
  fromManifest?: boolean;
}

interface ShortcutRow {
  id: string;
  label: string;
  plugin?: ContributedCommand & { shortcutId: string };
  choices: EditableChoice[];
}

function packed(keys: readonly string[]): PreferenceShortcutBinding {
  if (keys.length === 0) return null;
  return keys.length === 1 ? keys[0]! : keys;
}

export function ShortcutsSettings() {
  const overrides = useSyncExternalStore(shortcutSettings.subscribe, shortcutSettings.snapshot);
  const { commands, keybindings } = useSyncExternalStore(pluginService.subscribe, pluginService.getSnapshot).contributions;
  const [query, setQuery] = useState('');
  const [recording, setRecording] = useState<{ id: string; append: boolean } | null>(null);
  const [feedback, setFeedback] = useState<{ id: string; message: string } | null>(null);
  const captureInput = useRef<HTMLInputElement>(null);
  const recordButtons = useRef(new Map<string, HTMLButtonElement>());
  const platform = currentPlatform();
  const resolved = resolveAppShortcuts(overrides, platform);
  const pluginBindings = new Map<string, typeof keybindings>();
  for (const entry of keybindings) {
    if (!entry.shortcutId) continue;
    const list = pluginBindings.get(entry.shortcutId) ?? [];
    list.push(entry);
    pluginBindings.set(entry.shortcutId, list);
  }
  const appRows: ShortcutRow[] = appShortcutIds.map((id) => ({ id, label: preferenceShortcutLabels[id], choices: resolved[id].choices }));
  const pluginRows: ShortcutRow[] = commands.flatMap((command) => {
    const id = command.shortcutId;
    if (!id) return [];
    const choices: EditableChoice[] = (pluginBindings.get(id) ?? []).map((entry) => ({
      key: entry.fromManifest ? portableKeybinding(entry.parsed, platform) ?? entry.binding.key : entry.binding.key,
      label: entry.label,
      conflict: entry.conflict ?? undefined,
      fromManifest: entry.fromManifest,
    }));
    const values = shortcutValues(overrides[id]);
    for (const key of values) {
      if (key !== 'default' && !choices.some((choice) => !choice.fromManifest && choice.key === key)) {
        choices.push({ key, label: key, conflict: '当前平台无法使用此组合' });
      }
    }
    return [{ id, label: command.title, plugin: { ...command, shortcutId: id }, choices }];
  });

  useEffect(() => {
    if (recording) captureInput.current?.focus();
  }, [recording]);

  function stop(id: string) {
    setRecording(null);
    setFeedback(null);
    recordButtons.current.get(id)?.focus();
  }

  function update(id: string, value: PreferenceShortcutBinding | undefined) {
    try {
      shortcutSettings.set(id, value);
      stop(id);
    } catch (error) {
      setFeedback({ id, message: error instanceof Error ? error.message : '无法保存快捷键' });
    }
  }

  function remove(row: ShortcutRow, choice: EditableChoice) {
    if (choice.fromManifest) {
      const remaining = row.choices.filter((item) => item !== choice);
      update(row.id, packed([...new Set(remaining.map((item) => item.key))]));
    } else {
      update(row.id, packed(shortcutValues(overrides[row.id]).filter((key) => key !== choice.key)));
    }
  }

  function capture(row: ShortcutRow, event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'Tab' && !event.ctrlKey && !event.metaKey && !event.altKey) return;
    event.preventDefault();
    event.stopPropagation();
    const { id, plugin } = row;
    if (event.repeat || event.nativeEvent.isComposing) return;
    if (event.key === 'Escape') { stop(id); return; }
    if (['Control', 'Alt', 'Meta', 'Shift', 'AltGraph'].includes(event.key)) return;
    const value = recordKeybinding(event.nativeEvent, platform);
    if (!value) { setFeedback({ id, message: '请同时按下主修饰键和另一个键，或使用功能键。' }); return; }
    const binding = keybindingId(parseKeybinding(value, platform)!);
    const otherPlugin = keybindings.find((entry) => entry.shortcutId !== id && !entry.conflict && keybindingId(entry.parsed) === binding);
    if (otherPlugin) {
      setFeedback({ id, message: `与插件「${otherPlugin.pluginName}」的命令「${otherPlugin.commandTitle}」冲突` });
      return;
    }
    const append = recording?.append;
    const existing = row.choices.length > 0 ? shortcutValues(overrides[id]) : [];
    const commandBindings = plugin ? (pluginBindings.get(id) ?? []).filter((entry) => !entry.conflict).map((entry) => entry.parsed)
      : resolved[id as keyof typeof resolved].bindings;
    if (append && (existing.includes(value) || commandBindings.some((parsed) => keybindingId(parsed) === binding))) {
      setFeedback({ id, message: '该命令已使用这个快捷键。' });
      return;
    }
    if (plugin) {
      const [candidate] = resolveKeybindings(pluginShortcutEntries(plugin, [], value), platform, overrides);
      if (candidate?.conflict) { setFeedback({ id, message: candidate.conflict }); return; }
    }
    update(id, append ? packed([...existing, value]) : value);
  }

  function renderRow(row: ShortcutRow) {
    const { id, label, choices, plugin } = row;
    const editing = recording?.id === id;
    return <div key={id} role="group" aria-label={`快捷键 ${label}`} className={styles.shortcutItem}>
      <span className={styles.shortcutAction}>{label}
        {plugin && <span className={styles.sectionDescription}>{plugin.pluginName}</span>}
        {feedback?.id === id && <span role="alert" className={styles.shortcutConflict}>{feedback.message}</span>}
      </span>
      <div className={styles.shortcutActions}>
        {editing && <input className={styles.settingInput} ref={captureInput} data-shortcut-recorder
          value="" readOnly placeholder="按下新组合" aria-label={`录入 ${label} 快捷键`} onKeyDown={(event) => capture(row, event)} />}
        {!editing && (choices.length > 0 ? choices.map((choice, index) => (
          <div className={styles.shortcutChoice} key={`${choice.key}-${index}`}>
            <kbd className={styles.shortcutKey}>{choice.label}</kbd>
            <button type="button" className={styles.actionButton} aria-label={`移除 ${choice.label}`} onClick={() => remove(row, choice)}>移除</button>
            {choice.conflict && <span className={styles.shortcutConflict}>{plugin ? choice.conflict : `与「${choice.conflict}」冲突`}</span>}
          </div>
        )) : <span className={styles.sectionDescription}>{overrides[id] === null ? '已停用' : '未绑定'}</span>)}
        <button type="button" className={styles.actionButton} ref={(element) => {
          if (element) recordButtons.current.set(id, element);
          else recordButtons.current.delete(id);
        }} onClick={() => {
          if (editing) stop(id);
          else { setRecording({ id, append: true }); setFeedback(null); }
        }}>{editing ? '取消' : '添加'}</button>
        {!editing && choices.length > 0 && <button type="button" className={styles.actionButton} onClick={() => {
          setRecording({ id, append: false }); setFeedback(null);
        }}>{choices.length === 1 ? '更改' : '替换全部'}</button>}
        {choices.length > 0 && <button type="button" className={styles.actionButton} onClick={() => update(id, null)}>停用</button>}
        {overrides[id] !== undefined && overrides[id] !== 'default' && <button type="button" className={styles.actionButton}
          onClick={() => update(id, undefined)}>恢复默认</button>}
      </div>
    </div>;
  }

  const search = query.trim().toLocaleLowerCase();
  const matches = (row: ShortcutRow) => [row.label, row.plugin?.pluginName].some((name) => name?.toLocaleLowerCase().includes(search));
  const visibleApps = appRows.filter(matches);
  const visiblePlugins = pluginRows.filter(matches);
  return <div className={styles.settingsTab}>
    <div className={styles.section}>
      <input className={styles.settingInput} type="search" aria-label="搜索快捷键命令" placeholder="查找应用或插件命令"
        value={query} onChange={(event) => setQuery(event.currentTarget.value)} />
    </div>
    {visibleApps.length > 0 && <div className={styles.section}>
      <h3 className={styles.sectionTitle}>应用快捷键</h3>
      <div className={styles.shortcutsList}>{visibleApps.map(renderRow)}</div>
    </div>}
    {visiblePlugins.length > 0 && <div className={styles.section}>
      <h3 className={styles.sectionTitle}>插件命令</h3>
      <div className={styles.shortcutsList}>{visiblePlugins.map(renderRow)}</div>
    </div>}
    {visibleApps.length === 0 && visiblePlugins.length === 0 && <p className={styles.sectionDescription}>没有匹配的命令</p>}
  </div>;
}
