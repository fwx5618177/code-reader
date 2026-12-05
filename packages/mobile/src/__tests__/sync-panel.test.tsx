// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as preferenceCrypto from '@code-reader/vault-sync/preferences';
import { SyncPanel } from '../sync/SyncPanel';

const { connectSyncFolder, connectSyncRelay, inspectSyncFolder, currentSyncFolder, readSyncCredentials, saveSyncCredentials,
  clearSyncCredentials } = vi.hoisted(() => ({
  connectSyncFolder: vi.fn(),
  connectSyncRelay: vi.fn(),
  inspectSyncFolder: vi.fn(),
  currentSyncFolder: vi.fn(),
  readSyncCredentials: vi.fn(),
  saveSyncCredentials: vi.fn(),
  clearSyncCredentials: vi.fn(),
}));
vi.mock('../sync/mobile-session', () => ({ connectSyncFolder, connectSyncRelay, inspectSyncFolder }));
vi.mock('../native-vault', () => ({ mobileVault: { currentSyncFolder, readSyncCredentials, saveSyncCredentials, clearSyncCredentials } }));
const { hub } = vi.hoisted(() => ({ hub: {
  login: vi.fn(), register: vi.fn(), logout: vi.fn(), listVaults: vi.fn(), createVault: vi.fn(),
  listDevices: vi.fn(), createDevice: vi.fn(), revokeDevice: vi.fn(), vaultEndpoint: vi.fn(),
  listInvitations: vi.fn(), acceptInvitation: vi.fn(), declineInvitation: vi.fn(),
  listMembers: vi.fn(), inviteMember: vi.fn(), removeMember: vi.fn(),
  readPreferences: vi.fn(), savePreferences: vi.fn(),
} }));
vi.mock('@code-reader/vault-sync/hub', () => ({ SyncHubClient: class {
  login = hub.login;
  register = hub.register;
  logout = hub.logout;
  listVaults = hub.listVaults;
  createVault = hub.createVault;
  listDevices = hub.listDevices;
  createDevice = hub.createDevice;
  revokeDevice = hub.revokeDevice;
  vaultEndpoint = hub.vaultEndpoint;
  listInvitations = hub.listInvitations;
  acceptInvitation = hub.acceptInvitation;
  declineInvitation = hub.declineInvitation;
  listMembers = hub.listMembers;
  inviteMember = hub.inviteMember;
  removeMember = hub.removeMember;
  readPreferences = hub.readPreferences;
  savePreferences = hub.savePreferences;
} }));

const vault = { id: 'fixture-vault', name: '测试知识库' };
const report = { exported: 1, applied: 0, conflicts: 0, deferred: 0, blockedPaths: [] };
const settingsKey = 'code-reader.sync.' + vault.id;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.resetAllMocks();
  currentSyncFolder.mockResolvedValue({ folder: null });
  readSyncCredentials.mockResolvedValue({ credentials: null });
  saveSyncCredentials.mockResolvedValue({});
  clearSyncCredentials.mockResolvedValue({});
  localStorage.clear();
});
afterEach(() => {
  document.documentElement.removeAttribute('data-theme');
  document.documentElement.removeAttribute('style');
  document.documentElement.classList.remove('reduce-motion');
  vi.unstubAllGlobals();
});

function panel() {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const close = vi.fn();
  const refresh = vi.fn();
  return {
    host,
    mount: () => act(async () => root.render(<SyncPanel vault={vault} open available close={close} refresh={refresh} />)),
    async unmount() {
      await act(async () => root.unmount());
      host.remove();
    },
  };
}

function button(host: HTMLElement, title: string): HTMLButtonElement {
  const found = [...host.querySelectorAll('button')].find((item) => item.textContent?.trim() === title);
  if (!found) throw new Error('缺少按钮 ' + title);
  return found;
}

function field(host: HTMLElement, title: string): HTMLInputElement {
  const found = [...host.querySelectorAll('label')].find((label) => label.textContent?.trim() === title)?.querySelector('input');
  if (!found) throw new Error('缺少输入框 ' + title);
  return found;
}

function enter(target: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(target, value);
  target.dispatchEvent(new Event('input', { bubbles: true }));
}

const hubAddress = 'https://account.example.test/group';
const remoteVault = { id: 'a75ac7ba-42ef-47e3-b297-9137f450088d', name: '云端研究' };
const issuedDevice = { id: 'd9166207-220f-44b2-8990-cdfa4cbc2c6f', name: '测试手机', createdAt: 1_736_378_205_000 };
const accountPassword = 'account-password-not-for-storage';
const accountSession = 'account-session-not-for-storage';
const deviceToken = 'scoped-device-token-for-native-storage';

async function openAccount(host: HTMLElement, network = true) {
  if (network) await act(async () => button(host, '网络同步').click());
  await act(async () => button(host, '帐号同步').click());
  await act(async () => {
    enter(field(host, '帐号服务地址'), hubAddress);
    enter(field(host, '帐号'), 'reader');
    enter(field(host, '帐号密码'), accountPassword);
  });
}

it('手机先预览再应用远端外观，上传外观时保留加密档案里的桌面偏好和插件配置', async () => {
  const passphrase = 'preferences-test-separate-phrase';
  const desktop = { fonts: {}, reading: { fontSize: 22 }, writing: { fontSize: 20 }, reduceTransparency: true, pluginTheme: null };
  const plugins = [{ id: 'writing-tools', source: 'builtin' as const, version: '1.0.0', revision: 'a'.repeat(64), enabled: true }];
  const shortcuts = { search: ['default', 'Mod+Shift+G'], 'plugin:builtin:writing-tools:set-goal': ['Mod+Shift+U', 'Mod+Shift+L'] };
  const pluginConfiguration = { 'plugin:builtin:writing-tools:shared:readingSpeed': 630 };
  const appearance = { mode: 'dark' as const, accent: '#5632be', reduceMotion: true };
  const revision = 'd9166207-220f-44b2-8990-cdfa4cbc2c6f';
  const payload = await preferenceCrypto.sealUserPreferences('reader', passphrase, { appearance, desktop, plugins, shortcuts, pluginConfiguration });
  hub.login.mockResolvedValue({ account: 'reader', session: accountSession });
  hub.listVaults.mockResolvedValue([]);
  hub.readPreferences.mockResolvedValue({ revision, payload, updatedAt: 1 });
  hub.savePreferences.mockResolvedValue({ revision, payload, updatedAt: 2 });
  const fixture = panel();
  const waitForPanel = (ready: () => void) => vi.waitFor(async () => {
    await act(async () => { await new Promise<void>((resolve) => setTimeout(resolve, 15)); });
    ready();
  });
  try {
    await fixture.mount();
    await openAccount(fixture.host, false);
    await act(async () => button(fixture.host, '登录帐号').click());
    await act(async () => button(fixture.host, '个人偏好同步').click());
    await act(async () => enter(field(fixture.host, '偏好加密口令'), passphrase));
    await act(async () => button(fixture.host, '读取远端偏好').click());
    await waitForPanel(() => expect(button(fixture.host, '应用远端偏好').disabled).toBe(false));
    expect(document.documentElement.dataset.theme).toBeUndefined();
    await act(async () => button(fixture.host, '应用远端偏好').click());
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(document.documentElement.style.getPropertyValue('--accent-action')).toBe(appearance.accent);
    const theme = fixture.host.querySelector('select')!;
    await act(async () => { theme.value = 'light'; theme.dispatchEvent(new Event('change', { bubbles: true })); });
    await act(async () => button(fixture.host, '保存本机偏好').click());
    await waitForPanel(() => expect(fixture.host.textContent).toContain('本机外观已保存到帐号。'));
    expect(hub.savePreferences).toHaveBeenCalledTimes(1);
    const [session, expected, cipher] = hub.savePreferences.mock.calls[0]!;
    expect([session, expected]).toEqual([accountSession, revision]);
    expect(await preferenceCrypto.openUserPreferences('reader', passphrase, cipher)).toEqual({
      appearance: { ...appearance, mode: 'light' }, desktop, plugins, shortcuts, pluginConfiguration,
    });
  } finally { await fixture.unmount(); }
});

it('移动端在连接前保存本知识库的同步范围，并将其应用到首次网络同步', async () => {
  const run = vi.fn(async () => report);
  const endpoint = 'https://relay.example.test/team';
  connectSyncRelay.mockResolvedValue({ id: 'target', endpoint, encrypted: true, lock: vi.fn(), run });
  const fixture = panel();
  try {
    await fixture.mount();
    await act(async () => button(fixture.host, '网络同步').click());
    await act(async () => button(fixture.host, '同步范围').click());
    await act(async () => {
      const directory = fixture.host.querySelector<HTMLTextAreaElement>('textarea[aria-label="排除的目录"]')!;
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(directory, '原件\\归档/');
      directory.dispatchEvent(new Event('input', { bubbles: true }));
      fixture.host.querySelector<HTMLInputElement>('input[aria-label="同步视频"]')!.click();
    });
    await act(async () => button(fixture.host, '保存同步范围').click());
    await act(async () => {
      enter(field(fixture.host, '中转服务地址'), endpoint);
      enter(field(fixture.host, '访问令牌'), deviceToken);
      enter(field(fixture.host, '同步口令'), '仅用于设备的口令');
    });
    await act(async () => button(fixture.host, '连接并同步').click());
    const scope = { excludedFolders: ['原件/归档'], excludedAttachments: ['video'] };
    expect(run).toHaveBeenCalledWith(scope);
    expect(JSON.parse(localStorage.getItem(settingsKey)!).scope).toEqual(scope);
  } finally { await fixture.unmount(); }
});

it('手机库主可以邀请账号并撤销待接受的共享邀请', async () => {
  hub.login.mockResolvedValue({ account: 'reader', session: accountSession });
  hub.listVaults.mockResolvedValue([remoteVault]);
  hub.listDevices.mockResolvedValue([]);
  hub.listMembers.mockResolvedValue([]);
  const member = { account: 'partner+notes', status: 'pending' };
  hub.inviteMember.mockResolvedValue(member);
  const fixture = panel();
  try {
    await fixture.mount();
    await openAccount(fixture.host);
    await act(async () => button(fixture.host, '登录帐号').click());
    await act(async () => button(fixture.host, remoteVault.name).click());
    await act(async () => button(fixture.host, '管理共享').click());
    await act(async () => enter(field(fixture.host, '协作者帐号'), member.account));
    await act(async () => button(fixture.host, '发出邀请').click());
    expect(hub.inviteMember).toHaveBeenCalledWith(accountSession, remoteVault.id, { account: member.account });
    expect(fixture.host.textContent).toContain('等待接受');
    await act(async () => button(fixture.host, '撤销邀请').click());
    await act(async () => button(fixture.host, '确认撤销邀请').click());
    expect(hub.removeMember).toHaveBeenCalledWith(accountSession, remoteVault.id, member.account);
    expect(fixture.host.textContent).not.toContain(member.account);
  } finally { await fixture.unmount(); }
});

it('帐号授权只把本库设备令牌接入真实同步面板，明确输入口令后才发起同步', async () => {
  const endpoint = hubAddress + '/vaults/' + remoteVault.id;
  hub.login.mockResolvedValue({ account: 'reader', session: accountSession });
  hub.listVaults.mockResolvedValue([remoteVault]);
  hub.listDevices.mockResolvedValue([]);
  hub.createDevice.mockResolvedValue({ device: issuedDevice, token: deviceToken });
  hub.vaultEndpoint.mockReturnValue(endpoint);
  connectSyncRelay.mockResolvedValue({ id: 'relay-manifest', endpoint, encrypted: true, lock: vi.fn(), run: vi.fn(async () => report) });
  const fixture = panel();
  try {
    await fixture.mount();
    await openAccount(fixture.host);
    await act(async () => button(fixture.host, '登录帐号').click());
    expect(hub.login).toHaveBeenCalledWith({ account: 'reader', password: accountPassword });
    expect(hub.listVaults).toHaveBeenCalledWith(accountSession);
    await act(async () => button(fixture.host, remoteVault.name).click());
    await act(async () => enter(field(fixture.host, '设备名称'), issuedDevice.name));
    await act(async () => button(fixture.host, '授权同步设备').click());
    expect(hub.createDevice).toHaveBeenCalledWith(accountSession, remoteVault.id, { name: issuedDevice.name });
    await act(async () => button(fixture.host, '使用此设备连接').click());
    expect(field(fixture.host, '中转服务地址').value).toBe(endpoint);
    expect(field(fixture.host, '访问令牌').value).toBe(deviceToken);
    expect(field(fixture.host, '同步口令').value).toBe('');
    expect(connectSyncRelay).not.toHaveBeenCalled();

    await act(async () => enter(field(fixture.host, '同步口令'), 'vault-encryption-passphrase'));
    await act(async () => button(fixture.host, '连接并同步').click());
    expect(connectSyncRelay).toHaveBeenCalledWith(vault.id, endpoint, deviceToken, 'vault-encryption-passphrase', undefined);
    expect(saveSyncCredentials).toHaveBeenCalledWith({ folderId: vault.id, transport: 'relay', endpoint, remoteId: 'relay-manifest',
      token: deviceToken, passphrase: 'vault-encryption-passphrase' });
    expect(fixture.host.textContent).toContain('已发送 1 项');
    expect(localStorage.getItem(settingsKey)).toContain(endpoint);
    expect(JSON.stringify(localStorage)).not.toMatch(/account-password|account-session|scoped-device-token|vault-encryption-passphrase/);

    await act(async () => button(fixture.host, '帐号同步').click());
    expect(field(fixture.host, '帐号服务地址').value).toBe(hubAddress);
    await act(async () => {
      enter(field(fixture.host, '帐号'), 'reader');
      enter(field(fixture.host, '帐号密码'), accountPassword);
    });
    await act(async () => button(fixture.host, '登录帐号').click());
    await act(async () => button(fixture.host, remoteVault.name).click());
    expect(button(fixture.host, '授权同步设备').disabled).toBe(true);
    expect(button(fixture.host, '立即同步').disabled).toBe(false);
  } finally { await fixture.unmount(); }
});

it('切换已授权的中转地址会清除设备令牌', async () => {
  hub.login.mockResolvedValue({ account: 'reader', session: accountSession });
  hub.listVaults.mockResolvedValue([remoteVault]);
  hub.listDevices.mockResolvedValue([]);
  hub.createDevice.mockResolvedValue({ device: issuedDevice, token: deviceToken });
  hub.vaultEndpoint.mockReturnValue(hubAddress + '/vaults/' + remoteVault.id);
  const fixture = panel();
  try {
    await fixture.mount();
    await openAccount(fixture.host);
    await act(async () => button(fixture.host, '登录帐号').click());
    await act(async () => button(fixture.host, remoteVault.name).click());
    await act(async () => enter(field(fixture.host, '设备名称'), issuedDevice.name));
    await act(async () => button(fixture.host, '授权同步设备').click());
    await act(async () => button(fixture.host, '使用此设备连接').click());
    expect(field(fixture.host, '访问令牌').value).toBe(deviceToken);
    await act(async () => {
      enter(field(fixture.host, '中转服务地址'), 'https://different.example.test/');
      enter(field(fixture.host, '同步口令'), 'vault-encryption-passphrase');
    });
    expect(field(fixture.host, '访问令牌').value).toBe('');
    expect(button(fixture.host, '连接并同步').disabled).toBe(true);
    expect(connectSyncRelay).not.toHaveBeenCalled();
  } finally { await fixture.unmount(); }
});

it('注册后可新建云端知识库、确认撤销设备、退出帐号且清除表单密码', async () => {
  hub.register.mockResolvedValue({ account: 'reader', session: accountSession });
  hub.listVaults.mockResolvedValue([]);
  hub.createVault.mockResolvedValue(remoteVault);
  hub.listDevices.mockResolvedValue([]);
  hub.createDevice.mockResolvedValue({ device: issuedDevice, token: deviceToken });
  hub.revokeDevice.mockResolvedValue(undefined);
  hub.logout.mockResolvedValue(undefined);
  const fixture = panel();
  try {
    await fixture.mount();
    await openAccount(fixture.host);
    await act(async () => button(fixture.host, '注册帐号').click());
    await act(async () => enter(field(fixture.host, '邀请码'), 'test-invite'));
    await act(async () => button(fixture.host, '使用邀请码注册').click());
    expect(hub.register).toHaveBeenCalledWith({ account: 'reader', password: accountPassword, invite: 'test-invite' });
    await act(async () => enter(field(fixture.host, '新知识库名称'), remoteVault.name));
    await act(async () => button(fixture.host, '创建知识库').click());
    expect(hub.createVault).toHaveBeenCalledWith(accountSession, { name: remoteVault.name });
    expect(hub.listDevices).toHaveBeenCalledWith(accountSession, remoteVault.id);
    await act(async () => enter(field(fixture.host, '设备名称'), issuedDevice.name));
    await act(async () => button(fixture.host, '授权同步设备').click());
    await act(async () => button(fixture.host, '撤销设备').click());
    expect(hub.revokeDevice).not.toHaveBeenCalled();
    await act(async () => button(fixture.host, '确认撤销').click());
    expect(hub.revokeDevice).toHaveBeenCalledWith(accountSession, remoteVault.id, issuedDevice.id);
    expect(fixture.host.textContent).not.toContain(issuedDevice.name);
    expect(fixture.host.textContent).not.toContain('使用此设备连接');
    await act(async () => button(fixture.host, '退出帐号').click());
    expect(hub.logout).toHaveBeenCalledWith(accountSession);
    expect(field(fixture.host, '帐号密码').value).toBe('');
    expect(saveSyncCredentials).not.toHaveBeenCalled();
  } finally { await fixture.unmount(); }
});

it('把凭据交给系统存储，重启后只用同一中继的已保存凭据续连', async () => {
  connectSyncRelay.mockResolvedValue({
    id: 'relay-manifest', endpoint: 'https://relay.example.test/team', encrypted: true,
    lock: vi.fn(), run: vi.fn(async () => report),
  });
  const first = panel();
  try {
    await first.mount();
    await act(async () => button(first.host, '网络同步').click());
    await act(async () => {
      enter(field(first.host, '中转服务地址'), 'https://relay.example.test/team/');
      enter(field(first.host, '访问令牌'), 'temporary-token');
      enter(field(first.host, '同步口令'), 'temporary-passphrase');
    });
    await act(async () => button(first.host, '连接并同步').click());
    expect(connectSyncRelay).toHaveBeenCalledWith(vault.id, 'https://relay.example.test/team/', 'temporary-token',
      'temporary-passphrase', undefined);
    expect(saveSyncCredentials).toHaveBeenCalledOnce();
    expect(saveSyncCredentials).toHaveBeenCalledWith({ folderId: vault.id, transport: 'relay', remoteId: 'relay-manifest',
      endpoint: 'https://relay.example.test/team', token: 'temporary-token', passphrase: 'temporary-passphrase' });
    expect(first.host.textContent).toContain('已发送 1 项');
    const stored = localStorage.getItem(settingsKey);
    expect(stored).toContain('https://relay.example.test/team');
    expect(stored).toContain('relay-manifest');
    expect(stored).not.toContain('temporary');
  } finally {
    await first.unmount();
  }

  currentSyncFolder.mockResolvedValue({ folder: { id: 'folder', name: '交换文件夹' } });
  inspectSyncFolder.mockResolvedValue({ id: 'old-folder', encryption: null });
  readSyncCredentials.mockResolvedValue({ credentials: { token: 'temporary-token', passphrase: 'temporary-passphrase' } });
  const second = panel();
  try {
    await second.mount();
    expect(readSyncCredentials).toHaveBeenCalledWith({ folderId: vault.id, transport: 'relay', remoteId: 'relay-manifest', endpoint: 'https://relay.example.test/team' });
    expect(connectSyncRelay).toHaveBeenLastCalledWith(vault.id, 'https://relay.example.test/team', 'temporary-token',
      'temporary-passphrase', { endpoint: 'https://relay.example.test/team', remoteId: 'relay-manifest' });
    expect(connectSyncRelay).toHaveBeenCalledTimes(2);
    expect(connectSyncFolder).not.toHaveBeenCalled();
    expect(second.host.querySelector('input[type="password"]')).toBeNull();
    await act(async () => button(second.host, '暂停同步').click());
  } finally {
    await second.unmount();
  }
  const third = panel();
  try {
    await third.mount();
    expect(connectSyncRelay).toHaveBeenCalledTimes(2);
    await act(async () => button(third.host, '忘记中转服务').click());
    expect(clearSyncCredentials).toHaveBeenCalledWith({ folderId: vault.id, transport: 'relay' });
    expect(JSON.parse(localStorage.getItem(settingsKey)!).relay).toBeUndefined();
  } finally { await third.unmount(); }
});

it('已有加密共享文件夹也可恢复连接，自动同步开关仍控制是否立即传输', async () => {
  const run = vi.fn(async () => report);
  currentSyncFolder.mockResolvedValue({ folder: { id: 'some-folder', name: '加密交换目录' } });
  inspectSyncFolder.mockResolvedValue({ id: 'old-folder', encryption: {} });
  readSyncCredentials.mockResolvedValue({ credentials: { passphrase: 'folder-passphrase' } });
  connectSyncFolder.mockResolvedValue({ id: 'old-folder', encrypted: true, lock: vi.fn(), run });
  localStorage.setItem(settingsKey, JSON.stringify({ active: 'folder', folder: { remoteId: 'old-folder', automatic: false, remembered: true } }));
  const fixture = panel();
  try {
    await fixture.mount();
    expect(readSyncCredentials).toHaveBeenCalledWith({ folderId: vault.id, transport: 'folder', remoteId: 'old-folder' });
    expect(connectSyncFolder).toHaveBeenCalledWith(vault.id, 'folder-passphrase', 'old-folder');
    expect(run).not.toHaveBeenCalled();
  } finally { await fixture.unmount(); }
});

it('选择只在当前会话使用时，续连入口不会读取从前保存的凭据', async () => {
  const stored = { endpoint: 'https://relay.example.test/team', remoteId: 'relay-manifest', automatic: false, remembered: false };
  localStorage.setItem(settingsKey, JSON.stringify({ active: 'relay', relay: stored }));
  readSyncCredentials.mockResolvedValue({ credentials: { token: 'old-token', passphrase: 'old-passphrase' } });
  const fixture = panel();
  try {
    await fixture.mount();
    expect(field(fixture.host, '在此设备保存同步凭据').checked).toBe(false);
    expect(readSyncCredentials).not.toHaveBeenCalled();
    expect(connectSyncRelay).not.toHaveBeenCalled();
  } finally { await fixture.unmount(); }
});

it('兼容原共享目录设置并在切换前释放其会话，保留目录身份和自动同步设置', async () => {
  const lock = vi.fn();
  currentSyncFolder.mockResolvedValue({ folder: { id: 'folder', name: '交换文件夹' } });
  inspectSyncFolder.mockResolvedValue({ id: 'old-folder', encryption: null });
  connectSyncFolder.mockResolvedValue({ id: 'old-folder', encrypted: false, lock, run: vi.fn(async () => report) });
  localStorage.setItem(settingsKey, JSON.stringify({ remoteId: 'old-folder', automatic: false }));

  const fixture = panel();
  try {
    await fixture.mount();
    expect(connectSyncFolder).toHaveBeenCalledWith(vault.id, '', 'old-folder');
    expect(field(fixture.host, '知识库在前台时自动同步').checked).toBe(false);
    expect(button(fixture.host, '网络同步').disabled).toBe(true);
    await act(async () => button(fixture.host, '暂停同步').click());
    expect(lock).toHaveBeenCalledOnce();
    await act(async () => button(fixture.host, '网络同步').click());
    const persisted = JSON.parse(localStorage.getItem(settingsKey)!);
    expect(persisted.folder).toEqual({ remoteId: 'old-folder', automatic: false });
    expect(persisted.active).toBeNull();
  } finally {
    await fixture.unmount();
  }
});
