import { setTimeout as delay } from 'node:timers/promises';
import { capturePairing, firstHttpLink, messageCapture, sendCapture } from './capture-inbox.mjs';

const token = process.env.CODE_READER_TELEGRAM_BOT_TOKEN ?? '';
const senders = new Set((process.env.CODE_READER_TELEGRAM_USER_IDS ?? '').split(',').map((value) => value.trim()).filter(Boolean));
if (!/^\d{5,20}:[A-Za-z0-9_-]{24,100}$/u.test(token) || !senders.size ||
    [...senders].some((sender) => !/^\d{1,16}$/u.test(sender))) throw new Error('需要 Telegram Bot Token 和允许收集的用户 ID');
const pairing = capturePairing();

const shutdown = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => shutdown.abort());

async function telegram(method, input) {
  const response = await fetch('https://api.telegram.org/bot' + token + '/' + method, {
    method: 'POST', redirect: 'error', signal: AbortSignal.any([shutdown.signal, AbortSignal.timeout(40_000)]),
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(input),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data?.ok) throw new Error('Telegram 请求失败（HTTP ' + response.status + '）');
  return data.result;
}

async function watch() {
  let offset;
  let backoff = 1000;
  const bot = await telegram('getMe', {});
  if (!bot?.id || !/^[A-Za-z0-9_]{3,64}$/u.test(bot.username ?? '')) throw new Error('无法识别 Telegram Bot');
  const source = 'https://t.me/' + bot.username;
  while (!shutdown.signal.aborted) {
    try {
      const batch = await telegram('getUpdates', { offset, timeout: 25, limit: 50, allowed_updates: ['message'] });
      for (const update of batch) {
        if (shutdown.signal.aborted) return;
        if (!Number.isSafeInteger(update.update_id)) continue;
        const message = update.message;
        if (message?.chat?.type === 'private' && senders.has(String(message.from?.id))) {
          const text = String(message.text ?? message.caption ?? '').trim();
          if (text && !/^\/(?:start|help)(?:@\w+)?(?:\s|$)/u.test(text) && Number.isSafeInteger(message.date) && message.date > 0) {
            const url = firstHttpLink(text) ?? source;
            const clip = messageCapture({ source: 'Telegram', id: bot.id + ':' + update.update_id, text, url, capturedAt: message.date * 1000 });
            await sendCapture(pairing, clip);
          }
        }
        // 收件箱确认成功后才提高游标。重收同一条消息会由收件箱去重。
        offset = update.update_id + 1;
      }
      backoff = 1000;
    } catch (error) {
      if (shutdown.signal.aborted) return;
      console.error(error instanceof Error && /^(?:Telegram 请求失败|桌面收件箱未接收)/u.test(error.message)
        ? error.message : '收件箱或 Telegram 暂不可用');
      await delay(backoff, undefined, { signal: shutdown.signal }).catch(() => undefined);
      backoff = Math.min(30_000, backoff * 2);
    }
  }
}

await watch().catch(() => {
  if (!shutdown.signal.aborted) {
    console.error('无法连接 Telegram Bot，请核对凭据和网络');
    process.exitCode = 1;
  }
});
