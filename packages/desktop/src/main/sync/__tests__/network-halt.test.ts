// @vitest-environment node
import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { VaultExchange } from '@code-reader/vault-sync/engine';
import { VAULT_SYNC_FORMAT } from '@code-reader/vault-sync/protocol';

const state = vi.hoisted(() => ({ config: '', userData: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.userData }, safeStorage: { isEncryptionAvailable: () => false } }));
vi.mock('../../database/sqlite', () => ({ getSQLiteService: () => ({
  get: () => state.config ? { value: state.config } : undefined,
  run: (sql: string, values: string[] = []) => { if (sql.includes('app_settings')) state.config = values[1]!; },
  transaction: (action: () => void) => action(),
}) }));
vi.mock('../../workspace/workspace-manager', () => ({ getWorkspaceManager: () => ({
  getActiveVault: () => ({ files: {}, reconcile: () => [] }), getCurrent: () => ({ id: 'vault', folderPath: state.userData }),
}) }));
vi.mock('../../flush/window-flush', () => ({ flushWindows: async () => {} }));
vi.mock('@code-reader/vault-sync/engine', () => ({ runVaultSync: async ({ folder }: { folder: VaultExchange }) => ({
  exported: 0, applied: 0, conflicts: 0, deferred: 0, blockedPaths: [], devices: await folder.listDevices(),
}) }));

import { getSyncService } from '../sync-service';
import { createEncryptionInfo } from '../crypto';

it('切库时关闭尚未返回的真实中继请求，等待连接操作退出', async () => {
  const server = createServer();
  const received = once(server, 'request');
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as { port: number };
  const sync = getSyncService();
  const connection = sync.connectNetwork({ endpoint: `http://127.0.0.1:${port}`, token: '1'.repeat(32), passphrase: '测试口令' })
    .then(() => undefined, (error: unknown) => error);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const [, response] = await received;
    const disconnected = once(response, 'close');
    const stopped = Promise.all([sync.halt(), disconnected]).then(() => true);
    const deadline = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), 1200); });
    expect(await Promise.race([stopped, deadline])).toBe(true);
    expect(await connection).toMatchObject({ message: '网络同步已取消' });
  } finally {
    clearTimeout(timer);
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await connection;
    sync.start();
  }
});

it('切库时中断已连接中继的慢响应体，保留最近一次成功的同步状态', async () => {
  state.userData = mkdtempSync(join(tmpdir(), 'code-reader-sync-halt-'));
  const passphrase = '测试口令';
  const encryption = createEncryptionInfo(passphrase);
  const manifest = Buffer.from(JSON.stringify({ id: randomUUID(), format: VAULT_SYNC_FORMAT, kind: 'vault',
    createdAt: new Date().toISOString(), encryption: encryption.info }));
  encryption.key.fill(0);
  let slow = false;
  let announce!: (response: ServerResponse) => void;
  const reading = new Promise<ServerResponse>((resolve) => { announce = resolve; });
  const server = createServer((request, response) => {
    const { pathname } = new URL(request.url!, 'http://127.0.0.1');
    if (pathname === '/v1/read') { response.end(manifest); return; }
    response.setHeader('Content-Type', 'application/json');
    if (pathname === '/v1/stat') {
      response.end(JSON.stringify({ entry: { kind: 'file', name: 'sync.json', stamp: 'manifest', size: manifest.length } }));
    } else if (slow) {
      response.write('{"entries":');
      announce(response);
    } else response.end('{"entries":[]}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as { port: number };
  const sync = getSyncService();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await sync.connectNetwork({ endpoint: `http://127.0.0.1:${port}`, token: '2'.repeat(32), passphrase });
    const before = state.config;
    slow = true;
    const running = sync.runNow().then(() => undefined, (error: unknown) => error);
    const response = await reading;
    const disconnected = once(response, 'close');
    const stopped = Promise.all([sync.halt(), disconnected]).then(() => true);
    const deadline = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), 1200); });
    expect(await Promise.race([stopped, deadline])).toBe(true);
    expect(await running).toMatchObject({ message: '网络同步已取消' });
    expect(state.config).toBe(before);
  } finally {
    clearTimeout(timer);
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    state.config = '';
    sync.stop();
    rmSync(state.userData, { recursive: true, force: true });
  }
});
