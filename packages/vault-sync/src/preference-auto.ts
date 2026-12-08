import { makeSha256 } from './bytes.js';
import { normalizeRelayEndpoint } from './http.js';
import type { PreferenceDeviceCredentials, SyncHubPreferences } from './hub.js';
import { isPluginConfigurationProfileId, isPluginConfigurationProfileValue, isShortcutProfileBinding, isShortcutProfileId,
  openUserPreferences, preferenceShortcutLabels, sealUserPreferences, type UserPreferences } from './preferences.js';

export type AutomaticPreferenceSection = 'appearance' | 'desktop' | 'shortcuts' | 'pluginConfiguration';
export type PreferenceCheckpoint = Record<string, string>;
export type PreferenceConflictChoice = 'local' | 'remote';
type PreferenceValue = string | boolean | number | null | readonly string[];

const fieldLabels: Record<string, string> = {
  'appearance.mode': '主题模式', 'appearance.accent': '强调色', 'appearance.reduceMotion': '减少动画',
  'desktop.reduceTransparency': '减少透明效果', 'desktop.pluginTheme': '插件主题',
  'desktop.fonts.fontFamily': '界面字体', 'desktop.fonts.fontSize': '界面字号', 'desktop.fonts.lineHeight': '界面行高',
  'desktop.fonts.editorFontFamily': '编辑器字体', 'desktop.fonts.editorFontSize': '编辑器字号', 'desktop.fonts.editorLineHeight': '编辑器行高',
  'desktop.reading.fontFamily': '阅读字体', 'desktop.reading.fontSize': '阅读字号',
  'desktop.reading.lineWidth': '阅读行宽', 'desktop.reading.lineHeight': '阅读行高',
  'desktop.writing.fontFamily': '写作字体', 'desktop.writing.fontSize': '写作字号', 'desktop.writing.lineHeight': '写作行高',
  'desktop.writing.background': '纸张背景', 'desktop.writing.ruleOpacity': '纸张线条浓度',
  'desktop.writing.contentWidth': '写作页宽', 'desktop.writing.typewriter': '打字机模式',
};

export function preferenceConflictLabel(path: string): string {
  if (path.startsWith('shortcuts.')) {
    const id = path.slice('shortcuts.'.length);
    if (Object.hasOwn(preferenceShortcutLabels, id)) return `快捷键「${preferenceShortcutLabels[id as keyof typeof preferenceShortcutLabels]}」`;
    if (id.startsWith('plugin:')) {
      const [, , plugin, command] = id.split(':');
      return `插件「${plugin}」的命令「${command}」快捷键`;
    }
  }
  if (path.startsWith('pluginConfiguration.')) {
    const [, , plugin, , property] = path.split(':');
    return `插件「${plugin}」的配置「${property}」`;
  }
  return fieldLabels[path] ?? path;
}

function fields(data: UserPreferences, sections: readonly AutomaticPreferenceSection[]): Map<string, PreferenceValue> {
  const result = new Map<string, PreferenceValue>();
  const add = (prefix: string, source: unknown) => {
    if (source === null || typeof source === 'string' || typeof source === 'boolean' || typeof source === 'number') result.set(prefix, source);
    else if (source && typeof source === 'object' && !Array.isArray(source)) {
      for (const [key, child] of Object.entries(source)) {
        if (/^[A-Za-z][A-Za-z0-9]+$/u.test(key) && key !== 'constructor' && key !== 'prototype') add(`${prefix}.${key}`, child);
      }
    }
  };
  for (const section of sections) {
    if (section === 'shortcuts') {
      for (const [id, binding] of Object.entries(data.shortcuts ?? {})) {
        if (isShortcutProfileId(id)) result.set(`shortcuts.${id}`, binding);
      }
    } else if (section === 'pluginConfiguration') {
      for (const [id, value] of Object.entries(data.pluginConfiguration ?? {})) {
        if (isPluginConfigurationProfileId(id)) result.set(`pluginConfiguration.${id}`, value);
      }
    } else add(section, data[section]);
  }
  return result;
}

function valueHash(value: PreferenceValue): string {
  const hash = makeSha256();
  hash.update(new TextEncoder().encode(JSON.stringify(value)));
  return hash.hex();
}

export function preferenceCheckpoint(data: UserPreferences, sections: readonly AutomaticPreferenceSection[]): PreferenceCheckpoint {
  return Object.fromEntries(Array.from(fields(data, sections), ([key, value]) => [key, valueHash(value)]));
}

function same(left: PreferenceCheckpoint, right: PreferenceCheckpoint): boolean {
  const entries = Object.entries(left);
  return entries.length === Object.keys(right).length && entries.every(([key, value]) => right[key] === value);
}

function setField(data: UserPreferences, name: string, value: PreferenceValue): void {
  if (name.startsWith('shortcuts.')) {
    if (isShortcutProfileBinding(value)) {
      data.shortcuts ??= {};
      data.shortcuts[name.slice('shortcuts.'.length)] = value;
    }
    return;
  }
  if (name.startsWith('pluginConfiguration.')) {
    if (isPluginConfigurationProfileValue(value)) {
      data.pluginConfiguration ??= {};
      data.pluginConfiguration[name.slice('pluginConfiguration.'.length)] = value;
    }
    return;
  }
  const paths = name.split('.');
  const last = paths.pop()!;
  const target: Record<string, unknown> = { ...data };
  let source = target;
  for (const path of paths) {
    const current = source[path];
    if (!current || typeof current !== 'object') source[path] = {};
    source = source[path] as Record<string, unknown>;
  }
  source[last] = value;
  Object.assign(data, target);
}

export function mergeAutomaticPreferences(local: UserPreferences, remote: UserPreferences, previous: PreferenceCheckpoint,
  sections: readonly AutomaticPreferenceSection[], prefer?: PreferenceConflictChoice) {
  const localFields = fields(local, sections);
  const remoteFields = fields(remote, sections);
  const data = structuredClone(remote);
  const conflicts: string[] = [];
  const hadShortcuts = Object.keys(previous).some((path) => path.startsWith('shortcuts.'));
  const hadPluginConfiguration = Object.keys(previous).some((path) => path.startsWith('pluginConfiguration.'));
  for (const [path, value] of localFields) {
    const fromRemote = remoteFields.get(path);
    if (fromRemote === undefined) { setField(data, path, value); continue; }
    if (fromRemote === value) continue;
    const localHash = valueHash(value);
    const remoteHash = valueHash(fromRemote);
    if (localHash === remoteHash) continue;
    // 已在同步的设备后来为同一插件命令添加绑定时，以默认绑定为共同起点。
    let baseline = previous[path];
    if (baseline === undefined && hadShortcuts && path.startsWith('shortcuts.plugin:')) baseline = valueHash('default');
    if (baseline === undefined && hadPluginConfiguration && path.startsWith('pluginConfiguration.')) baseline = valueHash(null);
    const changedHere = baseline !== undefined && baseline !== localHash;
    const changedThere = baseline === undefined || baseline !== remoteHash;
    if (changedHere && changedThere && !prefer) { conflicts.push(path); continue; }
    if (changedHere && (!changedThere || prefer === 'local')) setField(data, path, value);
  }
  const result = preferenceCheckpoint(data, sections);
  const applicable = Object.fromEntries(Object.entries(result).filter(([path]) => !path.startsWith('pluginConfiguration.') || localFields.has(path)));
  return { data, conflicts, localChanged: !same(applicable, preferenceCheckpoint(local, sections)),
    remoteChanged: !same(result, preferenceCheckpoint(remote, sections)) };
}

export async function synchronizePreferences(input: {
  previous: PreferenceCheckpoint;
  sections: readonly AutomaticPreferenceSection[];
  prefer?: PreferenceConflictChoice;
  capture(): UserPreferences;
  apply(data: UserPreferences, sections: readonly AutomaticPreferenceSection[], local: UserPreferences): void | Promise<void>;
  read(): Promise<{ revision: string; data: UserPreferences } | null>;
  write(revision: string | null, data: UserPreferences): Promise<unknown>;
}) {
  const local = input.capture();
  const start = preferenceCheckpoint(local, input.sections);
  const stillCurrent = () => same(start, preferenceCheckpoint(input.capture(), input.sections));
  const remote = await input.read();
  if (!stillCurrent()) return { retry: true } as const;
  const remoteData = remote?.data ?? {};
  const merged = mergeAutomaticPreferences(local, remoteData, input.previous, input.sections, input.prefer);
  if (merged.conflicts.length) return { conflicts: merged.conflicts };
  if (merged.remoteChanged) {
    await input.write(remote?.revision ?? null, merged.data);
    if (!stillCurrent()) {
      // 只推进已上传字段的同步基准，避免下一轮把本机刚提交的值误判为远端冲突。
      const checkpoint = { ...input.previous };
      const beforeWrite = preferenceCheckpoint(remoteData, input.sections);
      for (const [key, value] of Object.entries(preferenceCheckpoint(merged.data, input.sections))) {
        if (value !== beforeWrite[key]) checkpoint[key] = value;
      }
      return { retry: true, checkpoint } as const;
    }
  }
  if (merged.localChanged) await input.apply(merged.data, input.sections, local);
  return { checkpoint: preferenceCheckpoint(input.capture(), input.sections) };
}

export interface AutomaticPreferenceBinding {
  account: string;
  endpoint: string;
  deviceId: string;
  expiresAt: number;
  sections: AutomaticPreferenceSection[];
}

export function canRenewAutomaticPreferences(binding: AutomaticPreferenceBinding, endpoint: string, account: string): boolean {
  return binding.expiresAt <= Date.now() && binding.account === account && binding.endpoint === normalizeRelayEndpoint(endpoint);
}

export interface AutomaticPreferenceSecret { token: string; passphrase: string }

interface StoredPreferences { binding: AutomaticPreferenceBinding; checkpoint: PreferenceCheckpoint }
interface SyncStatus {
  binding: AutomaticPreferenceBinding | null;
  running: boolean;
  error: string;
  conflicts: string[];
  lastSyncAt?: number;
}

interface AutomaticPreferencePlatform {
  foregroundOnly?: boolean;
  prepare?(sections: readonly AutomaticPreferenceSection[]): Promise<void>;
  capture(): UserPreferences;
  apply(data: UserPreferences, sections: readonly AutomaticPreferenceSection[], local: UserPreferences): void | Promise<void>;
  credentials(binding: AutomaticPreferenceBinding): Promise<AutomaticPreferenceSecret | null>;
  saveCredentials(binding: AutomaticPreferenceBinding, secret: AutomaticPreferenceSecret): Promise<void>;
  clearCredentials(): Promise<void>;
  issue(endpoint: string, session: string): Promise<PreferenceDeviceCredentials>;
  revoke(endpoint: string, token: string): Promise<void>;
  read(endpoint: string, token: string): Promise<SyncHubPreferences | null>;
  write(endpoint: string, token: string, revision: string | null, payload: string): Promise<unknown>;
}

const storageKey = 'code-reader:automatic-preferences';
const MAX_SNAPSHOT_ATTEMPTS = 3;

function stored(): StoredPreferences | null {
  try {
    const value = JSON.parse(localStorage.getItem(storageKey) ?? 'null') as StoredPreferences | null;
    const binding = value?.binding;
    if (!binding || typeof binding.account !== 'string' || typeof binding.deviceId !== 'string' ||
        binding.endpoint !== normalizeRelayEndpoint(binding.endpoint) || !Number.isFinite(binding.expiresAt) ||
        !Array.isArray(binding.sections) || !binding.sections.length ||
        !binding.sections.every((section) => section === 'appearance' || section === 'desktop' || section === 'shortcuts' || section === 'pluginConfiguration') ||
        !value?.checkpoint) return null;
    return value;
  } catch { return null; }
}

export class AutomaticPreferenceSync {
  private readonly listeners = new Set<() => void>();
  private status: SyncStatus = { binding: stored()?.binding ?? null, running: false, error: '', conflicts: [] };
  private remoteProfile?: { deviceId: string; payload: string; data: UserPreferences };
  private syncing?: Promise<void>;
  private requestedSync?: { prefer?: PreferenceConflictChoice };
  private queue = Promise.resolve();

  constructor(private readonly platform: AutomaticPreferencePlatform) {}

  snapshot = () => this.status;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private update(patch: Partial<SyncStatus>) {
    this.status = { ...this.status, ...patch };
    for (const listener of this.listeners) listener();
  }

  attach(): () => void {
    const run = () => { if (!this.platform.foregroundOnly || document.visibilityState !== 'hidden') void this.sync(); };
    const current = window.setInterval(run, 20_000);
    const changed = (event: StorageEvent) => {
      if (event.key === storageKey) this.update({ binding: stored()?.binding ?? null });
    };
    window.addEventListener('online', run);
    window.addEventListener('focus', run);
    window.addEventListener('storage', changed);
    document.addEventListener('visibilitychange', run);
    run();
    return () => {
      window.clearInterval(current);
      window.removeEventListener('online', run);
      window.removeEventListener('focus', run);
      window.removeEventListener('storage', changed);
      document.removeEventListener('visibilitychange', run);
    };
  }

  private async exclusive(operation: () => Promise<void>) {
    if (navigator.locks) await navigator.locks.request(storageKey, operation);
    else {
      const pending = this.queue.then(operation);
      this.queue = pending.catch(() => undefined);
      await pending;
    }
  }

  private checkpointFor(sections: AutomaticPreferenceSection[], previous?: PreferenceCheckpoint): PreferenceCheckpoint {
    const current = preferenceCheckpoint(this.platform.capture(), sections);
    return Object.fromEntries(Object.entries(current).map(([key, value]) => [key, previous?.[key] ?? value]));
  }

  async enable(endpoint: string, account: string, session: string, passphrase: string, sections: AutomaticPreferenceSection[]) {
    await this.exclusive(async () => {
      const previous = stored();
      if (previous && !canRenewAutomaticPreferences(previous.binding, endpoint, account)) {
        throw new Error('请先停止本机当前的自动偏好同步');
      }
      if (!sections.length || passphrase.trim().length < 12) throw new Error('请选择同步范围并填写偏好加密口令');
      await this.platform.prepare?.(sections);
      // 续期沿用已有设置项的上次同步状态，新选中的设置项从本机快照开始。
      const checkpoint = this.checkpointFor(sections, previous?.checkpoint);
      const { id, token, expiresAt } = await this.platform.issue(endpoint, session);
      const binding = { endpoint: normalizeRelayEndpoint(endpoint), account, deviceId: id, expiresAt, sections };
      let saved = false;
      try {
        await this.platform.saveCredentials(binding, { token, passphrase });
        saved = true;
        localStorage.setItem(storageKey, JSON.stringify({ binding, checkpoint }));
      } catch (failure) {
        if (saved) await this.platform.clearCredentials().catch(() => undefined);
        await this.platform.revoke(endpoint, token).catch(() => undefined);
        throw failure;
      }
      this.update({ binding, error: '', conflicts: [] });
    });
    await this.sync();
  }

  async setSections(endpoint: string, account: string, sections: AutomaticPreferenceSection[]) {
    await this.exclusive(async () => {
      const record = stored();
      if (!record || record.binding.account !== account || record.binding.endpoint !== normalizeRelayEndpoint(endpoint)) {
        throw new Error('当前设备的偏好同步属于其他账号或中继');
      }
      if (record.binding.expiresAt <= Date.now()) throw new Error('自动偏好同步授权已过期，请重新授权');
      if (!sections.length) throw new Error('至少选择一项自动同步内容');
      await this.platform.prepare?.(sections);
      const binding = { ...record.binding, sections };
      localStorage.setItem(storageKey, JSON.stringify({ binding, checkpoint: this.checkpointFor(sections, record.checkpoint) }));
      this.update({ binding, error: '', conflicts: [] });
    });
    await this.sync();
  }

  async disable() {
    await this.exclusive(async () => {
      const record = stored();
      const secret = record ? await this.platform.credentials(record.binding).catch(() => null) : null;
      localStorage.removeItem(storageKey);
      this.remoteProfile = undefined;
      this.update({ binding: null, error: '', conflicts: [], lastSyncAt: undefined });
      await this.platform.clearCredentials();
      if (record && secret && record.binding.expiresAt > Date.now()) {
        await this.platform.revoke(record.binding.endpoint, secret.token);
      }
    });
  }

  sync(prefer?: PreferenceConflictChoice): Promise<void> {
    if (!stored()) return Promise.resolve();
    // 运行中的重连、窗口聚焦和手动请求合并为下一轮，保留用户明确选择的冲突处理方式。
    this.requestedSync = { prefer: prefer ?? this.requestedSync?.prefer };
    return this.syncing ??= this.runRequestedSync();
  }

  private async runRequestedSync(): Promise<void> {
    try {
      while (this.requestedSync) {
        const { prefer } = this.requestedSync;
        this.requestedSync = undefined;
        await this.syncOnce(prefer);
      }
    } finally {
      this.syncing = undefined;
      this.update({ running: false });
    }
  }

  private async syncOnce(prefer?: PreferenceConflictChoice) {
    try {
      await this.exclusive(async () => {
        const record = stored();
        if (!record) return;
        const { binding, checkpoint } = record;
        this.update({ binding, running: true, error: '' });
        if (binding.expiresAt <= Date.now()) throw new Error('自动偏好同步授权已过期，请登录原账号重新授权');
        const secret = await this.platform.credentials(binding);
        if (!secret) throw new Error('找不到此设备的偏好同步凭据，请重新开启');
        const input: Parameters<typeof synchronizePreferences>[0] = {
          previous: checkpoint, sections: binding.sections, prefer,
          capture: this.platform.capture, apply: this.platform.apply,
          read: async () => {
            const remote = await this.platform.read(binding.endpoint, secret.token);
            if (!remote) return null;
            const cached = this.remoteProfile;
            if (cached?.deviceId === binding.deviceId && cached.payload === remote.payload) {
              return { revision: remote.revision, data: cached.data };
            }
            // 轮询读到相同密文时复用已验证的结果，避免重复执行口令派生。
            const data = await openUserPreferences(binding.account, secret.passphrase, remote.payload);
            this.remoteProfile = { deviceId: binding.deviceId, payload: remote.payload, data };
            return { revision: remote.revision, data };
          },
          write: async (revision, data) => this.platform.write(binding.endpoint, secret.token, revision,
            await sealUserPreferences(binding.account, secret.passphrase, data)),
        };
        // 下载期间本机可能继续编辑。重读最新快照，连续编辑时留给下一次触发，避免长时间占用锁。
        for (let attempt = 0; attempt < MAX_SNAPSHOT_ATTEMPTS; attempt++) {
          await this.platform.prepare?.(binding.sections);
          const outcome = await synchronizePreferences(input);
          if (outcome.checkpoint) {
            input.previous = outcome.checkpoint;
            localStorage.setItem(storageKey, JSON.stringify({ binding, checkpoint: outcome.checkpoint }));
          }
          if (outcome.retry) continue;
          if (outcome.checkpoint) {
            this.update({ conflicts: [], lastSyncAt: Date.now() });
          } else if (outcome.conflicts) this.update({ conflicts: outcome.conflicts });
          return;
        }
      });
    } catch (failure) {
      this.update({ error: failure instanceof Error ? failure.message : '自动偏好同步暂时失败' });
    }
  }
}
