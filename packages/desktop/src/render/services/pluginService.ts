// ================================
// 插件服务（渲染进程单例）
// 负责：经 IPC 列出插件包并校验 manifest、按持久化的启用状态与授权加载插件、
// 启用前请求授权（由 PluginHost 渲染 PermissionDialog）、启用/禁用/重新加载/卸载、执行插件命令、插件配置。
//
// 生命周期编排（@code-reader/plugin-system/lifecycle）：
// 1. 可参与激活的插件 = manifest 有效、未被签名策略阻止、已启用且权限已授予
// 2. 依赖解析：依赖先激活；必需依赖缺失、未启用、版本不满足或循环依赖时拒绝激活并显示原因
// 3. 激活事件：onStartup（默认，首屏后的空闲时刻）/ onLanguage / onView 发生后激活；其余时间保持“等待激活”，
//    执行它的命令（命令面板、快捷键、斜杠菜单、工具栏、视图）时先激活再执行
// 由 PluginHost 在应用启动时调用 init()，只初始化一次。
// ================================

import {
  activationEvent,
  matchedActivationEvent,
  resolveDependencies,
  type DependencyResolution,
} from '@code-reader/plugin-system/lifecycle';
import { isPluginConfigurationProfileId, type PreferencePlugin, type PreferencePluginConfiguration,
  type PreferencePluginConfigurationValue } from '@code-reader/vault-sync/preferences';
import { CATALOG_REGISTRY } from '../../shared/plugin-market';
import type { MarketListing, MarketPackageSelection, PluginPackage, PluginSignatureCheck } from '../types/electron';
import { getEditorBridge } from '../lib/plugins/editor-bridge';
import { createHostExtensionRegistry } from '../lib/plugins/extension-registry';
import { currentPlatform, pluginCommandShortcutId, pluginShortcutEntries, resolveKeybindings, type ResolvedKeybinding } from '../lib/plugins/keybindings';
import { shortcutSettings } from './shortcutSettings';
import { syncPluginLanguages } from '../lib/plugins/languages';
import { validateManifest } from '../lib/plugins/manifest';
import { PluginLoader } from '../lib/plugins/plugin-loader';
import {
  configurationValues,
  disable,
  getPreference,
  grantAndEnable,
  grantedPermissions,
  isValidConfigurationValue,
  mergePluginPreferences,
  missingPermissions,
  removePreference,
  setConfigurationValue,
  type PluginPreferences,
} from '../lib/plugins/preferences';
import type { Permission } from '../lib/plugins/sandbox';
import { clearPluginStorage, createPluginStorage } from '../lib/plugins/storage';
import { pluginThemeKey, type AvailablePluginTheme } from '../lib/plugins/themes';
import type {
  ConfigurationAPI,
  ConfigurationValue,
  PluginConfigurationProperty,
  PluginFileReader,
  PluginId,
  PluginLanguage,
  PluginManifest,
  PluginSource,
  PluginView,
} from '../lib/plugins/types';
import { createWorkerPlugin } from '../lib/plugins/worker-plugin';
import { settingsService } from './settingsService';

/** idle：已启用、等待激活事件（或首次执行其命令） */
export type PluginStatus = 'disabled' | 'idle' | 'loading' | 'active' | 'error';

export interface PluginEntry {
  id: PluginId;
  source: PluginSource;
  revision?: string;
  archiveSha256?: string;
  /** manifest 无效时为 null，原因见 errors */
  manifest: PluginManifest | null;
  errors: string[];
  enabled: boolean;
  grantedPermissions: Permission[];
  status: PluginStatus;
  /** 验签结果；manifest 无法读取时为 null */
  signature: PluginSignatureCheck | null;
  /** 按签名策略不允许加载的原因 */
  blocked: string | null;
  /** 当前配置值（用户设置优先，其余为默认值） */
  configuration: Record<string, ConfigurationValue>;
  /** 最近一次激活：触发原因（激活事件，或 dependency:<依赖它的插件>）与耗时；未激活时为 null */
  activation: PluginActivation | null;
}

export interface PluginActivation {
  reason: string;
  /** 读取入口、创建 Worker 与执行 activate() 的总耗时（毫秒） */
  durationMs: number;
}

export interface PluginPreferenceRestoreResult {
  id: PluginId;
  error?: string;
}

interface SyncedConfigurationField {
  id: string;
  dataKey: string;
  manifest: PluginManifest;
  name: string;
  property: PluginConfigurationProperty;
}

/** 插件授权确认与处理状态 */
export interface PermissionRequest {
  pluginId: PluginId;
  pluginName: string;
  version: string;
  permissions: Permission[];
  applying?: boolean;
}

/** 插件命令（命令面板、斜杠菜单、工具栏等入口共用） */
export interface PluginCommand {
  pluginId: PluginId;
  pluginName: string;
  /** 插件内命令 ID */
  commandId: string;
  title: string;
  description?: string;
}

/** 命令面板中的命令（附带生效的快捷键） */
export interface ContributedCommand extends PluginCommand {
  keybinding?: string;
  shortcutId?: string;
}

export interface ToolbarContributionItem extends PluginCommand {
  icon: string;
  tooltip: string;
}

export interface ViewContribution extends PluginView {
  pluginId: PluginId;
  pluginName: string;
}

export interface LanguageContributionItem extends PluginLanguage {
  pluginId: PluginId;
}

export interface FileReaderContributionItem extends PluginFileReader {
  pluginId: PluginId;
  pluginName: string;
}

/** 已启用插件（运行中或等待激活）贡献给界面的入口 */
export interface PluginContributions {
  commands: ContributedCommand[];
  /** 全部快捷键（含冲突未生效的，conflict 说明原因） */
  keybindings: ResolvedKeybinding[];
  slashItems: PluginCommand[];
  toolbar: ToolbarContributionItem[];
  views: ViewContribution[];
  /** 声明式贡献：启用即可用，不必激活插件 */
  themes: AvailablePluginTheme[];
  languages: LanguageContributionItem[];
  fileTypes?: FileReaderContributionItem[];
}

export interface PluginSnapshot {
  initialized: boolean;
  /** 用户插件目录 */
  pluginsDir: string;
  plugins: PluginEntry[];
  permissionRequest: PermissionRequest | null;
  contributions: PluginContributions;
}

const EMPTY_CONTRIBUTIONS: PluginContributions = {
  commands: [],
  keybindings: [],
  slashItems: [],
  toolbar: [],
  views: [],
  themes: [],
  languages: [],
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 按 order 排序；相同时保持插件 ID 与 manifest 中的声明顺序（稳定排序） */
function byOrder<T>(items: Array<T & { order?: number }>): T[] {
  return items.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
}

/** 精选插件的授权、配置与私有数据独立于同 ID 的用户插件。 */
function pluginDataKey(pluginId: PluginId, source: PluginSource | undefined): string {
  return source === 'catalog' ? `catalog:${pluginId}` : pluginId;
}

/** onStartup / onStartupFinished 最多等待的空闲时间：主线程持续繁忙时也在此之后激活 */
const STARTUP_IDLE_TIMEOUT_MS = 2000;

function waitForIdle(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof requestIdleCallback === 'function') requestIdleCallback(() => resolve(), { timeout: STARTUP_IDLE_TIMEOUT_MS });
    else setTimeout(resolve, 0);
  });
}

class PluginService {
  /** 扩展点注册表：界面（状态栏、插件视图）从这里订阅插件运行时贡献 */
  readonly registry = createHostExtensionRegistry();
  private readonly loader = new PluginLoader({
    registry: this.registry,
    configurationFor: (manifest) => this.configurationFor(manifest),
    storageFor: (pluginId) => createPluginStorage(pluginDataKey(pluginId, this.findEntry(pluginId)?.source)),
    // 插件之间的调用（沙箱已限定为本插件与声明的依赖）：目标尚在等待激活时先激活
    executeCommand: (pluginId, commandId, args) => this.executeCommand(pluginId, commandId, ...args),
  });

  private snapshot: PluginSnapshot = {
    initialized: false,
    pluginsDir: '',
    plugins: [],
    permissionRequest: null,
    contributions: EMPTY_CONTRIBUTIONS,
  };
  private readonly listeners = new Set<() => void>();
  private preferences: PluginPreferences = {};
  private initialized: Promise<void> | null = null;
  /** 修改插件状态的操作串行执行，避免启用、激活、重新加载、卸载交错 */
  private queue: Promise<unknown> = Promise.resolve();
  // 授权发生在串行的插件操作内，一次只等待一个决定。
  private permissionDecision: ((allowed: boolean) => void) | null = null;
  /** 已发生的激活事件（本次运行期间） */
  private readonly firedEvents = new Set<string>();
  /** 最近一次依赖解析的结果 */
  private resolution: DependencyResolution = { order: [], problems: new Map() };
  /** 激活失败的插件：重新加载、重新启用前不再自动重试 */
  private readonly failed = new Set<PluginId>();
  /** manifest 校验与签名策略产生的错误（不随运行状态清除） */
  private readonly packageErrors = new Map<PluginId, string[]>();
  private readonly configurationListeners = new Map<PluginId, Set<(key: string) => void>>();

  constructor() {
    shortcutSettings.subscribe(() => this.setSnapshot({ contributions: this.computeContributions(this.snapshot.plugins) }));
  }

  // ======= 状态订阅 =======

  getSnapshot = (): PluginSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private setSnapshot(patch: Partial<PluginSnapshot>): void {
    const next = { ...this.snapshot, ...patch };
    if (patch.plugins) {
      next.contributions = this.computeContributions(next.plugins);
      syncPluginLanguages(next.contributions.languages);
    }
    this.snapshot = next;
    for (const listener of this.listeners) listener();
  }

  private patchEntry(pluginId: PluginId, patch: Partial<PluginEntry>): void {
    this.setSnapshot({
      plugins: this.snapshot.plugins.map((entry) => (entry.id === pluginId ? { ...entry, ...patch } : entry)),
    });
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation);
    this.queue = result.catch(() => undefined);
    return result;
  }

  // ======= 初始化 =======

  /**
   * 读取偏好、扫描插件目录，按激活事件启动已启用的插件（只执行一次）。
   * onStartup 推迟到首屏之后的空闲时刻触发：启动插件的入口读取与 Worker 创建不与首屏争抢主线程；
   * 全部 onStartup 插件激活后再等一次空闲，触发 onStartupFinished。
   * 等待期间操作队列保持空闲（启用、执行命令等不被阻塞）。返回的 Promise 在两类启动插件都激活后完成
   */
  init(): Promise<void> {
    const fire = (event: string) => () =>
      this.serialize(async () => {
        this.firedEvents.add(event);
        await this.reconcile();
      });
    this.initialized ??= this.serialize(async () => {
      this.preferences = { ...(await settingsService.get()).plugins };
      await this.scan();
      for (const entry of this.snapshot.plugins) {
        // 按签名策略被阻止的插件保持原有偏好，不在启动时加载（原因显示在插件设置中）；
        // 插件更新后新增的权限在这里重新请求授权
        const key = pluginDataKey(entry.id, entry.source);
        if (entry.enabled && entry.manifest && !entry.blocked && missingPermissions(this.preferences, entry.manifest, key).length > 0) {
          await this.ensureGranted(entry.id);
        }
      }
      const bridge = getEditorBridge();
      bridge.onDidChange(() => this.fireLanguageEvent());
      this.fireLanguageEvent();
      await this.reconcile();
      this.setSnapshot({ initialized: true });
    })
      .then(waitForIdle)
      .then(fire('onStartup'))
      .then(waitForIdle)
      .then(fire('onStartupFinished'));
    return this.initialized;
  }

  // ======= 用户操作 =======

  setEnabled(pluginId: PluginId, enabled: boolean): Promise<void> {
    return this.serialize(async () => {
      if (enabled) {
        this.failed.delete(pluginId);
        await this.ensureGranted(pluginId, () => this.reconcile());
      } else {
        const key = pluginDataKey(pluginId, this.findEntry(pluginId)?.source);
        await this.savePreferences(disable(this.preferences, key));
        await this.reconcile();
      }
    });
  }

  /** 重新读取插件目录与入口代码；已启用的插件按新版本重新激活（新增权限会再次请求授权） */
  reload(pluginId: PluginId): Promise<void> {
    return this.serialize(async () => {
      await this.loader.deactivate(pluginId);
      this.failed.delete(pluginId);
      await this.scan();
      const entry = this.findEntry(pluginId);
      if (entry?.enabled && entry.manifest && !entry.blocked) {
        await this.ensureGranted(pluginId, () => this.reconcile());
      } else {
        await this.reconcile();
      }
    });
  }

  /** 重新扫描插件目录（发现新复制进来的插件） */
  refresh(): Promise<void> {
    return this.serialize(async () => {
      await this.scan();
      await this.reconcile();
    });
  }

  /** 从市场安装或更新；已启用的插件按新版本重新激活（新增权限会再次请求授权） */
  async installFromMarket(registry: string, pluginId: PluginId, selection: MarketPackageSelection): Promise<void> {
    await window.electron.plugins.marketInstall(registry, pluginId, selection);
    await this.reload(pluginId);
  }

  async exportPreferences(): Promise<PreferencePlugin[]> {
    await this.refresh();
    return this.snapshot.plugins.flatMap(({ id, source, revision, archiveSha256, enabled, manifest }) => manifest && revision
      ? [{ id, source, revision, version: manifest.version, enabled, ...(archiveSha256 ? { archiveSha256 } : {}) }]
      : []);
  }

  private *configurationFields(): Iterable<SyncedConfigurationField> {
    for (const { id: pluginId, source, revision, manifest, blocked } of this.snapshot.plugins) {
      if (!manifest || blocked || (source === 'user' && !revision)) continue;
      const origin = source === 'user' ? revision : 'shared';
      const dataKey = pluginDataKey(pluginId, source);
      for (const [name, property] of Object.entries(manifest.contributes.configuration?.properties ?? {})) {
        const id = `plugin:${source}:${pluginId}:${origin}:${name}`;
        if (property.sync && isPluginConfigurationProfileId(id)) yield { id, dataKey, manifest, name, property };
      }
    }
  }

  private configurationProfileValue(field: SyncedConfigurationField, preferences: PluginPreferences): PreferencePluginConfigurationValue {
    const value = getPreference(preferences, field.dataKey).configuration?.[field.name];
    return isValidConfigurationValue(field.property, value) && value !== field.property.default ? value : null;
  }

  configurationProfile(): PreferencePluginConfiguration {
    return Object.fromEntries(Array.from(this.configurationFields(), (field) => [field.id, this.configurationProfileValue(field, this.preferences)]));
  }

  refreshConfigurationProfile(): Promise<void> {
    return this.serialize(async () => {
      const { plugins } = await settingsService.reload();
      if (JSON.stringify(plugins) !== JSON.stringify(this.preferences)) this.adoptPreferences(plugins);
    });
  }

  applyConfigurationProfile(profile: PreferencePluginConfiguration, expected?: PreferencePluginConfiguration): Promise<{ applied: number; skipped: number }> {
    return this.serialize(async () => {
      const candidates = Array.from(this.configurationFields()).flatMap((field) => {
        const value = profile[field.id];
        return value === null || isValidConfigurationValue(field.property, value) ? [{ field, value }] : [];
      });
      if (candidates.length) await this.commitPreferences((latest) => {
        let updated = latest;
        for (const { field, value } of candidates) {
          const current = this.configurationProfileValue(field, latest);
          const chosen = value === field.property.default ? null : value;
          if (current === chosen) continue;
          if (expected && current !== expected[field.id]) throw new Error('本机插件配置刚刚发生变更，请重新同步');
          updated = setConfigurationValue(updated, field.manifest, field.name, chosen ?? undefined, field.dataKey);
        }
        return updated;
      });
      return { applied: candidates.length, skipped: Object.keys(profile).length - candidates.length };
    });
  }

  restorePreferences(plugins: readonly PreferencePlugin[]): Promise<PluginPreferenceRestoreResult[]> {
    return this.serialize(async () => {
      await this.scan();
      const errors = new Map<PluginId, string>();
      let catalog: Promise<MarketListing> | undefined;
      let markets: Promise<MarketListing> | undefined;
      for (const plugin of plugins) {
        if (this.findEntry(plugin.id)) continue;
        try {
          const archived = plugin.source === 'catalog' ? plugin.revision : plugin.archiveSha256;
          if (!archived) throw new Error('本机没有对应版本，请通过原渠道安装');
          const catalogOnly = plugin.source === 'catalog';
          const listing = await (catalogOnly ? (catalog ??= window.electron.plugins.marketList('catalog'))
            : (markets ??= window.electron.plugins.marketList()));
          const matches = (candidate: MarketListing['plugins'][number]) => candidate.id === plugin.id && candidate.version === plugin.version &&
            candidate.sha256 === archived && (candidate.registry === CATALOG_REGISTRY) === catalogOnly;
          const item = listing.plugins.find(matches);
          if (!item) throw new Error('本机配置的市场中没有匹配的版本和摘要');
          await window.electron.plugins.marketInstall(item.registry, item.id, {
            version: plugin.version, sha256: archived, restoreRevision: plugin.revision,
          });
        } catch (failure) { errors.set(plugin.id, errorMessage(failure)); }
      }
      await this.scan();
      for (const plugin of plugins) {
        if (errors.has(plugin.id)) continue;
        try {
          const entry = this.findEntry(plugin.id);
          if (entry?.source !== plugin.source || entry.revision !== plugin.revision || entry.manifest?.version !== plugin.version) {
            throw new Error('本机插件与档案中的来源、版本或内容摘要不一致');
          }
          if (plugin.enabled) {
            this.failed.delete(plugin.id);
            if (!(await this.ensureGranted(plugin.id))) throw new Error('未授权，插件保持停用');
          } else if (entry.enabled) {
            await this.savePreferences(disable(this.preferences, pluginDataKey(entry.id, entry.source)));
          }
        } catch (failure) { errors.set(plugin.id, errorMessage(failure)); }
      }
      await this.reconcile();
      return plugins.map(({ id }) => errors.has(id) ? { id, error: errors.get(id) } : { id });
    });
  }

  uninstall(pluginId: PluginId, source: PluginSource): Promise<void> {
    return this.serialize(async () => {
      if (this.findEntry(pluginId)?.source !== source) throw new Error('插件来源已变化，请刷新插件后重试');
      const key = pluginDataKey(pluginId, source);
      await window.electron.plugins.uninstall(pluginId, source);
      await this.loader.deactivate(pluginId);
      clearPluginStorage(key);
      this.configurationListeners.delete(pluginId);
      await this.savePreferences(removePreference(this.preferences, key));
      await this.scan();
      await this.reconcile();
    });
  }

  openDirectory(): Promise<void> {
    return window.electron.plugins.openDirectory();
  }

  /** 命令面板中可执行的插件命令（含等待激活的插件） */
  getCommands(): ContributedCommand[] {
    return this.snapshot.contributions.commands;
  }

  /**
   * 执行插件命令；插件尚在等待激活时先激活（相当于 onCommand 激活事件）
   */
  async executeCommand(pluginId: PluginId, commandId: string, ...args: unknown[]): Promise<unknown> {
    if (!this.loader.isActive(pluginId)) {
      if (this.findEntry(pluginId)?.status !== 'idle') throw new Error(`插件 ${pluginId} 未运行`);
      const activated = await this.serialize(() => this.activate(pluginId, activationEvent('onCommand', commandId)));
      if (!activated) throw new Error(this.findEntry(pluginId)?.errors[0] ?? `插件 ${pluginId} 激活失败`);
    }
    return this.loader.executeCommand(pluginId, commandId, ...args);
  }

  /** 由界面触发命令（命令面板、快捷键、状态栏、斜杠菜单、工具栏、插件视图）：失败时以消息提示 */
  runCommand(pluginId: PluginId, commandId: string, args: unknown[] = []): void {
    getEditorBridge().getEditor()?.focus();
    this.executeCommand(pluginId, commandId, ...args).catch((error) => {
      const message = `命令执行失败：${errorMessage(error)}`;
      try {
        getEditorBridge().createUIAPI().showMessage(message, 'error');
      } catch {
        console.error('[插件]', message);
      }
    });
  }

  /** 侧栏显示了插件视图：触发 onView 激活事件 */
  notifyViewsShown(viewIds: readonly string[]): void {
    for (const id of viewIds) this.fireActivationEvent(activationEvent('onView', id));
  }

  /** 修改插件配置；value 为 undefined 时恢复默认值。运行中的插件收到 onDidChange 通知 */
  setConfiguration(pluginId: PluginId, key: string, value: ConfigurationValue | undefined): Promise<void> {
    return this.serialize(async () => {
      const entry = this.findEntry(pluginId);
      if (!entry?.manifest) throw new Error(`插件 ${pluginId} 的 manifest 无效`);
      const dataKey = pluginDataKey(pluginId, entry.source);
      const { manifest } = entry;
      await this.commitPreferences((latest) => setConfigurationValue(latest, manifest, key, value, dataKey));
    });
  }

  /** PermissionDialog 的确认结果 */
  resolvePermissionRequest(allowed: boolean): void {
    const { permissionRequest } = this.snapshot;
    const decide = this.permissionDecision;
    if (!permissionRequest || !decide) return;
    this.permissionDecision = null;
    this.setSnapshot({ permissionRequest: { ...permissionRequest, applying: true } });
    decide(allowed);
  }

  // ======= 激活编排 =======

  private fireLanguageEvent(): void {
    const language = getEditorBridge().getEditor()?.language;
    if (language) this.fireActivationEvent(activationEvent('onLanguage', language));
  }

  private fireActivationEvent(event: string): void {
    if (this.firedEvents.has(event)) return;
    this.firedEvents.add(event);
    // 初始化完成前发生的事件由 init 中的 reconcile 一并处理
    if (this.snapshot.initialized) {
      this.serialize(() => this.reconcile()).catch((error) => console.error('[插件] 处理激活事件失败:', error));
    }
  }

  /** 可参与激活：manifest 有效、未被阻止、已启用且权限已授予 */
  private usableManifest(entry: PluginEntry): PluginManifest | null {
    const { manifest } = entry;
    if (!manifest || entry.blocked || !entry.enabled) return null;
    return missingPermissions(this.preferences, manifest, pluginDataKey(entry.id, entry.source)).length === 0 ? manifest : null;
  }

  /**
   * 按当前启用状态、依赖与已发生的激活事件，停用不再满足条件的插件、激活应当运行的插件
   */
  private async reconcile(): Promise<void> {
    const usable = new Map<PluginId, PluginManifest>();
    const unavailable = new Map<PluginId, string>();
    for (const entry of this.snapshot.plugins) {
      const manifest = this.usableManifest(entry);
      if (manifest) usable.set(entry.id, manifest);
      else unavailable.set(entry.id, entry.enabled ? '不可用' : '未启用');
    }
    this.resolution = resolveDependencies(
      [...usable.values()].map(({ id, version, dependencies }) => ({ id, version, dependencies })),
      unavailable
    );
    const { order, problems } = this.resolution;

    for (const entry of this.snapshot.plugins) {
      if (!usable.has(entry.id) || problems.has(entry.id)) {
        await this.loader.deactivate(entry.id);
        const problem = problems.get(entry.id);
        this.patchEntry(entry.id, {
          status: problem || !entry.manifest || entry.blocked ? 'error' : 'disabled',
          errors: problem ? [problem] : (this.packageErrors.get(entry.id) ?? []),
          activation: null,
        });
      }
    }

    for (const id of order) {
      const manifest = usable.get(id)!;
      if (this.loader.isActive(id) || this.failed.has(id)) continue;
      const event = matchedActivationEvent(manifest.activationEvents, this.firedEvents);
      if (event) await this.activate(id, event);
      else this.patchEntry(id, { status: 'idle', errors: [] });
    }
  }

  /** 激活插件（依赖先激活）；失败时记录原因并返回 false。reason 为触发激活的事件 */
  private async activate(pluginId: PluginId, reason: string): Promise<boolean> {
    if (this.loader.isActive(pluginId)) return true;
    const entry = this.findEntry(pluginId);
    if (!entry) return false;
    const manifest = this.usableManifest(entry);
    if (!manifest || !this.resolution.order.includes(pluginId) || this.failed.has(pluginId)) return false;

    for (const dependency of manifest.dependencies) {
      if (this.resolution.order.includes(dependency.id) && !(await this.activate(dependency.id, `dependency:${pluginId}`))) {
        this.failed.add(pluginId);
        this.patchEntry(pluginId, { status: 'error', errors: [`依赖插件 ${dependency.id} 激活失败`] });
        return false;
      }
    }

    this.patchEntry(pluginId, { status: 'loading', errors: [] });
    const started = performance.now();
    try {
      const code = await window.electron.plugins.readEntry(pluginId, manifest.main, entry.source, entry.revision);
      const key = pluginDataKey(pluginId, entry.source);
      await this.loader.activate(createWorkerPlugin(manifest, code), grantedPermissions(this.preferences, key));
      this.patchEntry(pluginId, {
        status: 'active',
        activation: { reason, durationMs: Math.round(performance.now() - started) },
      });
      return true;
    } catch (error) {
      this.failed.add(pluginId);
      this.patchEntry(pluginId, { status: 'error', errors: [errorMessage(error)] });
      return false;
    }
  }

  /** 缺少授权时请求；用户拒绝则禁用并返回 false。授权通过后持久化启用状态 */
  private async ensureGranted(pluginId: PluginId, afterSave?: () => Promise<void>): Promise<boolean> {
    const entry = this.findEntry(pluginId);
    const manifest = entry?.manifest;
    if (!manifest) throw new Error(`插件 ${pluginId} 的 manifest 无效，无法启用`);
    if (entry.blocked) throw new Error(entry.blocked);

    const key = pluginDataKey(pluginId, entry.source);
    const missing = missingPermissions(this.preferences, manifest, key);
    const needsConsent = missing.length > 0;
    try {
      const allowed = !needsConsent || await this.requestPermissions(manifest, missing);
      await this.savePreferences(allowed ? grantAndEnable(this.preferences, manifest, key) : disable(this.preferences, key));
      await afterSave?.();
      return allowed;
    } finally {
      if (needsConsent) this.setSnapshot({ permissionRequest: null });
    }
  }

  // ======= 配置 =======

  private configurationFor(manifest: PluginManifest): ConfigurationAPI {
    const pluginKey = pluginDataKey(manifest.id, this.findEntry(manifest.id)?.source);
    return {
      get: (key) => configurationValues(this.preferences, manifest, pluginKey)[key]!,
      onDidChange: (listener) => {
        const listeners = this.configurationListeners.get(manifest.id) ?? new Set();
        listeners.add(listener);
        this.configurationListeners.set(manifest.id, listeners);
        return { dispose: () => listeners.delete(listener) };
      },
    };
  }

  // ======= 界面贡献 =======

  private computeContributions(plugins: readonly PluginEntry[]): PluginContributions {
    const usable = plugins
      .filter((entry): entry is PluginEntry & { manifest: PluginManifest } =>
        entry.manifest !== null && (entry.status === 'active' || entry.status === 'idle')
      )
      .sort((a, b) => a.id.localeCompare(b.id));
    // 声明式贡献（主题、语言）不运行插件代码：启用且未被签名策略阻止即可用
    const declarative = plugins
      .filter((entry): entry is PluginEntry & { manifest: PluginManifest } => entry.manifest !== null && entry.enabled && !entry.blocked)
      .sort((a, b) => a.id.localeCompare(b.id));
    // 运行中的插件只提供已注册处理器的命令；等待激活的插件提供全部声明的命令（执行时再激活）
    const available = (entry: PluginEntry, commandId: string) =>
      entry.status === 'idle' || this.loader.hasCommand(entry.id, commandId);
    const commandInfo = (entry: PluginEntry & { manifest: PluginManifest }, commandId: string): PluginCommand => {
      const command = entry.manifest.contributes.commands.find((item) => item.id === commandId);
      return {
        pluginId: entry.id,
        pluginName: entry.manifest.name,
        commandId,
        title: command?.title ?? commandId,
        ...(command?.description ? { description: command.description } : {}),
      };
    };

    const overrides = shortcutSettings.snapshot();
    const shortcutCommands = usable.flatMap((entry) => entry.manifest.contributes.commands
      .filter((command) => available(entry, command.id))
      .map((command) => ({
        info: { ...commandInfo(entry, command.id), shortcutId: pluginCommandShortcutId(entry.source, entry.id, command.id) },
        defaults: entry.manifest.contributes.keybindings.filter((binding) => binding.command === command.id),
      })));
    const keybindings = resolveKeybindings(shortcutCommands.flatMap(({ info, defaults }) =>
      pluginShortcutEntries(info, defaults, overrides[info.shortcutId])), currentPlatform(), overrides);
    const labels = new Map<string, string[]>();
    for (const { shortcutId, conflict, label } of keybindings) {
      if (!shortcutId || conflict) continue;
      const list = labels.get(shortcutId) ?? [];
      list.push(label);
      labels.set(shortcutId, list);
    }
    const fileTypes = usable.flatMap((entry) => entry.enabled && !entry.blocked && entry.grantedPermissions.includes('ui:file-reader')
      ? (entry.manifest.contributes.fileTypes ?? []).map((reader) => ({ ...reader, pluginId: entry.id, pluginName: entry.manifest.name })) : []);

    return {
      commands: shortcutCommands.map(({ info }) => {
        const keybinding = labels.get(info.shortcutId)?.join(' / ');
        return { ...info, ...(keybinding ? { keybinding } : {}) };
      }),
      keybindings,
      slashItems: byOrder(
        usable.flatMap((entry) =>
          entry.manifest.contributes.menus['editor/context']
            .filter((item) => available(entry, item.command))
            .map((item) => ({ ...commandInfo(entry, item.command), order: item.order }))
        )
      ),
      toolbar: byOrder(
        usable.flatMap((entry) =>
          entry.manifest.contributes.toolbar
            .filter((item) => available(entry, item.command))
            .map((item) => {
              const info = commandInfo(entry, item.command);
              return { ...info, icon: item.icon, tooltip: item.tooltip ?? info.title, order: item.order };
            })
        )
      ),
      views: usable.flatMap((entry) =>
        entry.manifest.contributes.views.map((view) => ({ ...view, pluginId: entry.id, pluginName: entry.manifest.name }))
      ),
      themes: declarative.flatMap((entry) =>
        entry.manifest.contributes.themes.map((theme) => ({
          ...theme,
          key: pluginThemeKey(entry.id, theme.id),
          pluginId: entry.id,
          pluginName: entry.manifest.name,
        }))
      ),
      languages: declarative.flatMap((entry) =>
        entry.manifest.contributes.languages.map((language) => ({ ...language, pluginId: entry.id }))
      ),
      ...(fileTypes.length > 0 ? { fileTypes } : {}),
    };
  }

  // ======= 内部流程 =======

  private findEntry(pluginId: PluginId): PluginEntry | undefined {
    return this.snapshot.plugins.find((entry) => entry.id === pluginId);
  }

  private toEntry(item: PluginPackage): PluginEntry {
    const validation = item.error
      ? { manifest: null, errors: [item.error] }
      : validateManifest(item.manifest, item.id);
    const errors = item.blocked ? [...validation.errors, item.blocked] : validation.errors;
    this.packageErrors.set(item.id, errors);
    const active = this.loader.isActive(item.id);
    const key = pluginDataKey(item.id, item.source);
    return {
      id: item.id,
      source: item.source,
      revision: item.revision,
      archiveSha256: item.archiveSha256,
      manifest: validation.manifest,
      errors,
      enabled: getPreference(this.preferences, key).enabled,
      grantedPermissions: grantedPermissions(this.preferences, key),
      status: active ? 'active' : validation.manifest && !item.blocked ? 'disabled' : 'error',
      signature: item.signature,
      blocked: item.blocked,
      configuration: validation.manifest ? configurationValues(this.preferences, validation.manifest, key) : {},
      activation: active ? (this.findEntry(item.id)?.activation ?? null) : null,
    };
  }

  private async scan(): Promise<void> {
    const { pluginsDir, packages } = await window.electron.plugins.list();
    // 插件消失或来源切换后，停用已加载的代码。
    for (const entry of this.snapshot.plugins) {
      if (!packages.some((item) => item.id === entry.id && item.source === entry.source && item.revision === entry.revision)) {
        await this.loader.deactivate(entry.id);
      }
    }
    this.setSnapshot({ pluginsDir, plugins: packages.map((item) => this.toEntry(item)) });
  }

  private async savePreferences(preferences: PluginPreferences): Promise<void> {
    const previous = this.preferences;
    await this.commitPreferences((latest) => mergePluginPreferences(latest, previous, preferences));
  }

  private async commitPreferences(transform: (latest: PluginPreferences) => PluginPreferences): Promise<void> {
    const { plugins } = await settingsService.update((settings) => {
      const next = transform(settings.plugins);
      return next === settings.plugins ? {} : { plugins: next };
    });
    this.adoptPreferences(plugins);
  }

  private adoptPreferences(preferences: PluginPreferences): void {
    const previous = this.snapshot.plugins;
    this.preferences = preferences;
    const plugins = previous.map((entry) => {
        const key = pluginDataKey(entry.id, entry.source);
        return {
          ...entry,
          enabled: getPreference(preferences, key).enabled,
          grantedPermissions: grantedPermissions(preferences, key),
          configuration: entry.manifest ? configurationValues(preferences, entry.manifest, key) : {},
        };
    });
    this.setSnapshot({ plugins });
    for (const [index, entry] of plugins.entries()) {
      const listeners = this.configurationListeners.get(entry.id);
      if (!listeners) continue;
      for (const [key, value] of Object.entries(entry.configuration)) {
        if (previous[index]?.configuration[key] === value) continue;
        for (const listener of listeners) {
          try { listener(key); }
          catch (error) { console.error(`[插件:${entry.id}] 配置监听器出错:`, error); }
        }
      }
    }
  }

  private requestPermissions(manifest: PluginManifest, permissions: Permission[]): Promise<boolean> {
    return new Promise((resolve) => {
      const request: PermissionRequest = {
        pluginId: manifest.id,
        pluginName: manifest.name,
        version: manifest.version,
        permissions,
      };
      this.permissionDecision = resolve;
      this.setSnapshot({ permissionRequest: request });
    });
  }
}

export const pluginService = new PluginService();
