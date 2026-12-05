import { app } from 'electron';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { normalizeRelayEndpoint } from '@code-reader/vault-sync/http';
import { readNetworkCredentials, saveNetworkCredentials } from './network-credentials';

interface Binding { endpoint: string; account: string; deviceId: string }

function bindingOf(input: unknown): Binding {
  if (!input || typeof input !== 'object') throw new Error('偏好同步设备信息无效');
  const { endpoint, account, deviceId } = input as Partial<Binding>;
  if (typeof endpoint !== 'string' || endpoint.length > 4096 || typeof account !== 'string' ||
      !/^[a-z0-9][a-z0-9._@+-]{2,63}$/u.test(account) || typeof deviceId !== 'string' || deviceId.length !== 36 ||
      !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(deviceId)) throw new Error('偏好同步设备信息无效');
  return { endpoint: normalizeRelayEndpoint(endpoint), account, deviceId };
}

export function preferenceCredentials(action: unknown, rawBinding?: unknown, secret?: unknown): ReturnType<typeof readNetworkCredentials> | void {
  const directory = join(app.getPath('userData'), 'config');
  const file = join(directory, 'automatic-preference-credentials.json');
  if (action === 'clear') { rmSync(file, { force: true }); return; }
  const binding = bindingOf(rawBinding);
  if (action === 'load') {
    const info = statSync(file, { throwIfNoEntry: false });
    if (!info?.isFile() || info.size > 16_384) return null;
    const record = JSON.parse(readFileSync(file, 'utf8')) as Binding & { protected?: string };
    if (record.endpoint !== binding.endpoint || record.account !== binding.account || record.deviceId !== binding.deviceId) return null;
    return readNetworkCredentials(typeof record.protected === 'string' ? record.protected : null);
  }
  if (action !== 'save' || !secret || typeof secret !== 'object') throw new Error('偏好同步凭据参数无效');
  const { token, passphrase } = secret as Record<string, unknown>;
  if (typeof token !== 'string' || token.length !== 43 || !/^[A-Za-z0-9_-]{43}$/u.test(token) ||
      typeof passphrase !== 'string' || passphrase.trim().length < 12 || passphrase.length > 256) throw new Error('偏好同步凭据无效');
  const encrypted = saveNetworkCredentials({ token, passphrase });
  if (!encrypted) throw new Error('当前系统未提供可用的安全凭据存储');
  mkdirSync(directory, { recursive: true });
  const stage = join(directory, `.automatic-preference-${randomUUID()}.tmp`);
  try {
    writeFileSync(stage, JSON.stringify({ ...binding, protected: encrypted }), { flag: 'wx', mode: 0o600 });
    renameSync(stage, file);
  } finally { rmSync(stage, { force: true }); }
}
