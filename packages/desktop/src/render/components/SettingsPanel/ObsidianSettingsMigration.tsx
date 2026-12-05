import React, { useState } from 'react';
import { parseObsidianAppearance } from '@code-reader/vault-views/obsidian-appearance';
import { ipcErrorMessage } from '../../lib/utils/ipc-error';
import { layoutNameKey, updateWorkspaceLayouts, type WorkspaceLayoutSnapshot } from '../../lib/layout/workspace-layouts';
import { translateObsidianLayouts } from '../../lib/transfer/obsidian-layouts';
import { parseObsidianHotkeys } from '../../lib/transfer/obsidian-preferences';
import { shortcutSettings } from '../../services/shortcutSettings';
import { loadThemeFromStorage, writeThemeToStorage } from '../../theme/ThemeProvider';
import { createCustomAccent, DEFAULT_THEME_CONFIG } from '../../theme/theme-config';
import styles from './SettingsPanel.module.scss';

interface Props {
  scope: string;
  notes: readonly { id: string; path: string }[];
  captureLayout(): WorkspaceLayoutSnapshot;
}

const modeNames = { system: '跟随系统', light: '浅色', dark: '深色' };
type Preview = Pick<ReturnType<typeof parseObsidianAppearance>, 'appearance'> &
  Pick<ReturnType<typeof parseObsidianHotkeys>, 'shortcuts'> & Pick<ReturnType<typeof translateObsidianLayouts>, 'layouts'>;

export function ObsidianSettingsMigration({ scope, notes, captureLayout }: Props) {
  const [profiles, setProfiles] = useState<string[]>([]);
  const [profile, setProfile] = useState('');
  const [preview, setPreview] = useState<Preview>();
  const [issues, setIssues] = useState<string[]>([]);
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);

  async function read() {
    setBusy(true); setPreview(undefined); setIssues([]); setStatus('');
    try {
      if (!profiles.length) {
        const names = await window.electron.workspace.listObsidianProfiles(scope);
        if (!names.length) { setStatus('此知识库未找到 Obsidian 配置目录。'); return; }
        if (names.length > 1) { setProfiles(names); return; }
      }
      const files = await window.electron.workspace.readObsidianDesktopSettings(scope, profile || undefined);
      if (!files) return;
      const messages = [...files.issues];
      const result: Preview = { appearance: {}, shortcuts: [], layouts: [] };
      if (files.appearance) {
        try {
          const parsed = parseObsidianAppearance(files.appearance);
          result.appearance = parsed.appearance;
          messages.push(...parsed.issues);
        } catch (failure) { messages.push(ipcErrorMessage(failure)); }
      }
      if (files.hotkeys) {
        try {
          const parsed = parseObsidianHotkeys(files.hotkeys);
          result.shortcuts = parsed.shortcuts;
          messages.push(...parsed.issues);
        } catch { messages.push('无法解析 Obsidian 快捷键。'); }
      }
      const parsed = translateObsidianLayouts(files, notes, captureLayout());
      result.layouts = parsed.layouts;
      messages.push(...parsed.issues);
      setIssues(messages);
      setPreview(result);
      if (!Object.keys(result.appearance).length && !result.shortcuts.length && !result.layouts.length) setStatus('此配置没有可应用的设置。');
    } catch (failure) { setIssues([ipcErrorMessage(failure)]); }
    finally { setBusy(false); }
  }

  async function apply(kind: keyof Preview) {
    if (!preview || busy) return;
    setBusy(true); setStatus('');
    try {
      if ((await window.electron.workspace.getCurrent()).id !== scope) throw new Error('知识库已切换，请重新读取设置。');
      if (kind === 'appearance') {
        const { mode, accent } = preview.appearance;
        const theme = loadThemeFromStorage() ?? DEFAULT_THEME_CONFIG;
        writeThemeToStorage({ ...theme, ...(mode ? { mode, pluginTheme: undefined } : {}),
          ...(accent ? { customAccent: createCustomAccent(accent) } : {}) });
        window.dispatchEvent(new Event('code-reader:profile-theme'));
        setStatus('已应用 Obsidian 外观设置。');
      } else if (kind === 'shortcuts') {
        let applied = 0;
        const conflicts: string[] = [];
        for (const { id, label, binding } of preview.shortcuts) {
          try { shortcutSettings.set(id, binding); applied++; }
          catch (failure) { conflicts.push(`${label}：${ipcErrorMessage(failure)}`); }
        }
        setIssues((current) => [...new Set([...current, ...conflicts])]);
        setStatus(`已应用 ${applied} 项快捷键。`);
      } else {
        let added = 0;
        updateWorkspaceLayouts(scope, (existing) => {
          const names = new Set(existing.map(({ name }) => layoutNameKey(name)));
          const candidates = preview.layouts.filter(({ name }) => !names.has(layoutNameKey(name)));
          added = candidates.length;
          return [...existing, ...candidates.map((layout) => ({ ...layout, id: crypto.randomUUID() }))];
        });
        setStatus(`已添加 ${added} 个工作区布局，可从菜单中的工作区布局加载。`);
      }
    } catch (failure) { setIssues((current) => [...current, ipcErrorMessage(failure)]); }
    finally { setBusy(false); }
  }

  const { mode, accent } = preview?.appearance ?? {};
  return <section className={styles.section} aria-label="Obsidian 设置迁移">
    <h3 className={styles.sectionTitle}>Obsidian 设置迁移</h3>
    {profiles.length > 1 && <label>Obsidian 配置目录<select disabled={busy} value={profile} onChange={(event) => {
      setProfile(event.currentTarget.value); setPreview(undefined); setIssues([]); setStatus('');
    }}>
      <option value="" disabled>请选择配置目录</option>
      {profiles.map((name) => <option key={name}>{name}</option>)}
    </select></label>}
    <button className={styles.actionButton} type="button" disabled={busy || (!!profiles.length && !profile)} onClick={() => void read()}>
      {busy ? '正在处理…' : '读取当前知识库的 Obsidian 设置'}
    </button>
    {(mode || accent) && <div className={styles.sectionDescription}>
      <p>{[mode && modeNames[mode], accent].filter(Boolean).join(' · ')}</p>
      <button className={styles.actionButton} type="button" disabled={busy} onClick={() => void apply('appearance')}>应用外观</button>
    </div>}
    {!!preview?.shortcuts.length && <div className={styles.sectionDescription}>
      <ul>{preview.shortcuts.map(({ id, label, binding }) => <li key={id}>{label} · {binding === null ? '禁用' :
        Array.isArray(binding) ? binding.join(' / ') : binding}</li>)}</ul>
      <button className={styles.actionButton} type="button" disabled={busy} onClick={() => void apply('shortcuts')}>应用快捷键</button>
    </div>}
    {!!preview?.layouts.length && <div className={styles.sectionDescription}>
      <ul>{preview.layouts.map(({ name }) => <li key={name}>{name}</li>)}</ul>
      <button className={styles.actionButton} type="button" disabled={busy} onClick={() => void apply('layouts')}>添加工作区布局</button>
    </div>}
    {status && <p role="status">{status}</p>}
    {!!issues.length && <ul>{issues.map((issue, index) => <li key={index}>{issue}</li>)}</ul>}
  </section>;
}
