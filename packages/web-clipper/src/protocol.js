import { sameClipDestination, validateClipDestination } from './clip-destination.js';

const MAX_BYTES = 4_194_304;
export const MAX_TITLE_LENGTH = 512;
const MAX_URL_LENGTH = 4_096;
const CODE = /^codereader-clip-v1:(\d{1,5}):([A-Za-z0-9_-]{43})$/;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const encoder = new TextEncoder();

export function parsePairing(code) {
  const match = typeof code === 'string' && CODE.exec(code.trim());
  if (!match || !validPort(Number(match[1]))) throw new Error('请输入 Code Reader 中生成的完整配对码。');
  return { port: Number(match[1]), token: match[2] };
}

function validPort(port) {
  return Number.isInteger(port) && port >= 1 && port <= 65_535;
}

export function webUrl(value, base) {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const url = new URL(value, base);
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) return null;
    return url.href;
  } catch {
    return null;
  }
}

export function clipPayload({ title, url, mode, markdown, destination }, previous) {
  const safeTitle = title.trim();
  if (!safeTitle || safeTitle.length > MAX_TITLE_LENGTH) throw new Error('请输入 1 至 512 字符的标题。');
  const source = webUrl(url);
  if (!source || source.length > MAX_URL_LENGTH) throw new Error('这个网页的地址无法保存。');
  if (!['article', 'selection', 'link'].includes(mode)) throw new Error('请选择剪藏内容。');
  const body = markdown ?? '';
  if (typeof body !== 'string' || /[\u0000\uD800-\uDFFF]/u.test(body)) throw new Error('剪藏内容包含无效字符。');
  if (mode !== 'link' && !body.trim()) throw new Error('没有可保存的内容。');
  const target = validateClipDestination(destination);
  if (previous?.title === safeTitle && previous.url === source && previous.mode === mode && previous.markdown === body
    && sameClipDestination(previous.destination, target)) return previous;
  return { version: 1, id: crypto.randomUUID(), title: safeTitle, url: source, mode, markdown: body, capturedAt: Date.now(),
    ...(target ? { destination: target } : {}) };
}

const errors = {
  400: '剪藏内容无效，请重新打开扩展后再试。',
  401: '配对已失效，请在 Code Reader 中生成新配对码后重新配对。',
  403: 'Code Reader 拒绝了此扩展的请求。请检查桌面端的剪藏设置。',
  409: '这份剪藏的保存版本已变更，请重新打开扩展。',
  413: '剪藏内容过大，请改用选区或链接。',
  429: '接收端繁忙，请稍后重试。',
  503: '剪藏接收暂不可用，请打开 Code Reader 后重试。',
  507: '剪藏收件箱已满，请在 Code Reader 中处理已有剪藏后重试。',
};

const mobileErrors = {
  401: '无法访问 iOS 剪藏收件箱，请打开 Code Reader 后重试。',
  403: 'Code Reader 拒绝了此扩展的请求，请重新打开 iOS 剪藏扩展。',
  503: 'iOS 剪藏收件箱暂不可用，请打开 Code Reader 后重试。',
};

function encodedClip(payload) {
  const body = JSON.stringify(payload);
  if (encoder.encode(body).length > MAX_BYTES) throw new Error(errors[413]);
  return body;
}

function confirmedClip(receipt, payload, overrides = {}) {
  const { status, id } = receipt ?? {};
  if (status !== 200 && status !== 201) {
    throw new Error(overrides[status] ?? errors[status] ?? 'Code Reader 未能接收剪藏，请稍后重试。');
  }
  if (id !== payload.id) throw new Error('未收到剪藏保存确认，请重试。');
  return payload.id;
}

export async function sendMobileClip(payload, nativeMessage) {
  const body = encodedClip(payload);
  let receipt;
  try {
    receipt = await nativeMessage({ body });
  } catch {
    throw new Error('无法连接 iOS 剪藏收件箱，请确认已安装 Code Reader 并启用扩展。');
  }
  return confirmedClip(receipt, payload, mobileErrors);
}

export async function sendClip(pairing, payload, nativeMessage) {
  if (!validPort(pairing?.port) || typeof pairing.token !== 'string' || !TOKEN.test(pairing.token)) {
    throw new Error('请先与 Code Reader 配对。');
  }
  const body = encodedClip(payload);
  let receipt;
  if (nativeMessage) {
    try {
      receipt = await nativeMessage({ port: pairing.port, token: pairing.token, body });
    } catch {
      throw new Error('无法启动 Safari 剪藏宿主，请确认已安装 Code Reader Web Clipper。');
    }
  } else {
    receipt = await postClip(pairing, body);
  }
  return confirmedClip(receipt, payload);
}

async function postClip(pairing, body) {
  let response;
  try {
    response = await fetch(`http://127.0.0.1:${pairing.port}/v1/clips`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${pairing.token}`, 'Content-Type': 'application/json' },
      body,
      signal: AbortSignal.timeout(10_000),
      redirect: 'error',
      credentials: 'omit',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
    });
  } catch {
    throw new Error('无法连接 Code Reader，请确认桌面端已打开且启用了浏览器剪藏。');
  }
  if (response.status !== 200 && response.status !== 201) {
    await response.body?.cancel().catch(() => {});
    return { status: response.status };
  }
  return { status: response.status, id: await confirmedId(response) };
}

async function confirmedId(response) {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const decoder = new TextDecoder();
  let size = 0;
  let text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return JSON.parse(text + decoder.decode())?.id ?? null;
      size += value.byteLength;
      if (size > 1024) {
        await reader.cancel();
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}
