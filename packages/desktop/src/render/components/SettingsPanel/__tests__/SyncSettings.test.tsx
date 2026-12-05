// ================================
// 同步设置测试：选择新文件夹并设置口令后连接、口令不一致报错；已连接时立即同步与上次结果说明
// ================================

import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SyncStatus } from '../../../types/electron';

const refreshAfterSync = vi.hoisted(() => vi.fn());
vi.mock('../../../lib/sync/refresh', () => ({ refreshAfterSync }));

import { describeLastSync, SyncSettings } from '../SyncSettings';

const disconnected: SyncStatus = {
  folder: null,
  folderId: null,
  enabled: false,
  intervalMinutes: 15,
  scope: { excludedFolders: [], excludedAttachments: [] },
  encrypted: false,
  lastSyncAt: null,
  lastResult: null,
  lastError: null,
  deviceId: 'me',
  deviceName: '我的电脑',
  running: false,
  needsPassphrase: false,
  devices: [],
};
const connected: SyncStatus = {
  ...disconnected,
  folder: '/Dropbox/kb',
  folderId: 'f',
  enabled: true,
  encrypted: true,
  lastSyncAt: '2026-10-17T01:00:00.000Z',
  lastResult: { exported: 2, applied: 3, conflicts: 1, deferred: 0 },
  devices: [
    { deviceId: 'me', name: '我的电脑', lastSeq: 4, updatedAt: '2026-10-17T01:00:00.000Z' },
    { deviceId: 'other', name: '笔记本', lastSeq: 7, updatedAt: '2026-10-17T00:00:00.000Z' },
  ],
};

const sync = {
  getStatus: vi.fn(),
  chooseFolder: vi.fn(),
  connect: vi.fn(),
  connectNetwork: vi.fn(),
  requestHub: vi.fn(),
  providePassphrase: vi.fn(),
  disconnect: vi.fn(),
  update: vi.fn(),
  runNow: vi.fn(),
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('electron', { sync });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('describeLastSync', () => {
  it('结果、冲突、推迟与错误', () => {
    expect(describeLastSync(connected)).toContain('发出 2 项修改，收到 3 项修改，1 处冲突');
    expect(describeLastSync({ ...connected, lastError: '需要输入同步口令' })).toContain('上次同步失败');
    expect(describeLastSync({ ...connected, lastResult: { exported: 0, applied: 0, conflicts: 0, deferred: 2 } })).toContain(
      '2 批修改等待附件同步完成'
    );
  });
});

describe('SyncSettings', () => {
  it('原目录使用共享文件夹同步时，仍可打开个人账号面板', async () => {
    sync.getStatus.mockResolvedValue({ ...connected, sourceFolder: '/notes', networkAvailable: true });
    await act(async () => { render(<SyncSettings />); });
    fireEvent.click(screen.getByRole('button', { name: '账号同步…' }));
    expect(screen.getByLabelText('同步账号服务地址')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '连接网络同步…' })).toBeNull();
  });

  it('原目录从账号选远程知识库并使用设备令牌，解密口令只交给已有同步连接', async () => {
    const base = 'https://sync.example.test/relay';
    const vaultId = '016b7835-ca27-4765-8a93-4d8329d9d06c';
    const endpoint = `${base}/vaults/${vaultId}`;
    const session = 's'.repeat(43);
    const token = 't'.repeat(43);
    const grant = { device: { id: 'ea39fb89-93d5-4bfa-84f4-475db281777b', name: '我的电脑', createdAt: 1 }, token };
    const fileWorkspace = { ...disconnected, sourceFolder: '/notes', networkAvailable: true };
    sync.getStatus.mockResolvedValue(fileWorkspace);
    sync.requestHub.mockImplementation(async (_endpoint: string, command: { action: string }) => {
      if (command.action === 'login') return { account: 'researcher', session };
      if (command.action === 'listVaults') return [{ id: vaultId, name: '研究资料' }];
      if (command.action === 'listDevices') return [];
      if (command.action === 'createDevice') return grant;
      throw new Error('unexpected command');
    });
    sync.connectNetwork.mockImplementation(async () => {
      sync.getStatus.mockResolvedValue({ ...fileWorkspace, networkEndpoint: endpoint, encrypted: true });
      return { exported: 1, applied: 0, conflicts: 0, deferred: 0, changedItemIds: [], devices: [] };
    });
    await act(async () => { render(<SyncSettings />); });
    fireEvent.click(screen.getByRole('button', { name: '账号同步…' }));
    fireEvent.change(screen.getByLabelText('同步账号服务地址'), { target: { value: base } });
    fireEvent.change(screen.getByLabelText('同步账号'), { target: { value: 'researcher' } });
    fireEvent.change(screen.getByLabelText('账号密码'), { target: { value: 'an account password' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '登录' })); });
    expect(screen.getByRole('option', { name: '研究资料' })).toBeTruthy();
    expect(screen.queryByLabelText('账号密码')).toBeNull();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '使用此知识库同步' })); });
    expect(sync.requestHub).toHaveBeenCalledWith(base, { action: 'createDevice', session, vaultId, name: '我的电脑' });
    expect(screen.getByLabelText('中继地址')).toHaveProperty('value', endpoint);
    expect(screen.getByLabelText('连接令牌')).toHaveProperty('value', token);
    fireEvent.change(screen.getByLabelText('网络同步口令'), { target: { value: '未上传的本地口令' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '连接并同步' })); });
    expect(sync.connectNetwork).toHaveBeenCalledWith({ endpoint, token, passphrase: '未上传的本地口令' });
    expect(JSON.stringify(sync.requestHub.mock.calls)).not.toContain('未上传的本地口令');
    expect(screen.getByText(endpoint)).toBeTruthy();
  });

  it('独立账号接受共享邀请后可以选择远程库，也可以退出共享', async () => {
    const base = 'https://sync.example.test';
    const session = 's'.repeat(43);
    const shared = { id: '016b7835-ca27-4765-8a93-4d8329d9d06c', name: '协作资料', owner: 'researcher' };
    sync.getStatus.mockResolvedValue({ ...disconnected, sourceFolder: '/notes', networkAvailable: true });
    sync.requestHub.mockImplementation(async (_endpoint: string, command: { action: string }) => {
      if (command.action === 'login') return { account: 'partner', session };
      if (command.action === 'listVaults' || command.action === 'listDevices') return [];
      if (command.action === 'listInvitations') return [shared];
      if (command.action === 'acceptInvitation' || command.action === 'removeMember') return undefined;
      throw new Error('unexpected command');
    });
    await act(async () => { render(<SyncSettings />); });
    fireEvent.click(screen.getByRole('button', { name: '账号同步…' }));
    fireEvent.change(screen.getByLabelText('同步账号服务地址'), { target: { value: base } });
    fireEvent.change(screen.getByLabelText('同步账号'), { target: { value: 'partner' } });
    fireEvent.change(screen.getByLabelText('账号密码'), { target: { value: 'an account password' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '登录' })); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '共享邀请' })); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '接受邀请 协作资料' })); });
    expect(sync.requestHub).toHaveBeenCalledWith(base, { action: 'acceptInvitation', session, vaultId: shared.id });
    expect(screen.getByRole('option', { name: '协作资料 · researcher 共享' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '退出共享' }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '确认退出共享' })); });
    expect(sync.requestHub).toHaveBeenCalledWith(base, { action: 'removeMember', session, vaultId: shared.id, account: 'partner' });
    expect(screen.queryByRole('option', { name: '协作资料 · researcher 共享' })).toBeNull();
  });

  it('原目录知识库提供网络同步入口，令牌和口令只通过密码输入框提交', async () => {
    const endpoint = 'https://relay.example.test/vault';
    const fileWorkspace = { ...disconnected, sourceFolder: '/notes', networkAvailable: true };
    sync.getStatus.mockResolvedValueOnce(fileWorkspace).mockResolvedValue({
      ...fileWorkspace, networkEndpoint: endpoint, enabled: true, encrypted: true,
    });
    sync.connectNetwork.mockResolvedValue({ exported: 1, applied: 0, conflicts: 0, deferred: 0, changedItemIds: [], devices: [] });
    await act(async () => { render(<SyncSettings />); });
    expect(screen.getByRole('button', { name: '选择同步文件夹…' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '连接网络同步…' }));
    const token = screen.getByLabelText('连接令牌') as HTMLInputElement;
    const passphrase = screen.getByLabelText('网络同步口令') as HTMLInputElement;
    expect(token.type).toBe('password');
    expect(passphrase.type).toBe('password');
    fireEvent.change(screen.getByLabelText('中继地址'), { target: { value: endpoint } });
    fireEvent.change(token, { target: { value: 'network-token-value' } });
    fireEvent.change(passphrase, { target: { value: 'local-passphrase-value' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '连接并同步' })); });
    expect(sync.connectNetwork).toHaveBeenCalledWith({ endpoint, token: 'network-token-value', passphrase: 'local-passphrase-value' });
    expect(screen.getByText(endpoint)).toBeTruthy();
    expect(screen.queryByLabelText('连接令牌')).toBeNull();
    expect(screen.queryByText('network-token-value')).toBeNull();
  });

  it('新文件夹：口令需要确认，连接后刷新被修改的条目', async () => {
    sync.getStatus.mockResolvedValue(disconnected);
    sync.chooseFolder.mockResolvedValue({ folder: '/iCloud/kb', exists: false, encrypted: false, devices: 0 });
    sync.connect.mockResolvedValue({ exported: 5, applied: 1, conflicts: 0, deferred: 0, changedItemIds: ['n1'], devices: [] });
    await act(async () => {
      render(<SyncSettings />);
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '选择同步文件夹…' }));
    });
    expect(screen.getByText('新的同步文件夹，连接后上传本机的全部内容')).toBeTruthy();

    fireEvent.change(screen.getByLabelText('同步口令'), { target: { value: 'secret' } });
    fireEvent.change(screen.getByLabelText('确认同步口令'), { target: { value: 'other' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '创建并同步' }));
    });
    expect(screen.getByRole('alert').textContent).toContain('两次输入的口令不一致');
    expect(sync.connect).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText('确认同步口令'), { target: { value: 'secret' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '创建并同步' }));
    });
    expect(sync.connect).toHaveBeenCalledWith({ folder: '/iCloud/kb', passphrase: 'secret' });
    expect(refreshAfterSync).toHaveBeenCalledWith(['n1']);
    expect(screen.queryByRole('button', { name: '连接网络同步…' })).toBeNull();
  });

  it('已连接：显示设备与上次结果，可立即同步', async () => {
    sync.getStatus.mockResolvedValue(connected);
    sync.runNow.mockResolvedValue({ exported: 0, applied: 0, conflicts: 0, deferred: 0, changedItemIds: [], devices: [] });
    await act(async () => {
      render(<SyncSettings />);
    });
    expect(screen.getByText('/Dropbox/kb')).toBeTruthy();
    expect(screen.getByText('我的电脑（本机）')).toBeTruthy();
    expect(screen.getByText('笔记本')).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '立即同步' }));
    });
    expect(sync.runNow).toHaveBeenCalled();
    expect(refreshAfterSync).not.toHaveBeenCalled();
  });

  it('网络凭据未保存时直接提供重输入口，仍可断开连接', async () => {
    const endpoint = 'https://relay.example.test';
    sync.getStatus.mockResolvedValue({ ...connected, sourceFolder: '/notes', folder: null, networkAvailable: true,
      networkEndpoint: endpoint, needsNetworkCredentials: true });
    await act(async () => { render(<SyncSettings />); });
    expect(screen.getByLabelText('连接令牌')).toBeTruthy();
    expect(screen.queryByLabelText('中继地址')).toBeNull();
    expect((screen.getByRole('button', { name: '立即同步' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: '断开' }) as HTMLButtonElement).disabled).toBe(false);
  });
});
