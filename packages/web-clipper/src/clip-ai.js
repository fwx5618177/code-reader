export const maxAiContextBytes = 65_536;
const maxRequestBytes = 128 * 1024;
const maxReceiptBytes = 210 * 1024;
const maxAnswerBytes = 16 * 1024;
const maxAnswerTotal = 32 * 1024;
const encoder = new TextEncoder();
const unsafeText = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\uD800-\uDFFF]/u;

export function validAiContext(text) {
  return typeof text === 'string' && text.length <= maxAiContextBytes && Boolean(text.trim()) && !unsafeText.test(text)
    && encoder.encode(text).length <= maxAiContextBytes;
}

function validTarget(target) {
  if (!target || typeof target.revision !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/u.test(target.revision)
    || ![target.label, target.model, target.origin].every((field) => typeof field === 'string' && field.length > 0 && field.length <= 256
      && !/[\u0000-\u001f\u007f-\u009f]/u.test(field))) return false;
  try {
    const endpoint = new URL(target.origin);
    return (endpoint.protocol === 'https:' || endpoint.protocol === 'http:') && endpoint.origin === target.origin;
  } catch {
    return false;
  }
}

const errors = {
  400: 'AI 剪藏请求无效，请核对输入后重试。',
  401: '配对码已失效，请重新配对。',
  403: '当前扩展无法使用 Code Reader 的 AI 服务。',
  404: '当前 Code Reader 版本未提供 AI 剪藏。',
  409: 'AI 目标已变更，请确认新的目标后重新生成。',
  413: 'AI 剪藏输入过大，请缩短发送内容。',
  422: 'AI 服务未返回完整结果，可以重新生成。',
  429: 'AI 服务正在处理其他请求，请稍后再试。',
  503: '当前无法连接 Code Reader 的 AI 服务。',
  504: 'AI 剪藏等待超时，请稍后重试。',
};

function responseError(status) {
  return Object.assign(new Error(errors[status] ?? 'AI 剪藏暂不可用，请稍后重试。'), { status });
}

async function readReceipt(response) {
  const reader = response.body?.getReader();
  if (!reader) throw responseError(422);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let source = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return JSON.parse(source + decoder.decode());
      bytes += value.byteLength;
      if (bytes > maxReceiptBytes) {
        await reader.cancel();
        throw responseError(422);
      }
      source += decoder.decode(value, { stream: true });
    }
  } catch {
    throw responseError(422);
  } finally {
    reader.releaseLock();
  }
}

async function postAi(pairing, body, abort, generating) {
  const controller = new AbortController();
  const relay = () => controller.abort(abort?.reason);
  const timeout = setTimeout(() => controller.abort(), generating ? 52_000 : 7_000);
  if (abort?.aborted) relay();
  else abort?.addEventListener('abort', relay, { once: true });
  try {
    const response = await fetch(`http://127.0.0.1:${pairing.port}/v1/clip-ai`, {
      method: 'POST', headers: { Authorization: `Bearer ${pairing.token}`, 'Content-Type': 'application/json' },
      body, signal: controller.signal, redirect: 'error', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
    });
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => {});
      return { status: response.status };
    }
    const data = await readReceipt(response);
    return { ...data, status: 200 };
  } catch (error) {
    if (error?.status === 422) throw error;
    throw responseError(controller.signal.aborted && !abort?.aborted ? 504 : 503);
  } finally {
    clearTimeout(timeout);
    abort?.removeEventListener('abort', relay);
  }
}

export function createClipAiTransport({ nativeMessage, getPairing, mobile = false }) {
  async function send(payload, signal) {
    const pairing = getPairing();
    if (!mobile && !pairing) throw responseError(401);
    const body = JSON.stringify(payload);
    if (encoder.encode(body).length > maxRequestBytes) throw responseError(413);
    let receipt;
    if (nativeMessage) {
      try { receipt = await nativeMessage({ operation: 'ai', ...(mobile ? {} : pairing), body }); }
      catch { throw responseError(503); }
    } else {
      receipt = await postAi(pairing, body, signal, payload.action === 'generate');
    }
    if (receipt?.status !== 200) throw responseError(receipt?.status);
    return receipt;
  }

  return {
    async status(signal) {
      const { target } = await send({ action: 'status' }, signal);
      if (target === null) return null;
      if (!validTarget(target)) throw responseError(422);
      const { revision, label, model, origin } = target;
      return { revision, label, model, origin };
    },
    async generate({ revision, context, prompts }, signal) {
      if (!validAiContext(context)) throw responseError(413);
      const id = crypto.randomUUID();
      const receipt = await send({ action: 'generate', id, revision, context, prompts }, signal);
      const { answers } = receipt;
      if (receipt.id !== id || !answers || typeof answers !== 'object' || Array.isArray(answers)
        || Object.keys(answers).length !== prompts.length) throw responseError(422);
      let bytes = 0;
      const verified = {};
      for (const { id: key } of prompts) {
        const value = Object.getOwnPropertyDescriptor(answers, key)?.value;
        if (typeof value !== 'string' || value.length > maxAnswerBytes || unsafeText.test(value)) throw responseError(422);
        const length = encoder.encode(value).length;
        bytes += length;
        if (length > maxAnswerBytes || bytes > maxAnswerTotal) throw responseError(422);
        verified[key] = value;
      }
      return verified;
    },
  };
}
