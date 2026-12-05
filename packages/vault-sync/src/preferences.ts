import { base64, fromBinary, oneChunk, toBinary, unbase64 } from './bytes.js';
import { ENCRYPTION_HEADER_BYTES, PREFERENCES_PAYLOAD_LIMIT } from './protocol.js';
import { deriveSyncKey, openEncryptedStream, sealStream, systemRandom } from './vault-crypto.js';

export interface PreferenceAppearance {
  mode: 'system' | 'light' | 'dark';
  accent: string;
  reduceMotion: boolean;
}

export interface DesktopPreferences {
  fonts: Record<string, unknown>;
  reading: Record<string, unknown>;
  writing: Record<string, unknown>;
  reduceTransparency: boolean;
  pluginTheme: string | null;
}

export interface UserPreferences {
  appearance?: PreferenceAppearance;
  desktop?: DesktopPreferences;
  plugins?: PreferencePlugin[];
  shortcuts?: Record<string, PreferenceShortcutBinding>;
  pluginConfiguration?: PreferencePluginConfiguration;
}

export type PreferenceShortcutBinding = string | readonly string[] | null;
export type PreferencePluginConfigurationValue = string | number | boolean | null;
export type PreferencePluginConfiguration = Record<string, PreferencePluginConfigurationValue>;

export function isPluginConfigurationProfileId(id: string): boolean {
  if (/\s/u.test(id)) return false;
  const [namespace, source, plugin, origin, property, extra] = id.split(':');
  if (namespace !== 'plugin' || extra !== undefined || !plugin || !/^[A-Za-z0-9][\w.-]{0,63}$/u.test(plugin) ||
      !property || !/^[A-Za-z][\w.-]{0,63}$/u.test(property)) return false;
  if (source === 'builtin' || source === 'catalog') return origin === 'shared';
  return source === 'user' && !!origin && /^[a-f0-9]{64}$/u.test(origin);
}

export function isPluginConfigurationProfileValue(value: unknown): value is PreferencePluginConfigurationValue {
  return value === null || typeof value === 'string' || typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value));
}

export function isShortcutProfileId(id: string): boolean {
  return id !== 'constructor' && id !== 'prototype' && !/\s/u.test(id) && (/^[a-z][a-zA-Z0-9]{1,47}$/u.test(id) ||
    /^plugin:(?:builtin|catalog|user):[A-Za-z0-9][\w.-]{0,63}:[A-Za-z][\w-]{0,63}$/u.test(id));
}

export function isShortcutProfileBinding(value: unknown): value is PreferenceShortcutBinding {
  const validKey = (key: unknown): key is string => typeof key === 'string' && key.length <= 64 && !/\s/u.test(key) &&
    /^(?:(?:Ctrl|Meta|Mod|Alt|Shift)\+)*(?:[A-Za-z0-9\[\];',.\/\\`=\-]+)$/u.test(key);
  return value === null || (Array.isArray(value)
    ? value.length > 0 && value.every(validKey) && new Set(value).size === value.length
    : validKey(value));
}

export const preferenceShortcutLabels = {
  quickNote: '快速输入', quickRecording: '快速录音', quickSwitcher: '快速切换笔记', search: '全局搜索', palette: '命令面板', settings: '设置', sidebar: '切换侧边栏',
  save: '保存', preview: '切换编辑与预览', splitPreview: '切换并排预览', knowledge: '知识库模式', writing: '写作模式',
  reading: '阅读模式', focus: '专注模式', closeTab: '关闭标签', reopenTab: '重新打开关闭的标签',
  nextTab: '切换到下一个标签', previousTab: '切换到上一个标签', splitEditor: '切换写作分栏',
} as const;

export interface PreferencePlugin {
  id: string;
  source: 'builtin' | 'catalog' | 'user';
  version: string;
  revision: string;
  archiveSha256?: string;
  enabled: boolean;
}

const sha256 = /^[0-9a-f]{64}$/u;
const magic = 'PRF1';
const envelope = 20;
const maxPlainBytes = (PREFERENCES_PAYLOAD_LIMIT / 4) * 3 - envelope - ENCRYPTION_HEADER_BYTES;

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('偏好档案格式无效');
  return value as Record<string, unknown>;
}

function keys(source: unknown, fields: readonly string[]): Record<string, unknown> {
  const record = object(source);
  return Object.fromEntries(fields.flatMap((field) => {
    const value = record[field];
    return typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))
      ? [[field, value]] : [];
  }));
}

function preferencesOf(raw: unknown): UserPreferences {
  const { appearance, desktop, plugins, shortcuts, pluginConfiguration } = object(raw);
  const result: UserPreferences = {};
  if (appearance !== undefined) {
    const { mode, accent, reduceMotion } = object(appearance);
    if (mode !== 'system' && mode !== 'light' && mode !== 'dark') throw new Error('偏好档案的主题模式无效');
    if (typeof accent !== 'string' || !/^#[0-9a-f]{6}$/iu.test(accent) || accent.length !== 7) throw new Error('偏好档案的强调色无效');
    if (typeof reduceMotion !== 'boolean') throw new Error('偏好档案的动画设置无效');
    result.appearance = { mode, accent: accent.toLowerCase(), reduceMotion };
  }
  if (desktop !== undefined) {
    const { fonts, reading, writing, reduceTransparency, pluginTheme } = object(desktop);
    if (typeof reduceTransparency !== 'boolean' || (pluginTheme !== null &&
        (typeof pluginTheme !== 'string' || !pluginTheme || pluginTheme.length > 200 || /[\u0000-\u001f\u007f]/u.test(pluginTheme)))) {
      throw new Error('偏好档案的桌面外观设置无效');
    }
    result.desktop = {
      fonts: keys(fonts, ['fontFamily', 'fontSize', 'lineHeight', 'editorFontFamily', 'editorFontSize', 'editorLineHeight']),
      reading: keys(reading, ['fontFamily', 'fontSize', 'lineWidth', 'lineHeight']),
      writing: keys(writing, ['background', 'ruleOpacity', 'contentWidth', 'fontFamily', 'fontSize', 'lineHeight', 'typewriter']),
      reduceTransparency, pluginTheme,
    };
  }
  if (plugins !== undefined) {
    if (!Array.isArray(plugins)) throw new Error('偏好档案的插件清单无效');
    const ids = new Set<string>();
    result.plugins = plugins.map((item) => {
      const { id, source, version, enabled, revision, archiveSha256 } = object(item);
      if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/u.test(id) || id.trim() !== id || ids.has(id) ||
          (source !== 'builtin' && source !== 'catalog' && source !== 'user') ||
          typeof version !== 'string' || !version.trim() || version.length > 100 || version.trim() !== version || /[\u0000-\u001f\u007f]/u.test(version) ||
          typeof enabled !== 'boolean' || typeof revision !== 'string' || revision.length !== 64 || !sha256.test(revision) ||
          (archiveSha256 !== undefined && (source !== 'user' || typeof archiveSha256 !== 'string' || archiveSha256.length !== 64 || !sha256.test(archiveSha256)))) {
        throw new Error('偏好档案的插件版本或摘要无效');
      }
      ids.add(id);
      return { id, source, version, enabled, revision, ...(archiveSha256 ? { archiveSha256 } : {}) };
    });
  }
  if (shortcuts !== undefined) {
    const entries = Object.entries(object(shortcuts));
    if (entries.length > 512) throw new Error('偏好档案的快捷键过多');
    result.shortcuts = {};
    for (const [id, binding] of entries) {
      if (!isShortcutProfileId(id) || !isShortcutProfileBinding(binding)) throw new Error('偏好档案的快捷键无效');
      result.shortcuts[id] = binding;
    }
  }
  if (pluginConfiguration !== undefined) {
    result.pluginConfiguration = {};
    for (const [id, value] of Object.entries(object(pluginConfiguration))) {
      if (!isPluginConfigurationProfileId(id) || !isPluginConfigurationProfileValue(value)) throw new Error('偏好档案的插件配置无效');
      result.pluginConfiguration[id] = value;
    }
  }
  if (!result.appearance && !result.desktop && !result.plugins && !result.shortcuts && !result.pluginConfiguration) {
    throw new Error('偏好档案没有可用内容');
  }
  return result;
}

async function profileKey(passphrase: string, salt: Uint8Array): Promise<Uint8Array> {
  if (passphrase.trim().length < 12 || passphrase.length > 256) throw new Error('偏好加密口令需要 12 至 256 个字符');
  return deriveSyncKey(passphrase, { algorithm: 'scrypt', salt: base64(salt), N: 1 << 15, r: 8, p: 1 });
}

export async function sealUserPreferences(account: string, passphrase: string, preferences: UserPreferences): Promise<string> {
  const data = preferencesOf(preferences);
  // 旧客户端遇到新版档案会拒绝编辑，避免覆盖自己无法保留的字段。
  const extendedShortcuts = data.shortcuts && Object.entries(data.shortcuts).some(([id, binding]) => id.startsWith('plugin:') || Array.isArray(binding));
  const version = data.pluginConfiguration ? 5 : extendedShortcuts ? 4 : data.shortcuts ? 3 : data.plugins ? 2 : 1;
  const plain = new TextEncoder().encode(JSON.stringify({ version, account, data }));
  if (plain.length > maxPlainBytes) throw new Error('偏好档案过大');
  const sealed = new Uint8Array(envelope + ENCRYPTION_HEADER_BYTES + plain.length);
  sealed.set(fromBinary(magic));
  const salt = systemRandom(envelope - magic.length);
  sealed.set(salt, magic.length);
  const key = await profileKey(passphrase, salt);
  try {
    await sealStream(key, oneChunk(plain), async (bytes, offset) => { sealed.set(bytes, offset + envelope); });
    return base64(sealed);
  } finally { key.fill(0); plain.fill(0); }
}

export async function openUserPreferences(account: string, passphrase: string, payload: string): Promise<UserPreferences> {
  if (payload.length > PREFERENCES_PAYLOAD_LIMIT || payload.length < 72 || payload.length % 4 !== 0) throw new Error('偏好档案格式无效');
  let bytes;
  try { bytes = unbase64(payload); }
  catch { throw new Error('偏好档案格式无效'); }
  if (base64(bytes) !== payload || toBinary(bytes.subarray(0, magic.length)) !== magic) throw new Error('偏好档案格式无效');
  const key = await profileKey(passphrase, bytes.subarray(magic.length, envelope));
  const endHeader = envelope + ENCRYPTION_HEADER_BYTES;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let decoded = '';
  try {
    for await (const chunk of openEncryptedStream(key, bytes.subarray(envelope, endHeader), oneChunk(bytes.subarray(endHeader)))) {
      decoded += decoder.decode(chunk, { stream: true });
    }
    decoded += decoder.decode();
  } catch { throw new Error('偏好档案解密失败，请检查加密口令'); }
  finally { key.fill(0); }
  let record: Record<string, unknown>;
  try { record = object(JSON.parse(decoded)); }
  catch { throw new Error('偏好档案格式无效'); }
  if (record.version !== 1 && record.version !== 2 && record.version !== 3 && record.version !== 4 && record.version !== 5) {
    throw new Error('偏好档案版本不受支持');
  }
  if (record.account !== account) throw new Error('偏好档案属于其他账号');
  return preferencesOf(record.data);
}
