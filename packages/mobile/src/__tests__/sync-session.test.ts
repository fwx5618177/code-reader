import { afterEach, expect, it, vi } from 'vitest';
import { createVaultEncryption } from '@code-reader/vault-sync/crypto';
import { encryptionIdentity, VAULT_SYNC_FORMAT, type SyncFolderInfo } from '@code-reader/vault-sync/protocol';
import { connectSyncRelay } from '../sync/mobile-session';

const { open } = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock('../sync/mobile-state', () => ({ MobileVaultState: { open } }));

const base = 'https://relay.example.test/team';
const token = 'synthetic-token-00000000000000000000';
const firstID = '00000000-0000-4000-8000-000000000001';
const secondID = '00000000-0000-4000-8000-000000000002';
const plain: SyncFolderInfo = { id: firstID, format: VAULT_SYNC_FORMAT, kind: 'vault', createdAt: '2026-01-01', encryption: null };

afterEach(() => {
  vi.unstubAllGlobals();
  open.mockReset();
});

function relay(current: () => SyncFolderInfo) {
  const fetch = vi.fn(async (url: URL, options: RequestInit) => {
    expect(url.origin + url.pathname.split('/v1/')[0]).toBe(base);
    expect(url.searchParams.get('path')).toBe('sync.json');
    expect(url.href).not.toContain(token);
    expect(new Headers(options.headers).get('authorization')).toBe('Bearer ' + token);
    expect(options.method).toBe('GET');
    expect(options.redirect).toBe('error');
    expect(options.credentials).toBe('omit');
    const data = new TextEncoder().encode(JSON.stringify(current()));
    if (url.pathname.endsWith('/stat')) {
      return Response.json({ entry: { name: 'sync.json', kind: 'file', stamp: 'fixture', size: data.length } });
    }
    const offset = Number(url.searchParams.get('offset'));
    const length = Number(url.searchParams.get('length'));
    expect(url.pathname.endsWith('/read')).toBe(true);
    return new Response(data.slice(offset, offset + length));
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

it('网络端拒绝 HTTP 非回环地址和未加密仓库，原文件状态尚未打开', async () => {
  const fetch = relay(() => plain);
  await expect(connectSyncRelay('vault', 'http://relay.example.test/team', token, 'synthetic-passphrase')).rejects.toThrow('HTTPS');
  expect(fetch).not.toHaveBeenCalled();
  await expect(connectSyncRelay('vault', base, token, 'synthetic-passphrase')).rejects.toThrow('端到端加密');
  expect(fetch).toHaveBeenCalled();
  expect(open).not.toHaveBeenCalled();
});

it('第一次连接验证口令，续连固定规范地址的原身份，每次运行检查目标加密身份', async () => {
  const passphrase = 'synthetic-passphrase';
  const { info: encryption, key } = await createVaultEncryption(passphrase);
  key.fill(0);
  let manifest = { ...plain, encryption };
  const fetch = relay(() => manifest);
  await expect(connectSyncRelay('vault', base, token, 'wrong-passphrase')).rejects.toThrow();
  expect(open).not.toHaveBeenCalled();
  await expect(connectSyncRelay('vault', base + '/', token, passphrase, { endpoint: base, remoteId: secondID })).rejects.toThrow('身份');
  expect(open).not.toHaveBeenCalled();

  open.mockResolvedValue({ deviceId: 'fixture-device' });
  const session = await connectSyncRelay('vault', base + '/', token, passphrase);
  expect(session.endpoint).toBe(base);
  expect(open).toHaveBeenCalledWith('vault', firstID, encryptionIdentity(encryption));
  manifest = { ...manifest, encryption: { ...encryption, check: 'changed' } };
  await expect(session.run()).rejects.toThrow('身份');
  const requests = fetch.mock.calls.length;
  session.lock();
  await expect(session.run()).rejects.toThrow('暂停');
  expect(fetch).toHaveBeenCalledTimes(requests);
});
