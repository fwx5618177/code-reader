// @vitest-environment node
import { EventEmitter, once } from 'node:events';
import { mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it, vi } from 'vitest';
import { WEBSITE_NOTE_SOURCE_CHANGED } from '../../../shared/site-host-target';

type IpcHandler = (...args: unknown[]) => unknown;

const mocked = vi.hoisted(() => ({
  handlers: new Map<string, IpcHandler>(),
  appPath: '',
  getCurrent: vi.fn(),
  getActiveVault: vi.fn(),
  getDatabase: vi.fn(),
  get: vi.fn(),
}));
vi.mock('electron', () => ({
  app: { getAppPath: () => mocked.appPath, getPath: () => join(mocked.appPath, 'app-data') },
  BrowserWindow: { fromWebContents: () => ({}) },
  dialog: {},
  ipcMain: { handle: (channel: string, handler: IpcHandler) => mocked.handlers.set(channel, handler),
    removeHandler: (channel: string) => mocked.handlers.delete(channel) },
}));
vi.mock('../../database/sqlite', () => ({ getSQLiteService: () => ({ getDatabase: mocked.getDatabase, get: mocked.get }) }));
vi.mock('../../workspace/workspace-manager', () => ({ getWorkspaceManager: () => ({
  getCurrent: mocked.getCurrent, getActiveVault: mocked.getActiveVault,
}) }));

import { cleanupTransferHandlers, registerTransferHandlers } from '../files';
import { VaultFiles } from '../../workspace/vault-files';

it.each(['开始上传前', '上传中'] as const)('在%s改为不发布时，以真实原笔记版本阻止提交', async (timing) => {
  const root = await mkdtemp(join(tmpdir(), 'code-reader-hosted-ipc-test-'));
  const vault = join(root, 'vault');
  const appData = join(root, 'app-data');
  const path = '公开.md';
  const requests: string[] = [];
  let declared: unknown;
  const releaseId = '606c62a2-30b8-4b55-8e42-451003965b19';
  const releasePath = '/api/v1/sites/notes/releases';
  const optOut = () => writeFile(join(vault, path), '---\npublish: false\n---\n# 原件撤回');
  const server = createServer((request, response) => {
    requests.push(`${request.method} ${request.url}`);
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => { if (request.url === releasePath) chunks.push(chunk); });
    request.once('end', () => void (async () => {
      if (request.url === releasePath) {
        declared = JSON.parse(Buffer.concat(chunks).toString());
        response.writeHead(201).end(JSON.stringify({ releaseId }));
      }
      else {
        if (request.method === 'PUT' && request.url?.endsWith('index.html') && timing === '上传中') await optOut();
        response.writeHead(204).end();
      }
    })().catch(() => response.destroy()));
  });
  try {
    await mkdir(vault);
    await mkdir(appData);
    await writeFile(join(vault, path), '# 原件许可');
    const files = new VaultFiles(vault);
    const revision = files.read(path)!.revision;
    mocked.appPath = root;
    mocked.getCurrent.mockReturnValue({ id: 'vault', attachmentsPath: vault });
    mocked.getActiveVault.mockReturnValue({ files });
    mocked.getDatabase.mockReturnValue({});
    // 保持模拟的索引未刷新，只有磁盘原件发生变更。
    mocked.get.mockReturnValue({ relative_path: path, revision });
    const mainFrame = { url: pathToFileURL(join(root, 'dist', 'index.html')).href };
    const sender = Object.assign(new EventEmitter(), { mainFrame, isDestroyed: () => false });
    const event = { sender, senderFrame: mainFrame };
    const invoke = (channel: string, ...args: unknown[]) => mocked.handlers.get(`transfer:${channel}`)!(event, ...args);
    registerTransferHandlers();
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('无法启动测试服务器');
    const target = { origin: `http://127.0.0.1:${address.port}`, site: 'notes', token: 'X'.repeat(32) };
    const sources = [{ itemId: 'note', path, revision }];
    expect(() => invoke('beginHostedWebsite', 'vault', target, sources, undefined, releaseId, 'invalid')).toThrow(/路由模式无效/);
    const { id } = await invoke('beginHostedWebsite', 'vault', target, sources, undefined, releaseId, 'portable') as { id: string };
    await invoke('writeWebsiteFile', id, 'index.html', '<h1>仍绑定旧原件</h1>');
    await invoke('writeWebsiteFile', id, 'styles.css', 'body{}');
    if (timing === '开始上传前') await optOut();
    await expect(invoke('finishHostedWebsite', id, true)).rejects.toThrow(WEBSITE_NOTE_SOURCE_CHANGED);
    expect(requests).toEqual(timing === '开始上传前' ? [] : [
      `POST ${releasePath}`, `PUT ${releasePath}/${releaseId}/files/index.html`,
      `PUT ${releasePath}/${releaseId}/files/styles.css`, `DELETE ${releasePath}/${releaseId}`,
    ]);
    if (timing === '开始上传前') expect(declared).toBeUndefined();
    else expect(declared).toMatchObject({ expectedRevisionId: releaseId, routeMode: 'portable' });
    expect(await readdir(appData)).toEqual([]);
  } finally {
    await cleanupTransferHandlers();
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

it('访问和协作者设置仅允许可信主框架调用，窗口销毁时取消版本读取', async () => {
  const root = await mkdtemp(join(tmpdir(), 'code-reader-site-access-ipc-'));
  let calls = 0;
  const server = createServer((request) => {
    calls++;
    request.resume();
  });
  try {
    mocked.appPath = root;
    const mainFrame = { url: pathToFileURL(join(root, 'dist', 'index.html')).href };
    const sender = Object.assign(new EventEmitter(), { mainFrame, isDestroyed: () => false });
    registerTransferHandlers();
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('无法启动测试服务器');
    const target = { origin: `http://127.0.0.1:${address.port}`, site: 'notes', token: 'X'.repeat(32) };
    const untrustedEvent = { sender, senderFrame: { url: mainFrame.url } };
    const trustedEvent = { sender, senderFrame: mainFrame };
    for (const channel of ['getHostedWebsiteAccess', 'addHostedWebsitePassword', 'removeHostedWebsitePassword', 'makeHostedWebsitePublic',
      'getHostedWebsitePublishers', 'addHostedWebsitePublisher', 'removeHostedWebsitePublisher', 'getHostedWebsiteRevision']) {
      await expect(mocked.handlers.get(`transfer:${channel}`)!(untrustedEvent, target)).rejects.toThrow(/仅可从 Code Reader 界面/);
    }
    expect(calls).toBe(0);

    const received = once(server, 'request');
    const result = mocked.handlers.get('transfer:getHostedWebsiteRevision')!(trustedEvent, target);
    const cancelled = expect(result).rejects.toThrow(/中止/);
    await received;
    sender.emit('destroyed');
    await cancelled;
    expect(calls).toBe(1);
  } finally {
    await cleanupTransferHandlers();
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});
