import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { BrowserClip, BrowserClipReceipt, BrowserClipperStatus } from '../../shared/browser-clipper';
import { ClipAi, type ClipAiBackend } from './clip-ai';
import { ClipRequestError, handleClipRequest } from './http';
import { ClipStorage, clipReceipt, errorCode, type ClipperSettings } from './storage';

export interface BrowserClipperOptions {
  dataPath: string;
  onChange?: () => void;
  ai?: ClipAiBackend;
}

interface Listener {
  server: Server;
  port: number;
  token: string;
  receiving: number;
  submissions: number[];
  lifetime: AbortController;
  settingsCheck?: ReturnType<typeof setTimeout>;
}

const settingsCheckInterval = 500;

function token(): string { return randomBytes(32).toString('base64url'); }

function listen(server: Server, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ port, host: '127.0.0.1', exclusive: true }, () => {
      server.off('error', reject);
      resolve();
    });
  });
}

function close(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

class BrowserClipper {
  private readonly storage: ClipStorage;
  private readonly ai: ClipAi;
  private settings: ClipperSettings = { version: 1, enabled: false, port: null, token: token() };
  private listener: Listener | null = null;
  private error: string | null = null;
  private loaded = false;
  private operations: Promise<void> = Promise.resolve();

  constructor(private readonly options: BrowserClipperOptions) {
    this.storage = new ClipStorage(options.dataPath);
    this.ai = new ClipAi(options.ai);
  }

  initialize(): Promise<BrowserClipperStatus> {
    return this.enqueue(async () => {
      const before = this.status();
      await this.load();
      if (this.settings.enabled && !this.listener && !this.error) await this.start();
      return this.publishStatus(before);
    });
  }

  status(): BrowserClipperStatus {
    const active = this.listener?.server.listening ? this.listener : null;
    return {
      enabled: this.settings.enabled,
      listening: active !== null,
      pairingCode: active ? `codereader-clip-v1:${active.port}:${active.token}` : null,
      error: this.error,
    };
  }

  setEnabled(enabled: boolean): Promise<BrowserClipperStatus> {
    return this.enqueue(async () => {
      await this.load();
      if (enabled && this.listener) return this.status();
      const next = { ...this.settings, enabled, token: enabled ? this.settings.token : token() };
      return this.apply(next);
    });
  }

  resetPairing(): Promise<BrowserClipperStatus> {
    return this.enqueue(async () => {
      await this.load();
      return this.apply({ ...this.settings, token: token(), port: null });
    });
  }

  list() { return this.storage.list(); }

  async read(id: string): Promise<BrowserClipReceipt | null> {
    const clip = await this.storage.read(id);
    return clip ? { ...clip, receipt: clipReceipt(clip) } : null;
  }

  remove(id: string, receipt: string): Promise<void> {
    return this.enqueue(async () => {
      if (await this.storage.remove(id, receipt)) this.changed();
    });
  }

  shutdown(): Promise<void> {
    return this.enqueue(async () => {
      const before = this.status();
      await this.stop();
      this.publishStatus(before);
    });
  }

  private async load(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const stored = await this.storage.loadSettings();
      if (stored) this.settings = stored;
    } catch {
      this.error = '无法读取浏览器剪藏配对设置，请重置配对。';
    }
  }

  private async apply(next: ClipperSettings): Promise<BrowserClipperStatus> {
    const before = this.status();
    await this.stop();
    this.settings = next;
    this.error = null;
    // 先持久化撤销或新的令牌，再允许该配对码接收内容。
    if (await this.persist() && next.enabled) await this.start();
    return this.publishStatus(before);
  }

  private async persist(): Promise<boolean> {
    try {
      await this.storage.saveSettings(this.settings);
      return true;
    } catch {
      this.error = '无法保存浏览器剪藏设置，接收已停止。';
      return false;
    }
  }

  private async start(): Promise<void> {
    const dispatch = (request: IncomingMessage, response: ServerResponse) => {
      void handleClipRequest(request, response, {
        port: session.port,
        token: session.token,
        acquire: () => this.acquire(session),
        capture: (clip) => this.receive(session, clip),
        ai: (payload, signal) => this.requestAi(session, payload, signal),
      });
    };
    const server = createServer({ headersTimeout: 5_000, requestTimeout: 6_000, connectionsCheckingInterval: 500,
      keepAliveTimeout: 500, maxHeaderSize: 16 * 1024 }, dispatch);
    server.on('checkContinue', dispatch);
    server.maxConnections = 24;
    server.maxHeadersCount = 32;
    const session: Listener = { server, port: this.settings.port ?? 0, token: this.settings.token, receiving: 0, submissions: [],
      lifetime: new AbortController() };
    try {
      await listen(server, session.port);
    } catch (error) {
      this.error = errorCode(error, 'EADDRINUSE') ? '浏览器剪藏端口已被占用，请重置配对。' : '无法启动浏览器剪藏接收服务。';
      return;
    }
    server.on('error', () => {
      void this.enqueue(async () => {
        if (this.listener !== session) return;
        const before = this.status();
        this.error = '浏览器剪藏接收服务已停止。';
        await this.stop();
        this.publishStatus(before);
      });
    });
    const address = server.address();
    if (!address || typeof address === 'string') {
      this.error = '无法确定浏览器剪藏接收端口。';
      await close(server);
      return;
    }
    session.port = address.port;
    if (this.settings.port !== session.port) {
      this.settings = { ...this.settings, port: session.port };
      if (!(await this.persist())) {
        await close(server);
        return;
      }
    }
    this.listener = session;
    if (await this.checkPairing(session)) this.scheduleSettingsCheck(session);
  }

  private scheduleSettingsCheck(session: Listener): void {
    // 配对文件以原子替换写入。监听期间周期性核对实际设置，确保漏掉系统通知也能撤销配对。
    session.settingsCheck = setTimeout(() => {
      void this.enqueue(async () => {
        if (await this.checkPairing(session)) this.scheduleSettingsCheck(session);
      });
    }, settingsCheckInterval);
    session.settingsCheck.unref();
  }

  private async stop(): Promise<void> {
    const active = this.listener;
    this.listener = null;
    if (active) {
      clearTimeout(active.settingsCheck);
      active.lifetime.abort();
      await close(active.server);
    }
  }

  private async checkPairing(session: Listener): Promise<boolean> {
    if (this.listener !== session) return false;
    const before = this.status();
    try {
      const persisted = await this.storage.loadSettings();
      if (persisted?.enabled && persisted.port === session.port && persisted.token === session.token) return true;
      this.settings = persisted ?? { ...this.settings, enabled: false, token: token() };
      this.error = this.settings.enabled ? '浏览器剪藏配对已在另一实例中变更。' : null;
    } catch {
      this.error = '无法确认浏览器剪藏配对，接收已停止。';
    }
    await this.stop();
    this.publishStatus(before);
    return false;
  }

  private acquire(session: Listener): () => void {
    if (this.listener !== session) throw new ClipRequestError(503, '浏览器剪藏接收服务已停止。');
    const now = performance.now();
    session.submissions = session.submissions.filter((submitted) => now - submitted < 60_000);
    if (session.receiving >= 4 || session.submissions.length >= 60) {
      throw new ClipRequestError(429, '剪藏请求过多，请稍后再试。');
    }
    session.submissions.push(now);
    session.receiving += 1;
    return () => { session.receiving -= 1; };
  }

  private receive(session: Listener, clip: BrowserClip) {
    return this.enqueue(async () => {
      if (!(await this.checkPairing(session))) throw new ClipRequestError(503, '浏览器剪藏接收服务已停止。');
      const result = await this.storage.receive(clip);
      if (result === 'conflict') throw new ClipRequestError(409, '该剪藏标识已有不同的内容。');
      if (result === 'full') throw new ClipRequestError(507, '浏览器剪藏收件箱已满。');
      if (result === 'new') this.changed();
      return { status: result === 'new' ? 201 : 200, body: { id: clip.id } };
    });
  }

  private async requestAi(session: Listener, payload: unknown, client: AbortSignal) {
    const signal = AbortSignal.any([session.lifetime.signal, client]);
    if (signal.aborted || !(await this.enqueue(() => this.checkPairing(session)))) {
      throw new ClipRequestError(503, '浏览器剪藏接收服务已停止。');
    }
    return this.ai.request(payload, signal);
  }

  private changed(): void {
    // 收件箱已提交后，界面通知失败不改变写入结果。
    try { this.options.onChange?.(); } catch { /* 界面窗口可能已经关闭。 */ }
  }

  private publishStatus(before: BrowserClipperStatus): BrowserClipperStatus {
    const after = this.status();
    if (after.enabled !== before.enabled || after.listening !== before.listening ||
        after.pairingCode !== before.pairingCode || after.error !== before.error) this.changed();
    return after;
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const running = this.operations.then(operation);
    this.operations = running.then(() => {}, () => {});
    return running;
  }
}

export function createBrowserClipper(options: BrowserClipperOptions) { return new BrowserClipper(options); }
