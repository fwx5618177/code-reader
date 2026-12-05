import { createHash } from 'node:crypto';

export function capturePairing() {
  const match = /^codereader-clip-v1:(\d{1,5}):([A-Za-z0-9_-]{43})$/u.exec(process.env.CODE_READER_CAPTURE_PAIRING ?? '');
  const port = Number(match?.[1]);
  if (!match || !Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error('请在环境变量配置桌面剪藏配对码');
  return { port, token: match[2] };
}

export function captureId(source) {
  const bytes = createHash('sha256').update(source).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x80;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const value = bytes.toString('hex');
  return [value.slice(0, 8), value.slice(8, 12), value.slice(12, 16), value.slice(16, 20), value.slice(20)].join('-');
}

export function messageCapture({ source, id, text, url, capturedAt }) {
  const safeText = text.toWellFormed().replaceAll('\0', '');
  const title = [...(safeText.trimStart().split(/\n/u, 1)[0] || source)].slice(0, 72).join('');
  let fences = 3;
  for (const [fence] of safeText.matchAll(/^ {0,3}`+/gmu)) fences = Math.max(fences, fence.trimStart().length + 1);
  const delimiter = '`'.repeat(fences);
  return { version: 1, id: captureId(source + ':' + id), title: source + ' · ' + title, url, mode: 'selection',
    markdown: delimiter + 'text\n' + safeText + '\n' + delimiter, capturedAt };
}

export async function sendCapture(pairing, clip) {
  const body = JSON.stringify(clip);
  if (Buffer.byteLength(body) > 4 * 1024 * 1024) throw new Error('收集的正文超出 4 MiB');
  const response = await fetch(`http://127.0.0.1:${pairing.port}/v1/captures`, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(4200),
    headers: { authorization: 'Bearer ' + pairing.token, 'content-type': 'application/json', 'x-code-reader-client': 'capture-agent' },
    body,
  });
  if (![200, 201].includes(response.status)) {
    await response.body?.cancel();
    throw new Error(`桌面收件箱未接收内容（HTTP ${response.status}）`);
  }
  const receipt = await response.json().catch(() => undefined);
  if (receipt?.id !== clip.id) throw new Error('桌面收件箱未接收内容（回执无效）');
}

export function firstHttpLink(text) {
  const match = /https?:\/\/[^\s<>{}`"'\u0000-\u001f]+/giu;
  for (const [value] of text.matchAll(match)) {
    try {
      const url = new URL(value.replace(/[),.;!?，。；！？”）]+$/u, ''));
      if (!url.username && !url.password && url.href.length <= 4096) return url.href;
    } catch { /* 继续查找其它网址。 */ }
  }
  return undefined;
}
