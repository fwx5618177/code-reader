// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer, request, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from 'electron';
import type { BrowserClip } from '../../../shared/browser-clipper';
import { AIService, type ChatCompletionRequest, type ChatCompletionResponse } from '../../ai/ai-service';
import type { AIConfigSnapshot } from '../../ai/provider-config';
import { createBrowserClipper } from '..';

vi.mock('electron', () => ({ app: { getPath: vi.fn() } }));

vi.mock('node:fs', async (readModule) => ({
  ...await readModule<typeof import('node:fs')>(),
  watch() { throw new Error('目录变更通知不可用'); },
}));

const origin = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
const firefoxOrigin = 'moz-extension://b3c7afe1-c027-478f-875d-e1d1ea83650c';
const fixture = (): BrowserClip => ({
  version: 1, id: randomUUID(), title: '  一个   标题  ', url: 'https://EXAMPLE.test/skim?q=1#original',
  mode: 'article', markdown: '# 原文\r\n\r\n保留行结束符与语法 `<tag>`。', capturedAt: 1_764_000_000_000,
});

function aiSnapshot(): AIConfigSnapshot {
  return { defaultProviderId: 'approved', providers: [{ id: 'approved', type: 'openai', name: '已配置服务',
    hasApiKey: true, requiresApiKey: true, isEnabled: true, defaultModel: 'approved-model',
    baseUrl: 'https://inference.example.test/v1?private=endpoint-secret' }] };
}

function aiRequest(at: ReturnType<typeof endpoint>, body: unknown, overrides: Parameters<typeof post>[2] = {}) {
  return post(at, undefined, { path: '/v1/clip-ai', body: JSON.stringify(body), ...overrides });
}

function startAiRequest(at: ReturnType<typeof endpoint>, body: unknown) {
  const req = request({ hostname: '127.0.0.1', port: at.port, path: '/v1/clip-ai', method: 'POST', agent: false,
    headers: { Origin: origin, Authorization: `Bearer ${at.token}`, 'Content-Type': 'application/json' },
  }, (response) => response.resume());
  req.on('error', () => {});
  req.end(JSON.stringify(body));
  return req;
}

async function bindLoopback(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('无效测试地址');
  return `http://127.0.0.1:${address.port}`;
}

async function closeLoopback(server: Server): Promise<void> {
  await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });
}

function endpoint(pairingCode: string | null) {
  const match = /^codereader-clip-v1:(\d+):([A-Za-z0-9_-]{43})$/.exec(pairingCode ?? '');
  if (!match) throw new Error('缺少有效的配对码');
  return { port: Number(match[1]), token: match[2] };
}

function post(at: ReturnType<typeof endpoint>, clip?: BrowserClip, overrides: {
  method?: string; path?: string; headers?: Record<string, string | undefined>; body?: string;
} = {}) {
  const headers = { Origin: origin, Authorization: `Bearer ${at.token}`, 'Content-Type': 'application/json', ...overrides.headers };
  return new Promise<{ status: number; body: string; headers: Record<string, string | string[] | undefined> }>((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port: at.port, method: overrides.method ?? 'POST',
      path: overrides.path ?? '/v1/clips', agent: false,
      headers: Object.fromEntries(Object.entries(headers).filter(([, value]) => value !== undefined)),
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.end(overrides.body ?? (clip ? JSON.stringify(clip) : undefined));
  });
}

async function partialRequest(at: ReturnType<typeof endpoint>) {
  const req = request({ hostname: '127.0.0.1', port: at.port, method: 'POST', path: '/v1/clips', agent: false,
    headers: { Origin: origin, Authorization: `Bearer ${at.token}`, 'Content-Type': 'application/json',
      'Content-Length': '100', Expect: '100-continue' },
  });
  const response = new Promise<number>((resolve) => {
    req.once('response', (res) => {
      res.resume();
      res.once('end', () => resolve(res.statusCode ?? 0));
    });
    req.once('error', () => resolve(0));
  });
  await new Promise<void>((resolve, reject) => {
    req.once('continue', resolve);
    req.once('error', reject);
    req.flushHeaders();
  });
  req.write('{"version":');
  return { response, close: () => req.destroy() };
}

describe('浏览器剪藏接收服务', () => {
  let dataPath: string;
  let instances: ReturnType<typeof createBrowserClipper>[];

  function open(onChange?: () => void, ai?: Pick<AIService, 'getConfigSnapshot' | 'chatCompletionStream'>) {
    const receiver = createBrowserClipper({ dataPath, onChange, ai });
    instances.push(receiver);
    return receiver;
  }

  beforeEach(async () => {
    dataPath = join(await mkdtemp(join(tmpdir(), 'code-reader-clipper-')), 'private');
    instances = [];
  });

  afterEach(async () => {
    await Promise.all(instances.map((receiver) => receiver.shutdown()));
    await rm(join(dataPath, '..'), { recursive: true, force: true });
  });

  it('AI 探测仅返回公开设置，配对后将确认过的原文与问题送给默认模型', async () => {
    const stream = vi.fn(async (_request: ChatCompletionRequest) => ({ id: 'provider-response', model: 'approved-model',
      content: '```json\n{"p1":"第一条结论","p3":""}\n```' }));
    const receiver = open(undefined, { getConfigSnapshot: aiSnapshot, chatCompletionStream: stream });
    const at = endpoint((await receiver.setEnabled(true)).pairingCode);
    const probe = await aiRequest(at, { action: 'status' });
    expect(probe.status).toBe(200);
    expect(probe.headers['access-control-allow-origin']).toBe(origin);
    expect(probe.body).not.toContain('endpoint-secret');
    const { target } = JSON.parse(probe.body);
    expect(target).toEqual({ revision: expect.stringMatching(/^[0-9a-f-]{36}$/u), label: '已配置服务',
      model: 'approved-model', origin: 'https://inference.example.test' });
    expect(stream).not.toHaveBeenCalled();

    const id = randomUUID();
    const context = '  # 原文\r\n保留 **内容**\t 🧪\r\n';
    const prompts = [{ id: 'p1', question: ' 请总结这段文字。 ' }, { id: 'p3', question: '有哪些待确认项？' }];
    const answer = await aiRequest(at, { action: 'generate', id, revision: target.revision, context, prompts });
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.body)).toEqual({ id, answers: { p1: '第一条结论', p3: '' } });
    expect(stream).toHaveBeenCalledTimes(1);
    const [request] = stream.mock.calls[0];
    expect(request.providerId).toBe('approved');
    expect(request.model).toBe('approved-model');
    expect(request.messages.map(({ role }) => role)).toEqual(['system', 'user']);
    expect(JSON.parse(request.messages[1].content)).toEqual({ context, prompts });
    expect(await receiver.list()).toEqual([]);
  });

  it('AI 路由沿用来源、配对、Host、CORS 和 Safari 原生标记约束', async () => {
    const stream = vi.fn();
    const receiver = open(undefined, { getConfigSnapshot: aiSnapshot, chatCompletionStream: stream });
    const at = endpoint((await receiver.setEnabled(true)).pairingCode);
    const status = { action: 'status' };
    const nativePath = '/v1/safari-clip-ai';
    const safari = { Origin: undefined, 'x-code-reader-client': 'safari-app-extension' };
    const unavailable = { action: 'generate', id: randomUUID(), revision: 'old-revision', context: '原文',
      prompts: [{ id: 'p1', question: '阅读？' }] };
    expect((await aiRequest(at, unavailable, { headers: { Authorization: `Bearer ${'z'.repeat(43)}` } })).status).toBe(401);
    expect((await aiRequest(at, unavailable, { headers: { Host: `localhost:${at.port}` } })).status).toBe(403);
    expect((await aiRequest(at, unavailable, { headers: { Origin: 'https://fixtures.example.test' } })).status).toBe(403);
    expect((await aiRequest(at, unavailable, { path: '/v1/clip-ai?query=1' })).status).toBe(404);
    expect((await aiRequest(at, status, { path: nativePath })).status).toBe(403);
    expect((await aiRequest(at, status, { path: nativePath, headers: { ...safari, Origin: 'null' } })).status).toBe(403);
    expect((await aiRequest(at, status, { path: nativePath, headers: { Origin: undefined } })).status).toBe(403);
    const acceptedSafari = await aiRequest(at, status, { path: nativePath, headers: safari });
    expect(acceptedSafari.status).toBe(200);
    expect(acceptedSafari.headers['access-control-allow-origin']).toBeUndefined();

    const acceptedFirefox = await aiRequest(at, undefined, { method: 'OPTIONS', headers: { Origin: firefoxOrigin,
      'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'authorization,content-type' } });
    expect(acceptedFirefox.status).toBe(204);
    expect(acceptedFirefox.headers['access-control-allow-origin']).toBe(firefoxOrigin);
    expect(stream).not.toHaveBeenCalled();
  });

  it('拒绝过时配置和超限正文，模型输出字段无效时不返回部分内容', async () => {
    const snapshot = aiSnapshot();
    const stream = vi.fn().mockResolvedValue({ id: 'response', model: 'approved-model', content: '{"p1":"输出","p2":"多余结果"}' });
    const receiver = open(undefined, { getConfigSnapshot: () => snapshot, chatCompletionStream: stream });
    const at = endpoint((await receiver.setEnabled(true)).pairingCode);
    const probe = await aiRequest(at, { action: 'status' });
    const original = { action: 'generate', id: randomUUID(), revision: JSON.parse(probe.body).target.revision, context: '原文',
      prompts: [{ id: 'p1', question: '阅读？' }] };
    snapshot.providers[0].baseUrl = 'https://new-inference.example.test/v1';
    expect((await aiRequest(at, original)).status).toBe(409);
    expect(stream).not.toHaveBeenCalled();
    const current = await aiRequest(at, { action: 'status' });
    const generation = { ...original, revision: JSON.parse(current.body).target.revision };
    expect((await aiRequest(at, { ...generation, context: '   \t\r\n' })).status).toBe(400);
    expect((await aiRequest(at, { ...generation, context: '界'.repeat(22_000) })).status).toBe(400);
    expect((await aiRequest(at, { ...generation, prompts: [generation.prompts[0], generation.prompts[0]] })).status).toBe(400);
    expect((await aiRequest(at, { ...generation, prompts: [{ id: 'p9', question: '阅读？' }] })).status).toBe(400);
    expect((await aiRequest(at, generation, { body: ' '.repeat(129 * 1024) })).status).toBe(413);
    expect(stream).not.toHaveBeenCalled();
    const invalid = await aiRequest(at, generation);
    expect(invalid.status).toBe(422);
    expect(invalid.body).not.toContain('多余结果');
    stream.mockRejectedValueOnce(new Error('private-provider-error'));
    const failure = await aiRequest(at, generation);
    expect(failure.status).toBe(503);
    expect(failure.body).not.toContain('private-provider-error');
    snapshot.providers[0].isEnabled = false;
    const disabled = await aiRequest(at, { action: 'status' });
    expect(disabled.status).toBe(200);
    expect(JSON.parse(disabled.body)).toEqual({ target: null });
  });

  it('模型答案限制按 UTF-8 拒绝重复、超长和超额流式输出', async () => {
    const response = (content: string) => ({ id: 'response', model: 'approved-model', content });
    type ClipAiBackendMock = AIService['chatCompletionStream'];
    const stream = vi.fn<Parameters<ClipAiBackendMock>, ReturnType<ClipAiBackendMock>>();
    stream.mockResolvedValueOnce(response('{"p1":"一","p1":"重复"}'));
    stream.mockResolvedValueOnce(response(JSON.stringify({ p1: '界'.repeat(5_462) })));
    stream.mockResolvedValueOnce(response(JSON.stringify({ p1: 'a'.repeat(11_000), p2: 'b'.repeat(11_000), p3: 'c'.repeat(11_000) })));
    stream.mockImplementationOnce(async (_request, delta) => {
      delta('x'.repeat(210 * 1024));
      return response('{"p1":"不得返回部分结果"}');
    });
    const receiver = open(undefined, { getConfigSnapshot: aiSnapshot, chatCompletionStream: stream });
    const at = endpoint((await receiver.setEnabled(true)).pairingCode);
    const probe = await aiRequest(at, { action: 'status' });
    const generation = { action: 'generate', id: randomUUID(), revision: JSON.parse(probe.body).target.revision, context: '原文' };
    for (const ids of [['p1'], ['p1'], ['p1', 'p2', 'p3'], ['p1']]) {
      const reply = await aiRequest(at, { ...generation, prompts: ids.map((id) => ({ id, question: '阅读？' })) });
      expect(reply.status).toBe(422);
      expect(JSON.parse(reply.body)).toEqual({ error: expect.any(String) });
    }
    expect(stream.mock.calls[3][2]?.aborted).toBe(true);
  });

  it('客户端关闭和轮换配对会中止模型调用，并在实际结束前继续限制并发', async () => {
    const calls: Array<{ signal?: AbortSignal; finish(): void }> = [];
    const stream = vi.fn((_request: ChatCompletionRequest, _delta: (delta: string) => void, signal?: AbortSignal) =>
      new Promise<ChatCompletionResponse>((resolve) => {
        calls.push({ signal, finish: () => resolve({ id: 'response', model: 'approved-model', content: '{"p1":"结果"}' }) });
      }));
    const receiver = open(undefined, { getConfigSnapshot: aiSnapshot, chatCompletionStream: stream });
    const at = endpoint((await receiver.setEnabled(true)).pairingCode);
    const probe = await aiRequest(at, { action: 'status' });
    const generation = { action: 'generate', id: randomUUID(), revision: JSON.parse(probe.body).target.revision,
      context: '原文', prompts: [{ id: 'p1', question: '阅读？' }] };
    const first = startAiRequest(at, generation);
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    expect((await aiRequest(at, generation)).status).toBe(429);
    first.destroy();
    await vi.waitFor(() => expect(calls[0].signal?.aborted).toBe(true));
    expect((await aiRequest(at, generation)).status).toBe(429);
    calls[0].finish();

    startAiRequest(at, generation);
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    const replacement = endpoint((await receiver.resetPairing()).pairingCode);
    expect(calls[1].signal?.aborted).toBe(true);
    expect((await aiRequest(replacement, { action: 'status' })).status).toBe(200);
    expect((await aiRequest(replacement, generation)).status).toBe(429);
    calls[1].finish();
    expect(stream).toHaveBeenCalledTimes(2);
  });

  it('真实 AI 客户端只向已确认的服务商发送正文，不跟随 307 重定向', async () => {
    const forwarded = vi.fn();
    const other = createServer((request, response) => {
      request.resume();
      request.on('end', () => {
        forwarded();
        response.writeHead(200, { 'Content-Type': 'text/event-stream' }).end('data: [DONE]\n\n');
      });
    });
    const destination = await bindLoopback(other);
    const approvedRequest = vi.fn();
    let redirect = false;
    const provider = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        approvedRequest(Buffer.concat(chunks).toString());
        if (redirect) {
          response.writeHead(307, { Location: `${destination}/unapproved` }).end();
          return;
        }
        const completion = { id: 'loopback-response', model: 'test-model',
          choices: [{ index: 0, delta: { content: '{"p1":"环回结果"}' }, finish_reason: 'stop' }] };
        response.writeHead(200, { 'Content-Type': 'text/event-stream' })
          .end(`data: ${JSON.stringify(completion)}\n\ndata: [DONE]\n\n`);
      });
    });
    try {
      const origin = await bindLoopback(provider);
      vi.mocked(app.getPath).mockReturnValue(dataPath);
      const service = new AIService();
      service.addProvider({ name: '已确认测试服务', type: 'ollama', isEnabled: true, baseUrl: origin + '/v1', defaultModel: 'test-model' });
      const receiver = open(undefined, service);
      const at = endpoint((await receiver.setEnabled(true)).pairingCode);
      const probe = await aiRequest(at, { action: 'status' });
      const target = JSON.parse(probe.body).target;
      expect(target.origin).toBe(origin);
      const context = '用户只批准发送到第一个回环服务的内容。';
      const generation = { action: 'generate', id: randomUUID(), revision: target.revision,
        context, prompts: [{ id: 'p1', question: '阅读？' }] };
      const answer = await aiRequest(at, generation);
      expect(answer.status).toBe(200);
      expect(JSON.parse(answer.body)).toEqual({ id: generation.id, answers: { p1: '环回结果' } });
      expect(approvedRequest).toHaveBeenCalledTimes(1);
      const submitted = JSON.parse(approvedRequest.mock.calls[0][0]);
      expect(JSON.parse(submitted.messages[1].content).context).toBe(context);
      redirect = true;
      const rejected = await aiRequest(at, { ...generation, id: randomUUID() });
      expect(approvedRequest).toHaveBeenCalledTimes(2);
      expect(forwarded).not.toHaveBeenCalled();
      expect(rejected.status).toBe(503);
    } finally {
      await Promise.all([closeLoopback(provider), closeLoopback(other)]);
    }
  });

  it('默认关闭，并原子接收、列出、读取和显式删除', async () => {
    const changed = vi.fn();
    const receiver = open(changed);
    expect(await receiver.initialize()).toEqual({ enabled: false, listening: false, pairingCode: null, error: null });
    const at = endpoint((await receiver.setEnabled(true)).pairingCode);
    expect(changed).toHaveBeenCalledTimes(1);
    const clip = fixture();
    const responses = await Promise.all([post(at, clip), post(at, clip)]);
    expect(responses.map((response) => response.status).sort()).toEqual([200, 201]);
    expect(responses.map((response) => JSON.parse(response.body))).toEqual([{ id: clip.id }, { id: clip.id }]);
    expect(changed).toHaveBeenCalledTimes(2);
    const { markdown, ...summary } = { ...clip, title: '一个 标题', url: 'https://example.test/skim?q=1#original' };
    expect(await receiver.list()).toEqual([summary]);
    const accepted = await receiver.read(clip.id);
    expect(accepted).toEqual({ ...summary, markdown, receipt: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect((await post(at, { ...clip, markdown: '新字节' })).status).toBe(409);
    expect(await receiver.read(clip.id)).toEqual(accepted);
    expect(await receiver.read('../settings.json')).toBeNull();

    await receiver.remove(clip.id, accepted!.receipt);
    await receiver.remove(clip.id, accepted!.receipt);
    expect(await receiver.list()).toEqual([]);
    expect(await receiver.read(clip.id)).toBeNull();
    expect(changed).toHaveBeenCalledTimes(3);
  });

  it('剪藏标识重用后不会用旧收据删除新内容', async () => {
    const receiver = open();
    const at = endpoint((await receiver.setEnabled(true)).pairingCode);
    const clip = fixture();
    expect((await post(at, clip)).status).toBe(201);
    const initial = (await receiver.read(clip.id))!;
    await receiver.remove(initial.id, initial.receipt);
    const replacement = { ...clip, title: '后来收到的新内容', markdown: '保留这份剪藏。' };
    expect((await post(at, replacement)).status).toBe(201);
    const current = (await receiver.read(clip.id))!;
    expect(current.receipt).not.toBe(initial.receipt);
    await expect(receiver.remove(initial.id, initial.receipt)).rejects.toThrow('已变化');
    expect(await receiver.read(clip.id)).toEqual(current);
    await receiver.remove(current.id, current.receipt);
    expect(await receiver.list()).toEqual([]);
  });

  it('目标建议随剪藏落盘并在重启后恢复，相同建议可重试，改动建议返回冲突', async () => {
    const receiver = open();
    const at = endpoint((await receiver.setEnabled(true)).pairingCode);
    const clip = fixture();
    const destination = { kind: 'note', path: '研究/原始资料.md', placement: 'top' } as const;
    const suggested = { ...clip, destination };
    expect((await post(at, suggested)).status).toBe(201);
    const receipt = await receiver.read(clip.id);
    expect(receipt).toMatchObject({ destination, receipt: expect.stringMatching(/^[a-f0-9]{64}$/u) });
    expect(await receiver.list()).toEqual([expect.objectContaining({ destination })]);
    await receiver.shutdown();

    const restarted = open();
    const current = endpoint((await restarted.initialize()).pairingCode);
    expect(await restarted.read(clip.id)).toEqual(receipt);
    expect((await post(current, { ...suggested, destination: { placement: 'top', path: destination.path, kind: 'note' } })).status).toBe(200);
    expect((await post(current, { ...suggested, destination: { ...destination, placement: 'bottom' } })).status).toBe(409);
    expect((await post(current, clip)).status).toBe(409);
    await restarted.remove(clip.id, receipt!.receipt);
    const replacement = { ...clip, destination: { kind: 'daily', placement: 'bottom' } as const };
    expect((await post(current, replacement)).status).toBe(201);
    expect(await restarted.read(clip.id)).toMatchObject({ destination: replacement.destination });
    await expect(restarted.remove(clip.id, receipt!.receipt)).rejects.toThrow('已变化');
  });

  it('拒绝无效的网络目标建议和磁盘目标建议，不把它们降级为新建', async () => {
    const receiver = open();
    const at = endpoint((await receiver.setEnabled(true)).pairingCode);
    const clip = fixture();
    for (const destination of [
      null, [], 'note', { kind: 'other' }, { kind: 'note', path: '../其他.md', placement: 'top' },
      { kind: 'new', directory: '/private' }, { kind: 'daily', placement: 'middle' },
      { kind: 'note', path: 'C:\\书稿.md', placement: 'bottom' },
    ]) {
      expect((await post(at, undefined, { body: JSON.stringify({ ...clip, destination }) })).status).toBe(400);
    }
    expect(await receiver.list()).toEqual([]);
    const { markdown, ...header } = clip;
    await writeFile(join(dataPath, 'inbox', `${clip.id}.clip`), `${JSON.stringify({ ...header, destination: null })}\n${markdown}`);
    expect(await receiver.list()).toEqual([]);
    expect(await receiver.read(clip.id)).toBeNull();
  });

  it('只接受合法扩展来源、回环 Host、Bearer 和 JSON', async () => {
    const receiver = open();
    const at = endpoint((await receiver.setEnabled(true)).pairingCode);
    const clip = fixture();
    const preflight = { method: 'OPTIONS', headers: {
      Origin: firefoxOrigin, 'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'authorization,content-type', 'Access-Control-Request-Private-Network': 'true',
    } };
    const response = await post(at, undefined, preflight);
    expect(response.status).toBe(204);
    expect(response.headers['access-control-allow-origin']).toBe(firefoxOrigin);
    expect(response.headers['access-control-allow-private-network']).toBe('true');
    for (const headers of [
      { Origin: 'https://example.test' }, { Origin: `${origin}/` },
      { Origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnoq' },
      { Origin: 'moz-extension://bogus' }, { Origin: 'null' }, { Host: `localhost:${at.port}` },
    ] as Record<string, string>[]) {
      const rejected = await post(at, clip, { headers });
      expect(rejected.status).toBe(403);
      expect(rejected.headers['access-control-allow-origin']).toBeUndefined();
    }
    expect((await post(at, clip, { headers: { Authorization: `Bearer ${'Z'.repeat(43)}` } })).status).toBe(401);
    expect((await post(at, clip, { headers: { 'Content-Type': 'text/plain' } })).status).toBe(415);
    expect((await post(at, clip, { path: '/v1/clips?unexpected=1' })).status).toBe(404);
    expect((await post(at, clip, { method: 'GET' })).status).toBe(405);
    expect((await post(at, undefined, { body: '{oops' })).status).toBe(400);
    expect((await post(at, { ...clip, url: 'file:///etc/passwd' })).status).toBe(400);
    expect((await post(at, { ...clip, url: 'https://a:b@example.test/path' })).status).toBe(400);
    expect((await post(at, { ...clip, id: '../settings' })).status).toBe(400);
    expect((await post(at, { ...clip, title: 'x'.repeat(513) })).status).toBe(400);
    expect((await post(at, { ...clip, markdown: 'x'.repeat(4 * 1024 * 1024) })).status).toBe(413);
    expect((await post(at, undefined, { headers: { Expect: '100-continue', 'Content-Length': '4194305' } })).status).toBe(413);
    expect((await post(at, { ...clip, mode: 'link', markdown: '' }, { headers: { Origin: firefoxOrigin } })).status).toBe(201);
    expect(await receiver.list()).toHaveLength(1);
  });

  it('Safari 原生通道只接受已配对的本机调用，并拒绝网页来源', async () => {
    const receiver = open();
    const at = endpoint((await receiver.setEnabled(true)).pairingCode);
    const path = '/v1/safari-clips';
    const native = { Origin: undefined, 'X-Code-Reader-Client': 'safari-app-extension' };
    const clip = fixture();
    for (const origin of ['null', 'https://example.test', firefoxOrigin, 'safari-web-extension://5107FF07-6DB1-4907-BCAB-D84EB6E2655E']) {
      const rejected = await post(at, clip, { path, headers: { ...native, Origin: origin } });
      expect(rejected.status).toBe(403);
      expect(rejected.headers['access-control-allow-origin']).toBeUndefined();
    }
    expect((await post(at, clip, { path, headers: { Origin: undefined } })).status).toBe(403);
    expect((await post(at, clip, { path, headers: { ...native, Host: `localhost:${at.port}` } })).status).toBe(403);
    expect((await post(at, clip, { path, headers: { ...native, Authorization: `Bearer ${'Z'.repeat(43)}` } })).status).toBe(401);
    expect((await post(at, clip, { path, headers: { ...native, 'Content-Type': 'text/plain' } })).status).toBe(415);
    expect((await post(at, undefined, { method: 'OPTIONS', path, headers: native })).status).toBe(405);
    const accepted = await post(at, clip, { path, headers: native });
    expect(accepted.status).toBe(201);
    expect(accepted.headers['access-control-allow-origin']).toBeUndefined();
    expect(await receiver.list()).toHaveLength(1);
  });

  it('重启保持配对码，关闭立即撤销旧令牌，重置可恢复被占用端口', async () => {
    const first = open();
    const original = endpoint((await first.setEnabled(true)).pairingCode);
    const clip = fixture();
    expect((await post(original, clip)).status).toBe(201);
    if (process.platform !== 'win32') {
      expect((await stat(join(dataPath, 'settings.json'))).mode & 0o777).toBe(0o600);
      expect((await stat(dataPath)).mode & 0o777).toBe(0o700);
    }
    await first.shutdown();
    const second = open();
    expect(endpoint((await second.initialize()).pairingCode)).toEqual(original);
    expect((await post(original, clip)).status).toBe(200);
    expect((await second.setEnabled(false)).listening).toBe(false);
    await expect(post(original, clip)).rejects.toMatchObject({ code: 'ECONNREFUSED' });
    const restored = endpoint((await second.setEnabled(true)).pairingCode);
    expect(restored.token).not.toBe(original.token);
    expect((await post({ port: restored.port, token: original.token }, clip)).status).toBe(401);
    await second.shutdown();

    const occupant = createServer();
    await new Promise<void>((resolve, reject) => occupant.once('error', reject).listen(restored.port, '127.0.0.1', resolve));
    try {
      const third = open();
      expect(await third.initialize()).toMatchObject({ enabled: true, listening: false, pairingCode: null, error: expect.stringContaining('占用') });
      const recovered = endpoint((await third.resetPairing()).pairingCode);
      expect(recovered.port).not.toBe(restored.port);
      expect(recovered.token).not.toBe(restored.token);
      expect((await post(recovered, clip)).status).toBe(200);
    } finally {
      await new Promise<void>((resolve) => occupant.close(() => resolve()));
    }
  });

  it('限制并发请求并让超时正文释放接收名额', async () => {
    const receiver = open();
    const at = endpoint((await receiver.setEnabled(true)).pairingCode);
    const inFlight = await Promise.all(Array.from({ length: 4 }, () => partialRequest(at)));
    try {
      const clip = fixture();
      expect((await post(at, clip)).status).toBe(429);
      expect(await Promise.all(inFlight.map(({ response }) => response))).toEqual([408, 408, 408, 408]);
      expect((await post(at, clip)).status).toBe(201);
      expect(await receiver.list()).toHaveLength(1);
    } finally {
      inFlight.forEach(({ close }) => close());
    }
  }, 10_000);

  it('目录事件不可用时，第二个实例仍能撤销正在监听的旧配对', async () => {
    const listening = open();
    const at = endpoint((await listening.setEnabled(true)).pairingCode);
    const other = open();
    expect((await other.initialize()).listening).toBe(false);
    const body = await partialRequest(at);
    try {
      expect((await other.setEnabled(false)).enabled).toBe(false);
      const settings = JSON.parse(await readFile(join(dataPath, 'settings.json'), 'utf8'));
      expect(settings.enabled).toBe(false);
      await vi.waitFor(() => {
        const { enabled, listening: running, pairingCode } = listening.status();
        expect(enabled).toBe(false);
        expect(running).toBe(false);
        expect(pairingCode === null).toBe(true);
      }, { timeout: 3_000 });
      expect(await body.response).toBe(0);
      await expect(post(at, fixture())).rejects.toMatchObject({ code: 'ECONNREFUSED' });
      expect(await listening.list()).toEqual([]);
    } finally {
      body.close();
    }
  });

  it('限制每分钟获授权的提交，即使是同一条剪藏', async () => {
    const receiver = open();
    const at = endpoint((await receiver.setEnabled(true)).pairingCode);
    const clip = fixture();
    expect((await post(at, clip)).status).toBe(201);
    for (let index = 1; index < 60; index += 1) expect((await post(at, clip)).status).toBe(200);
    expect((await post(at, fixture())).status).toBe(429);
    expect(await receiver.list()).toHaveLength(1);
  });

  it.skipIf(process.platform === 'win32')('跳过私有收件箱中的符号链接，禁止既有路径被覆盖', async () => {
    const receiver = open();
    const at = endpoint((await receiver.setEnabled(true)).pairingCode);
    const clip = fixture();
    expect((await post(at, clip)).status).toBe(201);
    const fake = fixture();
    await symlink(join(dataPath, 'inbox', `${clip.id}.clip`), join(dataPath, 'inbox', `${fake.id}.clip`));
    expect(await receiver.list()).toHaveLength(1);
    expect(await receiver.read(fake.id)).toBeNull();
    expect((await post(at, fake)).status).toBe(409);
    expect((await receiver.read(clip.id))?.markdown).toBe(clip.markdown);
  });
});
