import { AutomaticPreferenceSync } from '@code-reader/vault-sync/preference-auto';
import { ACCENT_COLORS, DEFAULT_FONTS, DEFAULT_THEME_CONFIG, createCustomAccent, getAccentColor, type FontConfig } from '../theme/theme-config';
import { loadThemeFromStorage, writeThemeToStorage } from '../theme/ThemeProvider';
import { loadPageSettings, normalizePageSettings, savePageSettings } from '../lib/editor/page-settings';
import { loadReadingSettings, normalizeReadingSettings, saveReadingSettings } from '../lib/reading/reading-settings';
import { shortcutSettings } from './shortcutSettings';
import { pluginService } from './pluginService';

export function preferenceFonts(raw: Record<string, unknown>): FontConfig {
  const family = (key: 'fontFamily' | 'editorFontFamily') => {
    const value = raw[key];
    return typeof value === 'string' && value.length <= 240 && /^[\p{L}\p{N} ,"'_-]+$/u.test(value) ? value : DEFAULT_FONTS[key];
  };
  const bounded = (key: 'fontSize' | 'editorFontSize' | 'lineHeight' | 'editorLineHeight', min: number, max: number) => {
    const value = raw[key];
    return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max ? value : DEFAULT_FONTS[key];
  };
  return {
    fontFamily: family('fontFamily'), fontSize: bounded('fontSize', 12, 18), lineHeight: bounded('lineHeight', 1, 3),
    editorFontFamily: family('editorFontFamily'), editorFontSize: bounded('editorFontSize', 12, 24),
    editorLineHeight: bounded('editorLineHeight', 1, 3),
  };
}

const theme = () => loadThemeFromStorage() ?? DEFAULT_THEME_CONFIG;

export const automaticPreferences = new AutomaticPreferenceSync({
  prepare: async (sections) => {
    if (sections.includes('pluginConfiguration')) await pluginService.refreshConfigurationProfile();
  },
  capture: () => {
    const config = theme();
    return {
      appearance: { mode: config.mode, accent: (config.customAccent ?? getAccentColor(config.accentColorId)).primary.toLowerCase(),
        reduceMotion: config.reduceMotion },
      desktop: { fonts: { ...config.fonts }, reading: { ...loadReadingSettings() }, writing: { ...loadPageSettings() },
        reduceTransparency: config.reduceTransparency, pluginTheme: config.pluginTheme ?? null },
      shortcuts: shortcutSettings.profile(),
      pluginConfiguration: pluginService.configurationProfile(),
    };
  },
  apply: async (data, sections, local) => {
    if (sections.includes('pluginConfiguration') && data.pluginConfiguration) {
      await pluginService.applyConfigurationProfile(data.pluginConfiguration, local.pluginConfiguration);
    }
    const current = theme();
    const view = sections.includes('appearance') ? data.appearance : undefined;
    const layout = sections.includes('desktop') ? data.desktop : undefined;
    const preset = view && ACCENT_COLORS.find(({ primary }) => primary.toLowerCase() === view.accent);
    if (sections.includes('shortcuts') && data.shortcuts) shortcutSettings.applyProfile(data.shortcuts);
    if (!view && !layout) return;
    if (layout) {
      saveReadingSettings(normalizeReadingSettings(layout.reading));
      savePageSettings(normalizePageSettings(layout.writing));
      window.dispatchEvent(new Event('code-reader:profile-layout'));
    }
    writeThemeToStorage({ ...current,
      ...(view ? { mode: view.mode, reduceMotion: view.reduceMotion, accentColorId: preset?.id ?? current.accentColorId,
        customAccent: preset ? undefined : createCustomAccent(view.accent) } : {}),
      ...(layout ? { fonts: preferenceFonts(layout.fonts), reduceTransparency: layout.reduceTransparency, pluginTheme: layout.pluginTheme ?? undefined } : {}),
    });
    window.dispatchEvent(new Event('code-reader:profile-theme'));
  },
  credentials: (binding) => window.electron.sync.preferenceCredentials('load', binding),
  saveCredentials: (binding, secret) => window.electron.sync.preferenceCredentials('save', binding, secret),
  clearCredentials: () => window.electron.sync.preferenceCredentials('clear'),
  issue: (endpoint, session) => window.electron.sync.requestHub(endpoint, { action: 'issuePreferenceDevice', session }),
  revoke: (endpoint, token) => window.electron.sync.requestHub(endpoint, { action: 'revokePreferenceDevice', token }),
  read: (endpoint, session) => window.electron.sync.requestHub(endpoint, { action: 'readPreferences', session }),
  write: (endpoint, session, revision, payload) => window.electron.sync.requestHub(endpoint, { action: 'savePreferences', session, revision, payload }),
});
