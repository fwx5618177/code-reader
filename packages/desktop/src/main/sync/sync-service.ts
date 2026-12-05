// ================================
// 多设备同步服务（主进程）：共享文件夹或加密中继、手动与定时同步、IPC
// - 设备 ID 与设备名属于本机安装（userData/config/sync-device.json）；同步设置属于知识库（app_settings 的 sync.config）
// - 加密口令用系统钥匙串（safeStorage）加密后保存；系统不支持时只保存在内存中，重启后需要重新输入
// - 换了同步文件夹（sync.json 的 id 不同）时清空本地同步状态，重新全量导出
// ================================

import { app, BrowserWindow, dialog, ipcMain, safeStorage, type IpcMainInvokeEvent } from 'electron';
import { createHash, randomBytes, randomUUID } from 'crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'fs';
import { hostname } from 'os';
import { dirname, isAbsolute, join, relative, sep } from 'path';
import { pathToFileURL } from 'node:url';
import { getSQLiteService } from '../database/sqlite';
import { flushWindows } from '../flush/window-flush';
import { getWorkspaceManager } from '../workspace/workspace-manager';
import { createEncryptionInfo, unlock, unlockWithLegacyWhitespace } from './crypto';
import { runSync, type SyncResult } from './sync-engine';
import { SqliteSyncStore } from './sqlite-store';
import { SyncFolder, type SyncKind } from './sync-folder';
import { runVaultSync } from '@code-reader/vault-sync/engine';
import { parseHistoryQuery, previewVaultHistory, restoreVaultHistory } from '@code-reader/vault-sync/history';
import { encryptionIdentity, type DeviceInfo, type SyncFolderInfo } from '@code-reader/vault-sync/protocol';
import { HttpExchangeIO, normalizeRelayEndpoint } from '@code-reader/vault-sync/http';
import { managedVaultConnection, requestSyncHub, SyncHubClient, type SyncHubCommand } from '@code-reader/vault-sync/hub';
import type { BookmarkBinding } from '@code-reader/vault-sync/bookmark-sync';
import { defaultVaultSyncScope, parseVaultSyncScope, type VaultSyncScope } from '@code-reader/vault-sync/scope';
import { VaultObjectExchange } from '@code-reader/vault-sync/exchange';
import { VaultSyncStore } from './vault-sync-store';
import { readNetworkCredentials, saveNetworkCredentials, type NetworkCredentials } from './network-credentials';
import { preferenceCredentials } from './preference-credentials';

const CONFIG_KEY = 'sync.config';
export const SYNC_INTERVALS = [5, 15, 30, 60] as const;
const INITIAL_DELAY_MS = 30 * 1000;

export interface SyncConfig {
  folder: string | null;
  network: { endpoint: string; credentials: string | null } | null;
  /** 已连接的同步文件夹 ID */
  folderId: string | null;
  enabled: boolean;
  intervalMinutes: number;
  scope: VaultSyncScope;
  encrypted: boolean;
  /** 固定曾连接目录的加密属性，避免共享目录里的清单回滚后降低保护。 */
  encryptionIdentity: string | null;
  /** safeStorage 加密后的口令（base64） */
  passphrase: string | null;
  lastSyncAt: string | null;
  lastResult: Omit<SyncResult, 'devices' | 'changedItemIds'> | null;
  lastError: string | null;
}

export interface SyncStatus extends Omit<SyncConfig, 'network' | 'passphrase' | 'encryptionIdentity'> {
  sourceFolder?: string;
  networkAvailable: boolean;
  networkEndpoint: string | null;
  needsNetworkCredentials: boolean;
  deviceId: string;
  deviceName: string;
  running: boolean;
  /** 加密的同步文件夹需要重新输入口令（系统钥匙串不可用或口令已失效） */
  needsPassphrase: boolean;
  devices: DeviceInfo[];
}

function defaultConfig(): SyncConfig {
  return {
    folder: null,
    network: null,
    folderId: null,
    enabled: false,
    intervalMinutes: 15,
    scope: defaultVaultSyncScope,
    encrypted: false,
    encryptionIdentity: null,
    passphrase: null,
    lastSyncAt: null,
    lastResult: null,
    lastError: null,
  };
}

interface NetworkSession {
  endpoint: string;
  token: string;
  controller: AbortController;
  io: HttpExchangeIO;
  folder: VaultObjectExchange;
  devices: DeviceInfo[];
}

class NetworkSyncError extends Error {}

class NetworkSyncCancelled extends NetworkSyncError {
  constructor() { super('网络同步已取消'); }
}

function verifyNetwork(info: SyncFolderInfo | null, pinned: SyncConfig): void {
  if (!info || info.id !== pinned.folderId) throw new NetworkSyncError('中继的同步数据已被替换，请重新连接');
  if (!info.encryption || !pinned.encrypted || encryptionIdentity(info.encryption) !== pinned.encryptionIdentity) {
    throw new NetworkSyncError('中继的同步加密设置与之前连接时不同');
  }
}

function assertEncryption(config: SyncConfig, info: SyncFolderInfo): void {
  if (config.encrypted !== !!info.encryption ||
      (config.encryptionIdentity !== null && config.encryptionIdentity !== encryptionIdentity(info.encryption))) {
    throw new Error('同步文件夹的加密设置与之前连接时不同');
  }
}

function readConfig(): SyncConfig {
  const row = getSQLiteService().get<{ value: string }>('SELECT value FROM app_settings WHERE key = ?', [CONFIG_KEY]);
  if (!row) return defaultConfig();
  try {
    const stored = JSON.parse(row.value) as Partial<SyncConfig> | null;
    return { ...defaultConfig(), ...stored, scope: parseVaultSyncScope(stored?.scope) };
  } catch {
    return defaultConfig();
  }
}

function writeConfig(config: SyncConfig): void {
  getSQLiteService().run(
    `INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, datetime('now'))
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    [CONFIG_KEY, JSON.stringify(config)]
  );
}

// ================================
// 本机设备身份
// ================================

interface DeviceIdentity {
  deviceId: string;
  name: string;
}

function identityPath(): string {
  return join(app.getPath('userData'), 'config', 'sync-device.json');
}

function readIdentity(): DeviceIdentity {
  const path = identityPath();
  if (existsSync(path)) {
    try {
      const identity = JSON.parse(readFileSync(path, 'utf-8')) as Partial<DeviceIdentity>;
      if (typeof identity.deviceId === 'string' && typeof identity.name === 'string') return identity as DeviceIdentity;
    } catch {
      // 损坏时重新生成
    }
  }
  return writeIdentity({ deviceId: randomUUID(), name: hostname().replace(/\.local$/, '') || '我的设备' });
}

function writeIdentity(identity: DeviceIdentity): DeviceIdentity {
  const path = identityPath();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(identity, null, 2), 'utf-8');
  return identity;
}

/** 同一安装中的两个原目录仍是相互独立的副本，不能把对方的日志认成本机未完成的提交。 */
function syncIdentity(): DeviceIdentity {
  const identity = readIdentity();
  const workspace = getWorkspaceManager().getCurrent();
  if (!workspace.folderPath) return identity;
  const digest = createHash('sha256').update(`${identity.deviceId}:${workspace.id}`).digest('hex').slice(0, 32);
  const deviceId = `${digest.slice(0, 8)}-${digest.slice(8, 12)}-${digest.slice(12, 16)}-${digest.slice(16, 20)}-${digest.slice(20)}`;
  return { ...identity, deviceId };
}

function contained(parent: string, candidate: string): boolean {
  const child = relative(parent, candidate);
  return child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child);
}

function syncKind(folder: string): SyncKind {
  const source = getWorkspaceManager().getActiveVault()?.files.root;
  if (!source) return 'items';
  const shared = realpathSync(folder);
  if (contained(source, shared) || contained(shared, source)) throw new Error('请选择与知识库原目录独立的同步文件夹，两者不能重叠');
  return 'vault';
}

function assertFolderKind(folder: { kind?: 'vault' }, kind: SyncKind): void {
  if ((folder.kind ?? 'items') !== kind) throw new Error('该同步文件夹用于另一种知识库，请选择独立的同步文件夹');
}

// ================================
// 服务
// ================================

class SyncService {
  private timer: NodeJS.Timeout | null = null;
  private initialTimer: NodeJS.Timeout | null = null;
  private running: Promise<SyncResult> | null = null;
  private historyWork: Promise<unknown> | null = null;
  private unlocking: Promise<void> | null = null;
  private suspensions = 0;
  /** 当前知识库同步文件夹的密钥（解锁后缓存，切换知识库时清除） */
  private key: Buffer | null = null;
  private network: NetworkSession | null = null;
  private openingNetwork: AbortController | null = null;

  start(): void {
    if (this.suspensions > 0) this.suspensions -= 1;
    this.schedule();
  }

  private schedule(): void {
    this.stop();
    if (this.suspensions > 0) return;
    const config = readConfig();
    if (!config.enabled || (!config.folder && !config.network)) return;
    this.initialTimer = setTimeout(() => void this.runQuietly(), INITIAL_DELAY_MS);
    this.timer = setInterval(() => void this.runQuietly(), config.intervalMinutes * 60 * 1000);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.initialTimer) clearTimeout(this.initialTimer);
    this.timer = null;
    this.initialTimer = null;
  }

  /** 切换知识库或恢复备份前：停止定时并等待进行中的同步结束，避免写入即将关闭的数据库 */
  async halt(): Promise<void> {
    this.suspensions += 1;
    this.stop();
    this.openingNetwork?.abort();
    this.network?.controller.abort();
    // 先等待文件或上传的暂存清理结束，再释放会话密钥和当前知识库。
    await Promise.allSettled([this.running, this.unlocking, this.historyWork]);
    this.key = null;
    this.releaseNetwork();
  }

  async status(): Promise<SyncStatus> {
    const config = readConfig();
    const identity = syncIdentity();
    const { network, passphrase: _stored, encryptionIdentity: _protection, ...rest } = config;
    const networkSession = network && this.network?.endpoint === network.endpoint ? this.network : null;
    let devices: DeviceInfo[] = networkSession?.devices ?? [];
    if (config.folder && existsSync(config.folder)) {
      try {
        devices = await new SyncFolder(config.folder, null).listDevices();
      } catch {
        devices = [];
      }
    }
    return {
      ...rest,
      sourceFolder: getWorkspaceManager().getCurrent().folderPath,
      networkAvailable: !!getWorkspaceManager().getActiveVault(),
      networkEndpoint: network?.endpoint ?? null,
      needsNetworkCredentials: !!network && !networkSession && !readNetworkCredentials(network.credentials),
      deviceId: identity.deviceId,
      deviceName: identity.name,
      running: this.running !== null,
      needsPassphrase: !network && config.encrypted && !this.key && !this.storedPassphrase(config),
      devices,
    };
  }

  /** 选择同步文件夹，返回其状态（是否已有同步数据、是否加密），不连接 */
  async inspectFolder(folder: string): Promise<{ folder: string; exists: boolean; encrypted: boolean; devices: number }> {
    const kind = syncKind(folder);
    const info = await SyncFolder.readInfo(folder);
    if (info) assertFolderKind(info, kind);
    return {
      folder,
      exists: !!info,
      encrypted: !!info?.encryption,
      devices: info ? (await new SyncFolder(folder, null).listDevices()).length : 0,
    };
  }

  /**
   * 连接同步文件夹：已有同步数据时加入（加密的需要正确口令），否则新建（提供口令即启用加密）。连接后立即同步一次
   */
  async connect(input: { folder: string; passphrase?: string }): Promise<SyncResult> {
    this.assertAvailable();
    this.running = this.connectFolder(input).finally(() => { this.running = null; });
    return this.running;
  }

  private async connectFolder(input: { folder: string; passphrase?: string }): Promise<SyncResult> {
    const kind = syncKind(input.folder);
    let passphrase = input.passphrase || null;
    let info = await SyncFolder.readInfo(input.folder);
    let key: Buffer | null = null;
    if (info) {
      assertFolderKind(info, kind);
      const previous = readConfig();
      if (previous.folderId === info.id) assertEncryption(previous, info);
      if (info.encryption) {
        if (!passphrase) throw new Error('该同步文件夹已加密，请输入同步口令');
        ({ key, passphrase } = unlockWithLegacyWhitespace(passphrase, info.encryption));
      } else if (passphrase) throw new Error('该同步文件夹未加密，请重新确认同步文件夹');
    } else {
      const encryption = passphrase ? createEncryptionInfo(passphrase) : null;
      info = await SyncFolder.create(input.folder, encryption?.info ?? null, kind);
      key = encryption?.key ?? null;
    }

    const sqlite = getSQLiteService();
    const linked = info;
    const savedPassphrase = passphrase && linked.encryption && safeStorage.isEncryptionAvailable()
      ? safeStorage.encryptString(passphrase).toString('base64') : null;
    sqlite.transaction(() => {
      const previous = readConfig();
      if (previous.folderId !== linked.id) {
        if (kind === 'vault') new VaultSyncStore(sqlite).reset();
        else {
          sqlite.run('DELETE FROM sync_records');
          sqlite.run('DELETE FROM sync_cursors');
        }
      }
      writeConfig({ ...previous, folder: input.folder, network: null, folderId: linked.id, enabled: true, encrypted: !!linked.encryption,
        encryptionIdentity: encryptionIdentity(linked.encryption), passphrase: savedPassphrase, lastError: null });
    });
    this.key = key;
    this.releaseNetwork();
    this.schedule();
    return this.execute();
  }

  async connectNetwork(input: NetworkCredentials & { endpoint: string }): Promise<SyncResult> {
    this.assertAvailable();
    if (!getWorkspaceManager().getActiveVault()) throw new NetworkSyncError('网络同步只适用于原目录知识库');
    this.running = this.connectRelay(input).finally(() => { this.running = null; });
    return this.running;
  }

  private async connectRelay({ endpoint: address, token, passphrase }: NetworkCredentials & { endpoint: string }): Promise<SyncResult> {
    let endpoint: string;
    try { endpoint = normalizeRelayEndpoint(address); } catch {
      throw new NetworkSyncError('请输入有效的 HTTPS 中继地址，本机测试可用回环 HTTP 地址');
    }
    if (!token.trim() || !passphrase.trim()) throw new NetworkSyncError('请输入连接令牌与网络同步口令');
    const previous = readConfig();
    if (previous.network && previous.network.endpoint !== endpoint) throw new NetworkSyncError('请先断开当前网络同步');
    const credentials = { token: token.trim(), passphrase };
    const linked = await this.openNetwork(endpoint, credentials, previous);
    try {
      this.assertNetworkContinuing(linked.session.controller.signal);
      const sqlite = getSQLiteService();
      sqlite.transaction(() => {
        if (previous.folderId !== linked.info.id) new VaultSyncStore(sqlite).reset();
        writeConfig({ ...previous, folder: null, network: { endpoint, credentials: saveNetworkCredentials(credentials) },
          folderId: linked.info.id, enabled: previous.network ? previous.enabled : true, encrypted: true,
          encryptionIdentity: encryptionIdentity(linked.info.encryption), passphrase: null, lastError: null });
      });
    } catch (error) {
      linked.session.controller.abort();
      linked.session.folder.lock();
      if (error instanceof NetworkSyncCancelled) throw error;
      throw new NetworkSyncError('无法在本机保存网络同步设置');
    }
    this.releaseNetwork();
    this.network = linked.session;
    this.key = null;
    this.schedule();
    return this.execute();
  }

  private async openNetwork(endpoint: string, credentials: NetworkCredentials, previous: SyncConfig) {
    const controller = new AbortController();
    this.openingNetwork = controller;
    try {
      this.assertNetworkContinuing(controller.signal);
      const io = new HttpExchangeIO(endpoint, credentials.token, { signal: controller.signal });
      const inspected = await VaultObjectExchange.inspect(io);
      if (previous.network) verifyNetwork(inspected, previous);
      else if (inspected && previous.folderId === inspected.id && previous.encryptionIdentity !== null) verifyNetwork(inspected, previous);
      if (inspected && !inspected.encryption) throw new NetworkSyncError('中继已有未加密的同步数据，请选择加密中继');
      const { info, folder } = await VaultObjectExchange.connect(io, credentials.passphrase, inspected?.id ?? null,
        { requireEncryption: true, random: randomBytes });
      if (controller.signal.aborted || this.suspensions > 0) {
        folder.lock();
        throw new NetworkSyncCancelled();
      }
      if (!info.encryption || (inspected && (info.id !== inspected.id ||
        encryptionIdentity(info.encryption) !== encryptionIdentity(inspected.encryption)))) {
        folder.lock();
        throw new NetworkSyncError('中继的同步数据或加密设置已变化，请重新连接');
      }
      return { info, session: { endpoint, token: credentials.token, controller, io, folder, devices: [] } satisfies NetworkSession };
    } catch (error) {
      const cancelled = this.suspensions > 0 || controller.signal.aborted;
      controller.abort();
      if (cancelled) throw new NetworkSyncCancelled();
      if (error instanceof NetworkSyncError) throw error;
      throw new NetworkSyncError('无法连接中继，请检查网络、连接令牌和同步口令');
    } finally {
      if (this.openingNetwork === controller) this.openingNetwork = null;
    }
  }

  /** 解锁加密的同步文件夹（口令只保存在本机） */
  async providePassphrase(passphrase: string): Promise<void> {
    this.assertAvailable();
    this.unlocking = this.unlockFolder(passphrase).finally(() => { this.unlocking = null; });
    return this.unlocking;
  }

  private async unlockFolder(passphrase: string): Promise<void> {
    const config = readConfig();
    if (!config.folder) throw new Error('尚未连接同步文件夹');
    const info = await SyncFolder.readInfo(config.folder);
    if (!info?.encryption) throw new Error('同步文件夹没有加密');
    if (info.id !== config.folderId) throw new Error('同步文件夹已被替换，请重新连接');
    assertFolderKind(info, syncKind(config.folder));
    assertEncryption(config, info);
    const unlocked = unlockWithLegacyWhitespace(passphrase, info.encryption);
    this.key = unlocked.key;
    writeConfig({
      ...config,
      encryptionIdentity: encryptionIdentity(info.encryption),
      passphrase: safeStorage.isEncryptionAvailable() ? safeStorage.encryptString(unlocked.passphrase).toString('base64') : null,
    });
  }

  disconnect(): void {
    this.assertAvailable();
    this.stop();
    this.key = null;
    this.releaseNetwork();
    writeConfig({ ...readConfig(), folder: null, network: null, enabled: false, passphrase: null });
  }

  update(input: { enabled?: unknown; intervalMinutes?: unknown; deviceName?: unknown; scope?: unknown }): void {
    this.assertAvailable();
    const config = readConfig();
    const scope = input.scope === undefined ? config.scope : parseVaultSyncScope(input.scope);
    if (typeof input.deviceName === 'string' && input.deviceName.trim()) {
      writeIdentity({ ...readIdentity(), name: input.deviceName.trim().slice(0, 40) });
    }
    const interval = SYNC_INTERVALS.find((minutes) => minutes === input.intervalMinutes) ?? config.intervalMinutes;
    const enabled = typeof input.enabled === 'boolean' ? input.enabled && !!(config.folder || config.network) : config.enabled;
    writeConfig({ ...config, enabled, intervalMinutes: interval, scope });
    this.schedule();
  }

  private assertAvailable(): void {
    if (this.suspensions > 0) throw new Error('正在关闭或切换知识库，请稍候');
    if (this.running || this.unlocking || this.historyWork) throw new Error('正在同步、解锁或读取版本，请稍候');
  }

  private storedPassphrase(config: SyncConfig): string | null {
    if (!config.passphrase || !safeStorage.isEncryptionAvailable()) return null;
    try {
      return safeStorage.decryptString(Buffer.from(config.passphrase, 'base64'));
    } catch {
      return null;
    }
  }

  private async folderForSync(config: SyncConfig): Promise<SyncFolder> {
    if (!config.folder) throw new Error('尚未连接同步文件夹');
    const info = await SyncFolder.readInfo(config.folder);
    if (!info) throw new Error(`同步文件夹不可用：${config.folder}`);
    if (info.id !== config.folderId) throw new Error('同步文件夹已被替换，请重新连接');
    assertFolderKind(info, syncKind(config.folder));
    assertEncryption(config, info);
    if (info.encryption && !this.key) {
      const passphrase = this.storedPassphrase(config);
      if (!passphrase) throw new Error('需要输入同步口令');
      this.key = unlock(passphrase, info.encryption);
    }
    if (config.encryptionIdentity === null) writeConfig({ ...config, encryptionIdentity: encryptionIdentity(info.encryption) });
    return new SyncFolder(config.folder, info.encryption ? this.key : null);
  }

  private releaseNetwork(): void {
    this.network?.controller.abort();
    this.network?.folder.lock();
    this.network = null;
  }

  private assertNetworkContinuing(signal?: AbortSignal): void {
    if (this.suspensions > 0 || signal?.aborted) throw new NetworkSyncCancelled();
  }

  private async networkForSync(config: SyncConfig): Promise<VaultObjectExchange> {
    const relay = config.network;
    if (!relay) throw new NetworkSyncError('尚未连接网络同步');
    if (this.network?.endpoint === relay.endpoint) {
      verifyNetwork(await VaultObjectExchange.inspect(this.network.io), config);
      this.assertNetworkContinuing(this.network.controller.signal);
      return this.network.folder;
    }
    const credentials = readNetworkCredentials(relay.credentials);
    if (!credentials) throw new NetworkSyncError('需要重新输入网络同步的连接令牌和口令');
    const { session } = await this.openNetwork(relay.endpoint, credentials, config);
    if (session.controller.signal.aborted || this.suspensions > 0) {
      session.controller.abort();
      session.folder.lock();
      throw new NetworkSyncCancelled();
    }
    this.releaseNetwork();
    this.network = session;
    return session.folder;
  }

  private historyVault() {
    const manager = getWorkspaceManager();
    const vault = manager.getActiveVault();
    const config = readConfig();
    if (!vault || !config.folderId || (!config.folder && !config.network)) throw new Error('请先连接原目录知识库同步');
    return { vault, config, context: JSON.stringify([manager.getCurrent().id, config.folderId]),
      store: new VaultSyncStore(getSQLiteService()) };
  }

  listHistory(query: unknown) {
    if (this.suspensions > 0) throw new Error('正在切换知识库，请稍候');
    return this.historyVault().store.history(parseHistoryQuery(query));
  }

  private inHistory<T>(work: () => Promise<T>): Promise<T> {
    this.assertAvailable();
    const pending = work();
    this.historyWork = pending;
    return pending.finally(() => { this.historyWork = null; });
  }

  private async historySource() {
    const { vault, config, context, store } = this.historyVault();
    const folder = config.network ? await this.networkForSync(config) : await this.folderForSync(config);
    this.assertNetworkContinuing(config.network ? this.network?.controller.signal : undefined);
    return { vault, folder, context, scope: config.scope, files: vault.files,
      version: (id: string) => store.version(id), localFile: (path: string) => store.localFile(path) };
  }

  previewHistory(id: unknown) {
    return this.inHistory(async () => previewVaultHistory(await this.historySource(), id));
  }

  restoreHistory(ticket: unknown) {
    return this.inHistory(async () => {
      await flushWindows();
      this.assertNetworkContinuing();
      const source = await this.historySource();
      const restored = await restoreVaultHistory(source, ticket);
      if (restored) {
        const changed = source.vault.reconcile();
        if (changed.length > 0) {
          for (const window of BrowserWindow.getAllWindows()) window.webContents.send('workspace:filesChanged', changed);
        }
      }
      return restored;
    });
  }

  private async bookmarkConnection(scope: unknown) {
    const config = readConfig();
    const manager = getWorkspaceManager();
    const managed = config.network && managedVaultConnection(config.network.endpoint);
    if (!managed || scope !== manager.getCurrent().id || !manager.getActiveVault()) {
      throw new Error('请选择已连接账号同步的当前知识库');
    }
    await this.networkForSync(config);
    const session = this.network;
    if (!session || session.endpoint !== config.network?.endpoint) throw new Error('网络同步连接已变化');
    this.assertNetworkContinuing(session.controller.signal);
    return { managed, client: new SyncHubClient(managed.endpoint, { signal: session.controller.signal }), token: session.token };
  }

  readPrivateBookmarks(scope: unknown) {
    return this.inHistory(async () => {
      const { managed, client, token } = await this.bookmarkConnection(scope);
      return { ...managed, ...await client.readBookmarks(token, managed.vaultId) };
    });
  }

  savePrivateBookmarks(scope: unknown, binding: Partial<BookmarkBinding> | null, revision: unknown, payload: unknown) {
    return this.inHistory(async () => {
      const { managed, client, token } = await this.bookmarkConnection(scope);
      if (managed.endpoint !== binding?.endpoint || managed.vaultId !== binding.vaultId || typeof binding.account !== 'string' ||
          (revision !== null && typeof revision !== 'string') || typeof payload !== 'string') throw new Error('书签同步连接无效');
      return client.saveBookmarks(token, managed.vaultId, binding.account, revision, payload);
    });
  }

  /** 立即同步；已有同步在进行时返回同一次的结果 */
  runNow(): Promise<SyncResult> {
    if (this.running) return this.running;
    try { this.assertAvailable(); } catch (error) { return Promise.reject(error); }
    this.running = this.execute().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async runQuietly(): Promise<void> {
    try {
      await this.runNow();
    } catch {
      // 错误已记录到 lastError，在设置页显示
    }
  }

  private async execute(): Promise<SyncResult> {
    const config = readConfig();
    const identity = syncIdentity();
    try {
      const manager = getWorkspaceManager();
      const vault = manager.getActiveVault();
      const sqlite = getSQLiteService();
      const context = { deviceId: identity.deviceId, deviceName: identity.name };
      let result: SyncResult;
      if (vault) {
        const folder = config.network ? await this.networkForSync(config) : await this.folderForSync(config);
        await flushWindows();
        if (config.network) this.assertNetworkContinuing(this.network?.controller.signal);
        const synced = await runVaultSync({
          ...context,
          folder,
          files: vault.files,
          scope: config.scope,
          store: new VaultSyncStore(sqlite),
          uuid: randomUUID,
          sha256: () => {
            const hash = createHash('sha256');
            return { update: (bytes) => { hash.update(bytes); }, hex: () => hash.digest('hex') };
          },
        });
        const devices = config.network ? synced.devices.map(({ deviceId, name, lastSeq, updatedAt }) =>
          ({ deviceId, name, lastSeq, updatedAt })) : synced.devices;
        result = { ...synced, devices, changedItemIds: vault.reconcile() };
      } else {
        if (config.network) throw new NetworkSyncError('网络同步只适用于原目录知识库');
        const folder = await this.folderForSync(config);
        result = await runSync({ ...context, folder, store: new SqliteSyncStore(sqlite, manager.getCurrent().attachmentsPath) });
      }
      const { devices: _devices, changedItemIds, ...summary } = result;
      if (config.network && this.network) this.network.devices = result.devices;
      writeConfig({ ...readConfig(), lastSyncAt: new Date().toISOString(), lastResult: summary, lastError: null });
      if (changedItemIds.length > 0) {
        const channel = vault ? 'workspace:filesChanged' : 'sync:applied';
        for (const window of BrowserWindow.getAllWindows()) window.webContents.send(channel, changedItemIds);
      }
      return result;
    } catch (error) {
      if (config.network) {
        if (this.suspensions > 0 || this.network?.controller.signal.aborted || error instanceof NetworkSyncCancelled) {
          throw new NetworkSyncCancelled();
        }
        const safe = error instanceof NetworkSyncError ? error : new NetworkSyncError('网络同步失败，请检查中继连接和同步凭据后重试');
        writeConfig({ ...readConfig(), lastSyncAt: new Date().toISOString(), lastError: safe.message });
        throw safe;
      }
      const message = error instanceof Error ? error.message : String(error);
      console.error('[Sync] 同步失败:', error);
      writeConfig({ ...readConfig(), lastSyncAt: new Date().toISOString(), lastError: message });
      throw error;
    }
  }
}

let service: SyncService | null = null;

export function getSyncService(): SyncService {
  if (!service) service = new SyncService();
  return service;
}

const CHANNELS = [
  'sync:getStatus',
  'sync:chooseFolder',
  'sync:connect',
  'sync:connectNetwork',
  'sync:requestHub',
  'sync:preferenceCredentials',
  'sync:providePassphrase',
  'sync:disconnect',
  'sync:update',
  'sync:runNow',
  'sync:listHistory',
  'sync:previewHistory',
  'sync:restoreHistory',
  'sync:readPrivateBookmarks',
  'sync:savePrivateBookmarks',
] as const;

function requireSyncFrame(event: IpcMainInvokeEvent): void {
  const frame = event.senderFrame;
  if (!frame?.url || frame !== event.sender.mainFrame || !BrowserWindow.fromWebContents(event.sender)) {
    throw new Error('仅可从 Code Reader 界面访问同步服务');
  }
  const current = new URL(frame.url);
  current.search = '';
  current.hash = '';
  const expected = process.env.NODE_ENV === 'development' ? 'http://localhost:5173/'
    : pathToFileURL(join(app.getAppPath(), 'dist', 'index.html')).href;
  if (current.href !== expected) throw new Error('同步请求来源无效');
}

export function registerSyncHandlers(): void {
  const sync = getSyncService();
  ipcMain.handle('sync:getStatus', () => sync.status());
  ipcMain.handle('sync:chooseFolder', async (event) => {
    const owner = BrowserWindow.fromWebContents(event.sender);
    const options = {
      title: '选择同步文件夹（例如 iCloud Drive、Dropbox 或 Syncthing 中的文件夹）',
      properties: ['openDirectory' as const, 'createDirectory' as const],
    };
    const picked = owner ? await dialog.showOpenDialog(owner, options) : await dialog.showOpenDialog(options);
    if (picked.canceled || picked.filePaths.length === 0) return null;
    return sync.inspectFolder(picked.filePaths[0]);
  });
  ipcMain.handle('sync:connect', (_event, input: { folder?: unknown; passphrase?: unknown }) => {
    if (typeof input?.folder !== 'string') throw new Error('同步文件夹无效');
    return sync.connect({ folder: input.folder, passphrase: typeof input.passphrase === 'string' ? input.passphrase : undefined });
  });
  ipcMain.handle('sync:connectNetwork', (_event, input: { endpoint?: unknown; token?: unknown; passphrase?: unknown }) => {
    if (typeof input?.endpoint !== 'string' || typeof input.token !== 'string' || typeof input.passphrase !== 'string') {
      throw new NetworkSyncError('请输入中继地址、连接令牌和同步口令');
    }
    return sync.connectNetwork({ endpoint: input.endpoint, token: input.token, passphrase: input.passphrase });
  });
  ipcMain.handle('sync:requestHub', async (event, endpoint: string, command: SyncHubCommand) => {
    requireSyncFrame(event);
    const controller = new AbortController();
    const cancel = () => controller.abort();
    event.sender.once('destroyed', cancel);
    try { return await requestSyncHub(endpoint, command, { signal: controller.signal }); }
    finally { event.sender.removeListener('destroyed', cancel); }
  });
  ipcMain.handle('sync:preferenceCredentials', (event, action: unknown, binding: unknown, secret: unknown) => {
    requireSyncFrame(event);
    return preferenceCredentials(action, binding, secret);
  });
  ipcMain.handle('sync:providePassphrase', (_event, passphrase: unknown) => {
    if (typeof passphrase !== 'string' || !passphrase) throw new Error('请输入同步口令');
    return sync.providePassphrase(passphrase);
  });
  ipcMain.handle('sync:disconnect', () => sync.disconnect());
  ipcMain.handle('sync:update', (_event, input: Record<string, unknown>) => sync.update(input ?? {}));
  ipcMain.handle('sync:runNow', () => sync.runNow());
  ipcMain.handle('sync:listHistory', (event, query: unknown) => {
    requireSyncFrame(event);
    return sync.listHistory(query);
  });
  ipcMain.handle('sync:previewHistory', (event, id: unknown) => {
    requireSyncFrame(event);
    return sync.previewHistory(id);
  });
  ipcMain.handle('sync:restoreHistory', (event, ticket: unknown) => {
    requireSyncFrame(event);
    return sync.restoreHistory(ticket);
  });
  ipcMain.handle('sync:readPrivateBookmarks', (event, scope: unknown) => {
    requireSyncFrame(event);
    return sync.readPrivateBookmarks(scope);
  });
  ipcMain.handle('sync:savePrivateBookmarks', (event, scope: unknown, binding: Partial<BookmarkBinding> | null, revision: unknown, payload: unknown) => {
    requireSyncFrame(event);
    return sync.savePrivateBookmarks(scope, binding, revision, payload);
  });
}

export function cleanupSyncHandlers(): void {
  getSyncService().stop();
  for (const channel of CHANNELS) ipcMain.removeHandler(channel);
}
