import { normalizeRelayEndpoint } from './http.js';
import { BOOKMARKS_PAYLOAD_LIMIT, PREFERENCES_PAYLOAD_LIMIT } from './protocol.js';

const idPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;
const tokenPattern = /^[A-Za-z0-9_-]{43}$/u;
const accountPattern = /^[a-z0-9][a-z0-9._@+-]{2,63}$/u;
const responseLimit = 128 * 1024;
const timeout = 12_000;

export interface SyncHubAccount { account: string; session: string }
export interface SyncHubVault { id: string; name: string; owner?: string }
export interface SyncHubInvitation extends SyncHubVault { owner: string }
export interface SyncHubMember { account: string; status: 'pending' | 'active' }
export interface SyncHubDevice { id: string; name: string; createdAt: number; account?: string }
export interface SyncHubDeviceGrant { device: SyncHubDevice; token: string }
export interface SyncHubPreferences { revision: string; payload: string; updatedAt: number }
export interface SyncHubBookmarks { account: string; profile: SyncHubPreferences | null }
export interface PreferenceDeviceCredentials { id: string; token: string; expiresAt: number }

type LoginInput = { account: string; password: string };
type RegisterInput = LoginInput & { invite: string };
type NameInput = { name: string };

export type SyncHubCommand =
  | ({ action: 'login' } & LoginInput)
  | ({ action: 'register' } & RegisterInput)
  | { action: 'logout' | 'listVaults'; session: string }
  | ({ action: 'createVault'; session: string } & NameInput)
  | { action: 'listDevices'; session: string; vaultId: string }
  | ({ action: 'createDevice'; session: string; vaultId: string } & NameInput)
  | { action: 'revokeDevice'; session: string; vaultId: string; deviceId: string }
  | { action: 'listInvitations'; session: string }
  | { action: 'acceptInvitation' | 'declineInvitation'; session: string; vaultId: string }
  | { action: 'listMembers'; session: string; vaultId: string }
  | { action: 'inviteMember' | 'removeMember'; session: string; vaultId: string; account: string }
  | { action: 'readPreferences'; session: string }
  | { action: 'savePreferences'; session: string; revision: string | null; payload: string }
  | { action: 'issuePreferenceDevice'; session: string }
  | { action: 'revokePreferenceDevice'; token: string };

interface HubResults {
  login: SyncHubAccount;
  register: SyncHubAccount;
  logout: void;
  listVaults: SyncHubVault[];
  createVault: SyncHubVault;
  listDevices: SyncHubDevice[];
  createDevice: SyncHubDeviceGrant;
  revokeDevice: void;
  listInvitations: SyncHubInvitation[];
  acceptInvitation: void;
  declineInvitation: void;
  listMembers: SyncHubMember[];
  inviteMember: SyncHubMember;
  removeMember: void;
  readPreferences: SyncHubPreferences | null;
  savePreferences: SyncHubPreferences;
  issuePreferenceDevice: PreferenceDeviceCredentials;
  revokePreferenceDevice: void;
}

export type SyncHubResult<Command extends SyncHubCommand> = HubResults[Command['action']];

class HubResponseError extends Error {
  constructor(message: string, readonly status?: number) { super(message); }
}

function invalidResponse(): HubResponseError {
  return new HubResponseError('同步账号服务返回了无效数据');
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalidResponse();
  return value as Record<string, unknown>;
}

function nameOf(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 80 || /[\u0000-\u001f\u007f-\u009f]/u.test(value)) {
    throw invalidResponse();
  }
  return value;
}

function idOf(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length !== 36 || !idPattern.test(value)) throw new Error(`${label}编号无效`);
  return value;
}

export function syncHubVaultEndpoint(endpoint: string, vaultId: string): string {
  return `${normalizeRelayEndpoint(endpoint)}/vaults/${idOf(vaultId, '知识库')}`;
}

export function managedVaultConnection(endpoint: string) {
  const normalized = normalizeRelayEndpoint(endpoint);
  const match = /^(.*)\/vaults\/([^/]+)$/u.exec(normalized);
  return match && idPattern.test(match[2]!) ? { endpoint: match[1]!, vaultId: match[2]! } : null;
}

function credential(value: unknown): string {
  if (typeof value !== 'string' || !tokenPattern.test(value)) throw new Error('同步账号凭据无效');
  return value;
}

function accountOf(value: unknown): string {
  if (typeof value !== 'string' || value.trim() !== value || !accountPattern.test(value)) throw invalidResponse();
  return value;
}

function memberAccount(input: unknown): string {
  if (typeof input !== 'string' || input.length > 128 || /[^\x00-\x7f]/u.test(input)) throw new Error('请输入有效的协作者账号');
  const account = input.trim().toLowerCase();
  if (!accountPattern.test(account)) throw new Error('请输入有效的协作者账号');
  return account;
}

function vaultOf(value: unknown): SyncHubVault {
  const { id, name, owner } = record(value);
  if (typeof id !== 'string' || id.length !== 36 || !idPattern.test(id)) throw invalidResponse();
  const vault = { id, name: nameOf(name) };
  return owner === undefined ? vault : { ...vault, owner: accountOf(owner) };
}

function deviceOf(value: unknown): SyncHubDevice {
  const { id, name } = vaultOf(value);
  const { createdAt, account } = record(value);
  if (typeof createdAt !== 'number' || !Number.isSafeInteger(createdAt) || createdAt < 0 || createdAt > 8_640_000_000_000_000) {
    throw invalidResponse();
  }
  const device = { id, name, createdAt };
  return account === undefined ? device : { ...device, account: accountOf(account) };
}

function memberOf(value: unknown): SyncHubMember {
  const { account, status } = record(value);
  if (status !== 'pending' && status !== 'active') throw invalidResponse();
  return { account: accountOf(account), status };
}

function preferencePayload(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 72 && value.length <= PREFERENCES_PAYLOAD_LIMIT && value.length % 4 === 0 &&
    /^[A-Za-z0-9+/]+={0,2}$/u.test(value) && value.startsWith('UFJGM');
}

function bookmarkPayload(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 72 && value.length <= BOOKMARKS_PAYLOAD_LIMIT && value.length % 4 === 0 &&
    /^[A-Za-z0-9+/]+={0,2}$/u.test(value) && value.startsWith('QktN');
}

function preferencesOf(value: unknown, validate = preferencePayload): SyncHubPreferences {
  const { revision, payload, updatedAt } = record(value);
  if (typeof revision !== 'string' || revision.length !== 36 || !idPattern.test(revision) || !validate(payload) ||
      typeof updatedAt !== 'number' || !Number.isSafeInteger(updatedAt) || updatedAt < 0 || updatedAt > 8_640_000_000_000_000) {
    throw invalidResponse();
  }
  return { revision, payload, updatedAt };
}

async function readJson(response: Response, limit = responseLimit): Promise<Record<string, unknown>> {
  const length = response.headers.get('Content-Length');
  if (length !== null && Number(length) > limit) {
    void response.body?.cancel().catch(() => undefined);
    throw new HubResponseError('同步账号服务响应过大');
  }
  const reader = response.body?.getReader();
  if (!reader) throw invalidResponse();
  const decode = new TextDecoder('utf-8', { fatal: true });
  let size = 0;
  let text = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return record(JSON.parse(text + decode.decode()));
      size += value.length;
      if (size > limit) {
        await reader.cancel().catch(() => undefined);
        throw new HubResponseError('同步账号服务响应过大');
      }
      text += decode.decode(value, { stream: true });
    }
  } catch (failure) {
    if (failure instanceof HubResponseError) throw failure;
    if (failure instanceof SyntaxError || failure instanceof TypeError) throw invalidResponse();
    throw failure;
  } finally {
    reader.releaseLock();
  }
}

const errors: Record<number, string> = {
  400: '同步账号请求无效，请检查输入',
  401: '账号、密码或登录状态无效，请重新登录',
  403: '无权执行此操作，请检查注册邀请或服务权限',
  404: '同步账号服务或指定的远程资源不存在',
  409: '账号已存在，或远程资源已发生变化',
  413: '同步账号请求过大',
  429: '操作频繁或同步账号已达到服务限额',
  503: '同步账号服务暂不可用',
};

export class SyncHubClient {
  readonly endpoint: string;
  private readonly signal?: AbortSignal;

  constructor(endpoint: string, { signal }: { signal?: AbortSignal } = {}) {
    if (typeof endpoint !== 'string' || endpoint.length > 4096) throw new Error('请输入有效的同步账号服务地址');
    this.endpoint = normalizeRelayEndpoint(endpoint);
    this.signal = signal;
  }

  vaultEndpoint(vaultId: string): string {
    return syncHubVaultEndpoint(this.endpoint, vaultId);
  }

  register(input: RegisterInput): Promise<SyncHubAccount> {
    return this.signIn('register', { account: input?.account, password: input?.password, invite: input?.invite });
  }

  login(input: LoginInput): Promise<SyncHubAccount> {
    return this.signIn('login', { account: input?.account, password: input?.password });
  }

  async logout(session: string): Promise<void> {
    await this.request('logout', { method: 'POST', session }, 204);
  }

  async listVaults(session: string): Promise<SyncHubVault[]> {
    const { vaults } = await this.json('vaults', { session });
    if (!Array.isArray(vaults)) throw invalidResponse();
    return vaults.map(vaultOf);
  }

  async createVault(session: string, input: NameInput): Promise<SyncHubVault> {
    const { vault } = await this.json('vaults', { method: 'POST', session, body: this.nameInput(input) }, 201);
    return vaultOf(vault);
  }

  async listDevices(session: string, vaultId: string): Promise<SyncHubDevice[]> {
    const { devices } = await this.json(this.devicesPath(vaultId), { session });
    if (!Array.isArray(devices)) throw invalidResponse();
    return devices.map(deviceOf);
  }

  async createDevice(session: string, vaultId: string, input: NameInput): Promise<SyncHubDeviceGrant> {
    const { device, token } = await this.json(this.devicesPath(vaultId), { method: 'POST', session, body: this.nameInput(input) }, 201);
    if (typeof token !== 'string' || !tokenPattern.test(token)) throw invalidResponse();
    return { device: deviceOf(device), token };
  }

  async revokeDevice(session: string, vaultId: string, deviceId: string): Promise<void> {
    await this.request(`${this.devicesPath(vaultId)}/${idOf(deviceId, '设备')}`, { method: 'DELETE', session }, 204);
  }

  async listInvitations(session: string): Promise<SyncHubInvitation[]> {
    const { invitations } = await this.json('invitations', { session });
    if (!Array.isArray(invitations)) throw invalidResponse();
    return invitations.map((value) => ({ ...vaultOf(value), owner: accountOf(record(value).owner) }));
  }

  acceptInvitation(session: string, vaultId: string): Promise<void> {
    return this.request(`invitations/${idOf(vaultId, '知识库')}`, { method: 'POST', session }, 204);
  }

  declineInvitation(session: string, vaultId: string): Promise<void> {
    return this.request(`invitations/${idOf(vaultId, '知识库')}`, { method: 'DELETE', session }, 204);
  }

  async listMembers(session: string, vaultId: string): Promise<SyncHubMember[]> {
    const { members } = await this.json(this.membersPath(vaultId), { session });
    if (!Array.isArray(members)) throw invalidResponse();
    return members.map(memberOf);
  }

  async inviteMember(session: string, vaultId: string, input: { account: string }): Promise<SyncHubMember> {
    const { member } = await this.json(this.membersPath(vaultId), { method: 'POST', session, body: { account: memberAccount(input?.account) } }, 201);
    return memberOf(member);
  }

  async removeMember(session: string, vaultId: string, account: string): Promise<void> {
    await this.request(`${this.membersPath(vaultId)}/${encodeURIComponent(memberAccount(account))}`, { method: 'DELETE', session }, 204);
  }

  async readPreferences(session: string): Promise<SyncHubPreferences | null> {
    const { preferences } = await this.json('preferences', { session });
    return preferences === null ? null : preferencesOf(preferences);
  }

  async savePreferences(session: string, revision: string | null, payload: string): Promise<SyncHubPreferences> {
    if (!preferencePayload(payload)) throw new Error('偏好档案必须先在本机加密');
    const body = { revision: revision === null ? null : idOf(revision, '偏好版本'), payload };
    const { preferences } = await this.json('preferences', { method: 'POST', session, body });
    return preferencesOf(preferences);
  }

  async readBookmarks(token: string, vaultId: string): Promise<SyncHubBookmarks> {
    return this.bookmarkRecord(`vaults/${idOf(vaultId, '知识库')}/bookmarks`, { session: token });
  }

  async saveBookmarks(token: string, vaultId: string, account: string, revision: string | null, payload: string): Promise<SyncHubBookmarks | null> {
    if (!bookmarkPayload(payload)) throw new Error('书签档案必须先在本机加密');
    const body = { account: accountOf(account), revision: revision === null ? null : idOf(revision, '书签版本'), payload };
    try {
      return await this.bookmarkRecord(`vaults/${idOf(vaultId, '知识库')}/bookmarks`, { method: 'POST', session: token, body });
    } catch (error) {
      if (error instanceof HubResponseError && error.status === 409) return null;
      throw error;
    }
  }

  private bookmarkRecord(path: string, options: HubRequest): Promise<SyncHubBookmarks> {
    return this.request(path, options, 200, async (response) => {
      const { account, profile } = await readJson(response, BOOKMARKS_PAYLOAD_LIMIT + 512);
      return { account: accountOf(account), profile: profile === null ? null : preferencesOf(profile, bookmarkPayload) };
    });
  }

  async issuePreferenceDevice(session: string): Promise<PreferenceDeviceCredentials> {
    const { id, token, expiresAt } = await this.json('preferences/device', { method: 'POST', session }, 201);
    if (typeof id !== 'string' || id.length !== 36 || !idPattern.test(id) || typeof token !== 'string' ||
        token.length !== 43 || !tokenPattern.test(token) || typeof expiresAt !== 'number' ||
        !Number.isSafeInteger(expiresAt) || expiresAt < 0 || expiresAt > 8_640_000_000_000_000) throw invalidResponse();
    return { id, token, expiresAt };
  }

  revokePreferenceDevice(token: string): Promise<void> {
    return this.request('preferences/device', { method: 'DELETE', session: token }, 204);
  }

  private nameInput(input: NameInput): NameInput {
    const name = input?.name;
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 80 || /[\u0000-\u001f\u007f-\u009f]/u.test(name)) {
      throw new Error('请输入有效名称');
    }
    return { name: name.trim() };
  }

  private devicesPath(vaultId: string): string {
    return `vaults/${idOf(vaultId, '知识库')}/devices`;
  }

  private membersPath(vaultId: string): string {
    return `vaults/${idOf(vaultId, '知识库')}/members`;
  }

  private async signIn(action: 'register' | 'login', input: LoginInput & { invite?: string }): Promise<SyncHubAccount> {
    const { password, invite } = input;
    const name = typeof input.account === 'string' ? input.account.trim().toLowerCase() : '';
    if (!accountPattern.test(name) || typeof password !== 'string' || !password.trim() || password.length < 12 || password.length > 256 ||
        (action === 'register' && (typeof invite !== 'string' || !invite.trim() || invite.length > 4096))) {
      throw new Error('请输入有效的同步账号和密码，注册时还需要服务邀请');
    }
    const body = action === 'register' ? { account: name, password, invite } : { account: name, password };
    const { account, session } = await this.json(action, { method: 'POST', body }, action === 'register' ? 201 : 200);
    if (account !== name || typeof session !== 'string' || !tokenPattern.test(session)) throw invalidResponse();
    return { account, session };
  }

  private json(path: string, options: HubRequest, status = 200): Promise<Record<string, unknown>> {
    return this.request(path, options, status, readJson);
  }

  private request(path: string, options: HubRequest, status: number): Promise<void>;
  private request<T>(path: string, options: HubRequest, status: number, read: (response: Response) => Promise<T>): Promise<T>;
  private async request<T>(path: string, options: HubRequest, status: number, read?: (response: Response) => Promise<T>): Promise<T | void> {
    const headers = new Headers({ Accept: 'application/json' });
    if ('session' in options) headers.set('Authorization', `Bearer ${credential(options.session)}`);
    if (options.body) headers.set('Content-Type', 'application/json');
    if (this.signal?.aborted) throw new Error('同步账号请求已取消');
    const controller = new AbortController();
    const abort = () => controller.abort();
    this.signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(abort, timeout);
    try {
      const response = await fetch(`${this.endpoint}/hub/v1/${path}`, { method: options.method ?? 'GET', headers,
        body: options.body && JSON.stringify(options.body), signal: controller.signal, credentials: 'omit', cache: 'no-store',
        redirect: 'error', referrerPolicy: 'no-referrer' });
      if (response.status !== status) {
        void response.body?.cancel().catch(() => undefined);
        throw new HubResponseError(errors[response.status] ?? '同步账号服务暂时无法完成请求', response.status);
      }
      if (read) return await read(response);
      void response.body?.cancel().catch(() => undefined);
    } catch (failure) {
      if (this.signal?.aborted) throw new Error('同步账号请求已取消');
      if (controller.signal.aborted) throw new Error('连接同步账号服务超时');
      if (failure instanceof HubResponseError) throw failure;
      throw new Error('无法连接同步账号服务');
    } finally {
      clearTimeout(timer);
      this.signal?.removeEventListener('abort', abort);
    }
  }
}

interface HubRequest {
  method?: 'GET' | 'POST' | 'DELETE';
  session?: string;
  body?: object;
}

export function requestSyncHub<Command extends SyncHubCommand>(endpoint: string, command: Command,
  options?: { signal?: AbortSignal }): Promise<SyncHubResult<Command>>;
export function requestSyncHub(endpoint: string, command: SyncHubCommand, options?: { signal?: AbortSignal }): Promise<HubResults[keyof HubResults]> {
  const client = new SyncHubClient(endpoint, options);
  switch (command?.action) {
    case 'register': return client.register(command);
    case 'login': return client.login(command);
    case 'logout': return client.logout(command.session);
    case 'listVaults': return client.listVaults(command.session);
    case 'createVault': return client.createVault(command.session, command);
    case 'listDevices': return client.listDevices(command.session, command.vaultId);
    case 'createDevice': return client.createDevice(command.session, command.vaultId, command);
    case 'revokeDevice': return client.revokeDevice(command.session, command.vaultId, command.deviceId);
    case 'listInvitations': return client.listInvitations(command.session);
    case 'acceptInvitation': return client.acceptInvitation(command.session, command.vaultId);
    case 'declineInvitation': return client.declineInvitation(command.session, command.vaultId);
    case 'listMembers': return client.listMembers(command.session, command.vaultId);
    case 'inviteMember': return client.inviteMember(command.session, command.vaultId, command);
    case 'removeMember': return client.removeMember(command.session, command.vaultId, command.account);
    case 'readPreferences': return client.readPreferences(command.session);
    case 'savePreferences': return client.savePreferences(command.session, command.revision, command.payload);
    case 'issuePreferenceDevice': return client.issuePreferenceDevice(command.session);
    case 'revokePreferenceDevice': return client.revokePreferenceDevice(command.token);
    default: return Promise.reject(new Error('同步账号操作无效'));
  }
}
