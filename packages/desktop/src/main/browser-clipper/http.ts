import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ClipAiReply } from './clip-ai';
import { maxRequestBytes, tokenPattern, validateClip, validExtensionOrigin } from './validation';

interface Receipt {
  status: number;
  body: { id: string } | { error: string } | ClipAiReply;
}

const discardAllowance = 64 * 1024;
const maxAiRequestBytes = 128 * 1024;

export class ClipRequestError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

function singleHeader(request: IncomingMessage, name: string): string | undefined {
  const values = request.headersDistinct[name];
  return values?.length === 1 ? values[0] : undefined;
}

function authorized(request: IncomingMessage, token: string): boolean {
  const authorization = singleHeader(request, 'authorization');
  const candidate = authorization?.match(/^Bearer ([A-Za-z0-9_-]{43})$/iu)?.[1];
  return candidate !== undefined && tokenPattern.test(candidate) &&
    timingSafeEqual(Buffer.from(candidate, 'ascii'), Buffer.from(token, 'ascii'));
}

function respond(response: ServerResponse, receipt: Receipt): void {
  if (response.destroyed || response.writableEnded) return;
  response.writeHead(receipt.status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(receipt.body));
}

function preflight(request: IncomingMessage, response: ServerResponse): void {
  const method = singleHeader(request, 'access-control-request-method');
  const headers = singleHeader(request, 'access-control-request-headers');
  const allowed = new Set(['authorization', 'content-type']);
  if (method !== 'POST' || headers?.split(',').some((header) => !allowed.has(header.trim().toLowerCase()))) {
    throw new ClipRequestError(403, '剪藏预检请求不受支持。');
  }
  response.setHeader('Access-Control-Allow-Methods', 'POST');
  response.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  if (singleHeader(request, 'access-control-request-private-network') === 'true') {
    response.setHeader('Access-Control-Allow-Private-Network', 'true');
  }
  response.writeHead(204);
  response.end();
}

async function readBody(request: IncomingMessage, maximum: number, oversizedError: ClipRequestError): Promise<Buffer> {
  const declared = singleHeader(request, 'content-length');
  let oversized = declared !== undefined && Number(declared) > maximum;
  if (oversized && Number(declared) > maximum + discardAllowance) throw oversizedError;

  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const deadline = setTimeout(() => fail(oversized ? oversizedError : new ClipRequestError(408, '剪藏发送超时。')), 5_000);
    deadline.unref();

    function finish(): void {
      clearTimeout(deadline);
      request.off('data', receive);
      request.off('end', end);
    }
    function end(): void {
      if (oversized) return fail(oversizedError);
      finish();
      resolve(Buffer.concat(chunks, size));
    }
    function fail(error: Error): void {
      finish();
      request.pause();
      reject(error);
    }
    function receive(chunk: Buffer): void {
      size += chunk.length;
      if (size > maximum + discardAllowance) return fail(oversizedError);
      if (size > maximum) {
        // 丢弃少量已在途的超额数据，让客户端先收到 413，并限制继续读取的大小与时间。
        oversized = true;
        chunks.length = 0;
      }
      if (!oversized) chunks.push(chunk);
    }
    request.once('aborted', () => fail(new ClipRequestError(400, '剪藏请求未完成。')));
    request.once('error', fail);
    request.once('end', end);
    request.on('data', receive);
  });
}

type Capture = NonNullable<ReturnType<typeof validateClip>>;

export async function handleClipRequest(request: IncomingMessage, response: ServerResponse, options: {
  port: number;
  token: string;
  acquire: () => () => void;
  capture: (clip: Capture) => Promise<Receipt>;
  ai: (payload: unknown, signal: AbortSignal) => Promise<ClipAiReply>;
}): Promise<void> {
  response.setHeader('Connection', 'close');
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Vary', 'Origin, Access-Control-Request-Method, Access-Control-Request-Headers, Access-Control-Request-Private-Network');
  const ai = request.url === '/v1/clip-ai' || request.url === '/v1/safari-clip-ai';
  try {
    if (singleHeader(request, 'host') !== `127.0.0.1:${options.port}`) {
      throw new ClipRequestError(403, '仅允许经过配对的浏览器扩展访问剪藏接收地址。');
    }
    const safariNative = request.url === '/v1/safari-clips' || request.url === '/v1/safari-clip-ai';
    const collector = request.url === '/v1/captures';
    if (safariNative) {
      // 原生扩展不发送 Origin。这条路由不给网页授予跨域访问权限。
      if (request.headersDistinct.origin || singleHeader(request, 'x-code-reader-client') !== 'safari-app-extension') {
        throw new ClipRequestError(403, '仅允许 Safari 原生扩展访问此接收地址。');
      }
    } else if (collector) {
      if (request.headersDistinct.origin || singleHeader(request, 'x-code-reader-client') !== 'capture-agent') {
        throw new ClipRequestError(403, '仅允许已配对的本机收集器访问此地址。');
      }
    } else {
      const origin = singleHeader(request, 'origin');
      if (!validExtensionOrigin(origin)) throw new ClipRequestError(403, '仅允许经过配对的浏览器扩展访问剪藏接收地址。');
      response.setHeader('Access-Control-Allow-Origin', origin);
      if (!ai && request.url !== '/v1/clips') throw new ClipRequestError(404, '剪藏接收路径不存在。');
      if (request.method === 'OPTIONS') return preflight(request, response);
    }
    if (request.method !== 'POST') {
      response.setHeader('Allow', safariNative || collector ? 'POST' : 'POST, OPTIONS');
      throw new ClipRequestError(405, '剪藏请求须使用 POST。');
    }
    if (!authorized(request, options.token)) throw new ClipRequestError(401, '配对码无效或已撤销，请重新配对。');
    const contentType = singleHeader(request, 'content-type') ?? '';
    const encodings = request.headersDistinct['content-encoding'];
    if (!/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/iu.test(contentType) ||
        (encodings && (encodings.length !== 1 || encodings[0].toLowerCase() !== 'identity'))) {
      throw new ClipRequestError(415, '剪藏须使用未压缩的 UTF-8 JSON。');
    }
    const release = options.acquire();
    const controller = ai ? new AbortController() : undefined;
    const disconnect = () => controller?.abort();
    if (controller) response.once('close', disconnect);
    const maximum = ai ? maxAiRequestBytes : maxRequestBytes;
    const oversized = new ClipRequestError(413, ai ? '剪藏 AI 请求超过 128 KiB。' : '剪藏超过 4 MiB。');
    try {
      if (singleHeader(request, 'expect')?.toLowerCase() === '100-continue') {
        if (Number(singleHeader(request, 'content-length')) > maximum) throw oversized;
        response.writeContinue();
      }
      const bytes = await readBody(request, maximum, oversized);
      let payload: unknown;
      try {
        payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
      } catch {
        throw new ClipRequestError(400, '剪藏 JSON 无效。');
      }
      if (controller) {
        if (response.destroyed) controller.abort();
        respond(response, { status: 200, body: await options.ai(payload, controller.signal) });
        return;
      }
      const clip = validateClip(payload);
      if (!clip) throw new ClipRequestError(400, '剪藏字段无效。');
      respond(response, await options.capture(clip));
    } finally {
      if (controller) response.off('close', disconnect);
      release();
    }
  } catch (error) {
    respond(response, error instanceof ClipRequestError
      ? { status: error.status, body: { error: error.message } }
      : { status: 503, body: { error: ai ? '已配置的 AI 服务暂不可用，请稍后重试。' : '当前无法保存剪藏，请检查收件箱后重试。' } });
  }
}
