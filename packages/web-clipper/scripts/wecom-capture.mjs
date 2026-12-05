import { createDecipheriv, createHash, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { capturePairing, firstHttpLink, messageCapture, sendCapture } from './capture-inbox.mjs';

const token = process.env.CODE_READER_WECOM_TOKEN ?? '';
const encodedKey = process.env.CODE_READER_WECOM_AES_KEY ?? '';
const receiver = process.env.CODE_READER_WECOM_CORP_ID ?? '';
const agentId = process.env.CODE_READER_WECOM_AGENT_ID ?? '';
const allowed = new Set((process.env.CODE_READER_WECOM_USER_IDS ?? '').split(',').map((value) => value.trim()).filter(Boolean));
const port = Number(process.env.CODE_READER_WECOM_PORT ?? '43221');
if (!/^[A-Za-z0-9]{3,32}$/u.test(token) || !/^[A-Za-z0-9]{43}$/u.test(encodedKey) ||
    !/^[A-Za-z0-9_-]{6,128}$/u.test(receiver) || !/^\d{1,12}$/u.test(agentId) || !allowed.size ||
    !Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error('企业微信回调参数不完整或无效');
const key = Buffer.from(encodedKey + '=', 'base64');
const pairing = capturePairing();
const decoder = new TextDecoder('utf-8', { fatal: true });

/** 企业微信自建应用的回调仅使用验签和解密，不向聊天发送回复消息。 */
function decode(params, encrypted) {
  const signature = params.get('msg_signature');
  const nonce = params.get('nonce');
  const timestamp = params.get('timestamp');
  if (!/^[a-f0-9]{40}$/u.test(signature ?? '') || !/^[\w-]{1,128}$/u.test(nonce ?? '') ||
      !/^\d{10}$/u.test(timestamp ?? '') || Math.abs(Date.now() - Number(timestamp) * 1000) > 10 * 60 * 1000 ||
      !/^[A-Za-z0-9+/]{24,180000}={0,2}$/u.test(encrypted)) throw new Error('无效的企业微信回调');
  const expected = createHash('sha1').update([token, timestamp, nonce, encrypted].sort().join('')).digest();
  if (!timingSafeEqual(expected, Buffer.from(signature, 'hex'))) throw new Error('企业微信签名不匹配');
  const decrypt = createDecipheriv('aes-256-cbc', key, key.subarray(0, 16));
  decrypt.setAutoPadding(false);
  const bytes = Buffer.concat([decrypt.update(Buffer.from(encrypted, 'base64')), decrypt.final()]);
  const padding = bytes.at(-1) ?? 0;
  if (padding < 1 || padding > 32 || bytes.length - padding < 20 ||
      bytes.subarray(bytes.length - padding).some((value) => value !== padding)) throw new Error('企业微信密文无效');
  const end = 20 + bytes.readUInt32BE(16);
  if (end > bytes.length - padding || decoder.decode(bytes.subarray(end, bytes.length - padding)) !== receiver) {
    throw new Error('企业微信接收方不匹配');
  }
  return decoder.decode(bytes.subarray(20, end));
}

/** 只提取企业微信已验签回调中的指定标量，跳过 DTD 和自定义实体。 */
function field(xml, name) {
  const match = new RegExp('<' + name + '>\\s*(?:<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>|([^<>]*))\\s*</' + name + '>', 'u').exec(xml);
  if (!match) return '';
  return match[1] ?? match[2].replace(/&(amp|lt|gt|quot|apos);/gu, (_, entity) =>
    ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" })[entity] ?? '');
}

async function body(request) {
  let length = 0;
  const chunks = [];
  for await (const chunk of request) {
    length += chunk.length;
    if (length > 128 * 1024) throw new Error('回调正文过大');
    chunks.push(chunk);
  }
  return decoder.decode(Buffer.concat(chunks, length));
}

function reply(response, status, content) {
  if (response.destroyed) return;
  response.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  response.end(content);
}

const server = createServer({ requestTimeout: 6000, headersTimeout: 3000, maxHeaderSize: 8192 }, async (request, response) => {
  let xml;
  try {
    const url = new URL(request.url ?? '', 'http://127.0.0.1');
    if (url.pathname !== '/wecom') return reply(response, 404, 'Not found');
    if (request.method === 'GET') return reply(response, 200, decode(url.searchParams, url.searchParams.get('echostr') ?? ''));
    if (request.method !== 'POST') return reply(response, 405, 'Method not allowed');
    const envelope = await body(request);
    xml = decode(url.searchParams, field(envelope, 'Encrypt'));
  } catch {
    return reply(response, 400, 'Invalid callback');
  }
  const sender = field(xml, 'FromUserName').trim();
  const kind = field(xml, 'MsgType').trim();
  if (!allowed.has(sender) || field(xml, 'AgentID').trim() !== agentId || !['text', 'link'].includes(kind)) return reply(response, 200, 'success');
  const id = field(xml, 'MsgId').trim();
  const capturedAt = Number(field(xml, 'CreateTime')) * 1000;
  const link = kind === 'link' ? field(xml, 'Url') : '';
  const text = kind === 'text' ? field(xml, 'Content') : [field(xml, 'Title'), field(xml, 'Description'), link].filter(Boolean).join('\n');
  if (!/^\d{1,24}$/u.test(id) || !Number.isSafeInteger(capturedAt) || capturedAt <= 0 || !text.trim()) return reply(response, 200, 'success');
  try {
    await sendCapture(pairing, messageCapture({
      source: '企业微信', id: receiver + ':' + agentId + ':' + id, text,
      url: firstHttpLink(link) ?? firstHttpLink(text) ?? 'https://work.weixin.qq.com/', capturedAt,
    }));
    reply(response, 200, 'success');
  } catch {
    reply(response, 503, 'Inbox unavailable');
  }
});
server.maxConnections = 16;
server.listen(port, '127.0.0.1', () => console.log(`企业微信收集器监听本机端口 ${port}，回调路径为 /wecom`));
