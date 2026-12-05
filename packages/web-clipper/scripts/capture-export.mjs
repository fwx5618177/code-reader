import { open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { basename } from 'node:path';
import { capturePairing, firstHttpLink, messageCapture, sendCapture } from './capture-inbox.mjs';

const [, , file, externalSource] = process.argv;
if (!file || !/\.(txt|md|markdown)$/iu.test(file)) throw new Error('请选择设备导出的 UTF-8 文本或 Markdown 文件');
const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
try {
  const info = await handle.stat();
  if (!info.isFile() || info.size > 1024 * 1024) throw new Error('仅支持 1 MiB 内的普通文本文件');
  const buffer = Buffer.alloc(info.size + 1);
  let read = 0;
  while (read < buffer.length) {
    const { bytesRead } = await handle.read(buffer, read, buffer.length - read, read);
    if (!bytesRead) break;
    read += bytesRead;
  }
  const after = await handle.stat();
  if (read !== info.size || after.mtimeMs !== info.mtimeMs || after.ctimeMs !== info.ctimeMs) throw new Error('读取期间导出文件发生变化');
  const text = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, read));
  if (!text.trim()) throw new Error('导出文件没有可收集的内容');
  const url = firstHttpLink(externalSource ?? '') ?? firstHttpLink(text);
  if (!url) throw new Error('请同时提供设备、记录或服务的 HTTP(S) 来源网址');
  const clip = messageCapture({ source: '设备导出', id: basename(file) + ':' + info.mtimeMs + ':' + text, text, url, capturedAt: Math.floor(info.mtimeMs) });
  await sendCapture(capturePairing(), clip);
  console.log('已保存到桌面剪藏收件箱');
} finally {
  await handle.close();
}
