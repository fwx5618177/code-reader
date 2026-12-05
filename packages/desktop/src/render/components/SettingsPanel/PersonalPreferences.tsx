import React, { useRef, useState, useSyncExternalStore } from 'react';
import { openUserPreferences, sealUserPreferences, type DesktopPreferences, type UserPreferences } from '@code-reader/vault-sync/preferences';
import type { SyncHubAccount } from '@code-reader/vault-sync/hub';
import { canRenewAutomaticPreferences, type AutomaticPreferenceSection } from '@code-reader/vault-sync/preference-auto';
import { useTheme } from '../../theme';
import { automaticPreferences, preferenceFonts } from '../../services/automaticPreferences';
import { loadPageSettings, normalizePageSettings, savePageSettings } from '../../lib/editor/page-settings';
import { loadReadingSettings, normalizeReadingSettings, saveReadingSettings } from '../../lib/reading/reading-settings';
import { pluginService, type PluginPreferenceRestoreResult } from '../../services/pluginService';
import { shortcutSettings } from '../../services/shortcutSettings';
import styles from './SettingsPanel.module.scss';
import dataStyles from './DataSettings.module.scss';

interface LoadedPreferences {
  revision: string | null;
  updatedAt?: number;
  data: UserPreferences;
}

const appearanceLabels = { system: '跟随系统', light: '浅色', dark: '深色' };

export function PersonalPreferences({ endpoint, login, disabled }: { endpoint: string; login: SyncHubAccount; disabled: boolean }) {
  const theme = useTheme();
  const automatic = useSyncExternalStore(automaticPreferences.subscribe, automaticPreferences.snapshot);
  const [passphrase, setPassphrase] = useState('');
  const [loaded, setLoaded] = useState<LoadedPreferences | null>(null);
  const currentBinding = automatic.binding?.account === login.account && automatic.binding.endpoint === endpoint ? automatic.binding : null;
  const [appearance, setAppearance] = useState(currentBinding?.sections.includes('appearance') ?? true);
  const [desktop, setDesktop] = useState(currentBinding?.sections.includes('desktop') ?? true);
  const [shortcuts, setShortcuts] = useState(currentBinding?.sections.includes('shortcuts') ?? false);
  const [configuration, setConfiguration] = useState(currentBinding?.sections.includes('pluginConfiguration') ?? false);
  const [plugins, setPlugins] = useState(false);
  const [pluginReport, setPluginReport] = useState<PluginPreferenceRestoreResult[]>([]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const running = useRef(false);
  const locked = disabled || busy;

  async function run(operation: () => void | Promise<void>) {
    if (running.current || disabled) return;
    running.current = true;
    setBusy(true);
    setMessage('');
    setError('');
    try { await operation(); }
    catch (failure) { setError(failure instanceof Error ? failure.message : '偏好同步操作失败'); }
    finally { running.current = false; setBusy(false); }
  }

  function load() {
    void run(async () => {
      setLoaded(null);
      setPluginReport([]);
      const saved = await window.electron.sync.requestHub(endpoint, { action: 'readPreferences', session: login.session });
      setLoaded(saved ? { revision: saved.revision, updatedAt: saved.updatedAt,
        data: await openUserPreferences(login.account, passphrase, saved.payload) } : { revision: null, data: {} });
    });
  }

  function captureDesktop(): DesktopPreferences {
    return {
      fonts: { ...theme.config.fonts }, reading: { ...loadReadingSettings() }, writing: { ...loadPageSettings() },
      reduceTransparency: theme.config.reduceTransparency, pluginTheme: theme.config.pluginTheme ?? null,
    };
  }

  function publish() {
    if (!loaded || (!appearance && !desktop && !shortcuts && !plugins && !configuration)) return;
    void run(async () => {
      const data: UserPreferences = { ...loaded.data };
      if (appearance) data.appearance = { mode: theme.config.mode, accent: theme.computed.accent.primary, reduceMotion: theme.config.reduceMotion };
      if (desktop) data.desktop = captureDesktop();
      if (shortcuts) data.shortcuts = { ...loaded.data.shortcuts, ...shortcutSettings.profile() };
      if (plugins) data.plugins = await pluginService.exportPreferences();
      if (configuration) {
        await pluginService.refreshConfigurationProfile();
        const profile = { ...loaded.data.pluginConfiguration, ...pluginService.configurationProfile() };
        if (Object.keys(profile).length) data.pluginConfiguration = profile;
      }
      const payload = await sealUserPreferences(login.account, passphrase, data);
      const result = await window.electron.sync.requestHub(endpoint, { action: 'savePreferences', session: login.session,
        revision: loaded.revision, payload });
      setLoaded({ revision: result.revision, updatedAt: result.updatedAt, data });
      setMessage('本机偏好已保存到账号。');
    });
  }

  function apply() {
    if (!loaded) return;
    void run(async () => {
      const view = appearance ? loaded.data.appearance : undefined;
      const layout = desktop ? loaded.data.desktop : undefined;
      if (shortcuts && loaded.data.shortcuts) shortcutSettings.applyProfile(loaded.data.shortcuts);
      if (layout) {
        const previous = loadReadingSettings();
        saveReadingSettings(normalizeReadingSettings(layout.reading));
        try { savePageSettings(normalizePageSettings(layout.writing)); }
        catch (failure) { saveReadingSettings(previous); throw failure; }
        window.dispatchEvent(new Event('code-reader:profile-layout'));
      }
      if (view) {
        theme.setThemeMode(view.mode);
        const preset = theme.accentColors.find((accent) => accent.primary.toLowerCase() === view.accent);
        if (preset) theme.setAccentColor(preset.id);
        else theme.setCustomAccentColor(view.accent);
        theme.setReduceMotion(view.reduceMotion);
      }
      const report = plugins && loaded.data.plugins?.length ? await pluginService.restorePreferences(loaded.data.plugins) : [];
      setPluginReport(report);
      const applied = configuration && loaded.data.pluginConfiguration ? await pluginService.applyConfigurationProfile(loaded.data.pluginConfiguration) : null;
      const availableThemes = pluginService.getSnapshot().contributions.themes;
      const missingTheme = layout?.pluginTheme && !availableThemes.some(({ key }) => key === layout.pluginTheme);
      if (layout) {
        theme.setFonts(preferenceFonts(layout.fonts));
        theme.setReduceTransparency(layout.reduceTransparency);
        if (!missingTheme) theme.setPluginTheme(layout.pluginTheme ?? undefined);
      }
      const summary = missingTheme ? '偏好已应用。当前设备还未启用档案中的插件主题。' : '偏好已应用到本机。';
      const restored = report.filter((result) => !result.error).length;
      const pluginStatus = report.length ? ` 插件已还原 ${restored}/${report.length} 项。` : '';
      const configStatus = applied ? ` 插件配置已应用 ${applied.applied} 项，跳过 ${applied.skipped} 项。` : '';
      setMessage(`${summary}${pluginStatus}${configStatus}`);
    });
  }

  const remote = loaded?.data;
  const renewing = automatic.binding && canRenewAutomaticPreferences(automatic.binding, endpoint, login.account);
  const sections: AutomaticPreferenceSection[] = [];
  if (appearance) sections.push('appearance');
  if (desktop) sections.push('desktop');
  if (shortcuts) sections.push('shortcuts');
  if (configuration) sections.push('pluginConfiguration');
  return <div className={dataStyles.preview} aria-label="个人偏好同步">
    <p>用独立偏好口令加密，其他设备登录同一账号后可读取。</p>
    <input className={styles.settingInput} aria-label="偏好加密口令" placeholder="偏好加密口令（至少 12 个字符）"
      type="password" autoComplete="off" maxLength={256} value={passphrase} disabled={locked} onChange={(event) => {
        setPassphrase(event.target.value); setLoaded(null); setPluginReport([]); setMessage(''); setError('');
      }} />
    <div className={dataStyles.actions}>
      <button type="button" className={styles.actionButton} disabled={locked || passphrase.trim().length < 12}
        onClick={load}>读取远端偏好</button>
    </div>
    {loaded && <>
      <p>{loaded.updatedAt === undefined ? '账号暂无偏好档案。' : `远端更新于 ${new Date(loaded.updatedAt).toLocaleString()}`}</p>
      {remote?.appearance && <p>外观 · {appearanceLabels[remote.appearance.mode]} · {remote.appearance.accent}</p>}
      {remote?.desktop && <p>桌面排版 · 写作 {normalizePageSettings(remote.desktop.writing).fontSize}px · 阅读 {normalizeReadingSettings(remote.desktop.reading).fontSize}px</p>}
      {remote?.shortcuts && <p>远端快捷键 · {Object.values(remote.shortcuts).filter((value) => value !== 'default').length} 项自定义</p>}
      <div className={styles.syncScopeTypes} role="group" aria-label="偏好同步范围">
        <label><input type="checkbox" checked={appearance} disabled={locked} onChange={(event) => setAppearance(event.target.checked)} />外观</label>
        <label><input type="checkbox" checked={desktop} disabled={locked} onChange={(event) => setDesktop(event.target.checked)} />桌面排版与插件主题</label>
        <label><input type="checkbox" checked={shortcuts} disabled={locked} onChange={(event) => setShortcuts(event.target.checked)} />桌面快捷键</label>
        <label><input type="checkbox" checked={configuration} disabled={locked} onChange={(event) => setConfiguration(event.target.checked)} />插件配置</label>
        <label><input type="checkbox" checked={plugins} disabled={locked} onChange={(event) => setPlugins(event.target.checked)} />插件安装与启用状态</label>
      </div>
      {plugins && remote?.plugins && <details className={styles.preferencePlugins} open>
        <summary>远端插件 · {remote.plugins.length} 项</summary>
        <ul aria-label="远端插件清单">{remote.plugins.map((entry) => <li key={entry.id}>
          {entry.id} · v{entry.version} · {entry.enabled ? '启用' : '停用'}
        </li>)}</ul>
      </details>}
      {configuration && remote?.pluginConfiguration && <details className={styles.preferencePlugins}>
        <summary>远端插件配置 · {Object.keys(remote.pluginConfiguration).length} 项</summary>
        <ul aria-label="远端插件配置">{Object.entries(remote.pluginConfiguration).map(([id, value]) => {
          const [, , plugin, , name] = id.split(':');
          const label = value === null ? '恢复默认' : typeof value === 'boolean' ? (value ? '开启' : '关闭') : String(value);
          return <li key={id}>{plugin} · {name} · {label}</li>;
        })}</ul>
      </details>}
      <div className={dataStyles.actions}>
        <button type="button" className={styles.actionButton} disabled={locked || !(sections.length || plugins)} onClick={publish}>保存本机偏好</button>
        <button type="button" className={styles.actionButton}
          disabled={locked || !(appearance && remote?.appearance || desktop && remote?.desktop || shortcuts && remote?.shortcuts ||
            plugins && remote?.plugins?.length || configuration && remote?.pluginConfiguration)}
          onClick={apply}>应用远端偏好</button>
      </div>
      {(!automatic.binding || renewing) && sections.length > 0 && <div className={dataStyles.actions}>
        <button type="button" className={styles.actionButton} disabled={locked}
          onClick={() => void run(() => automaticPreferences.enable(endpoint, login.account, login.session, passphrase, sections))}>
          {renewing ? '重新授权自动偏好同步' : '开启自动偏好同步'}
        </button>
        <p>{renewing ? '继续合并上次同步后的偏好改动。' : '首次以远端已有偏好为准。插件安装与授权需手动确认。'}</p>
      </div>}
      {currentBinding && !renewing && <button type="button" className={styles.actionButton}
        disabled={locked || !sections.length || sections.join(',') === currentBinding.sections.join(',')}
        onClick={() => void run(async () => {
          await automaticPreferences.setSections(endpoint, login.account, sections);
          setMessage('已更新本机自动同步范围。');
        })}>更新自动同步范围</button>}
    </>}
    {pluginReport.some(({ error }) => error) && <ul aria-label="暂未还原的插件" className={styles.preferencePlugins}>
      {pluginReport.filter(({ error }) => error).map(({ id, error }) => <li key={id}>{id} · {error}</li>)}
    </ul>}
    {busy && <p role="status">正在处理偏好档案…</p>}
    {message && <p role="status">{message}</p>}
    {error && <p role="alert">{error}</p>}
  </div>;
}
