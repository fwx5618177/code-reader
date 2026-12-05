import { lookup } from 'node:dns';
import { get } from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import { addAbortSignal } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';

const MAX_RESOURCE_BYTES = 8 * 1024 * 1024;
const MAX_CONCURRENT = 24;
const MAX_REDIRECTS = 4;
let pending = 0;

function publicIPv4(address: string): boolean {
  const [first, second, third] = address.split('.').map(Number);
  return first !== undefined && second !== undefined && third !== undefined &&
    first > 0 && first < 224 && first !== 10 && first !== 127 &&
    !(first === 100 && second >= 64 && second <= 127) &&
    !(first === 169 && second === 254) && !(first === 172 && second >= 16 && second <= 31) &&
    !(first === 192 && (second === 168 || second === 0 && (third === 0 || third === 2) || second === 88 && third === 99)) &&
    !(first === 198 && (second === 18 || second === 19 || second === 51 && third === 100)) &&
    !(first === 203 && second === 0 && third === 113);
}

// 限制到公网地址，TLS 继续验证用户配置的服务域名。
const mapLookup: LookupFunction = (hostname, _options, done) => {
  lookup(hostname, { family: 4 }, (error, address) => {
    if (error || !publicIPv4(address)) done(error ?? new Error('底图地址必须指向公网'), '', 4);
    else done(null, address, 4);
  });
};

function mapUrl(input: string): URL {
  const url = new URL(input);
  const hostname = url.hostname.replace(/\.$/u, '');
  if (url.protocol !== 'https:' || url.username || url.password || url.port ||
      !hostname.includes('.') || isIP(hostname) || /\.(?:localhost|local|internal|lan|home|test|invalid)$/iu.test(hostname)) {
    throw new Error('底图仅支持公网 HTTPS 地址');
  }
  return url;
}

interface MapResource {
  url: string;
  data: ArrayBuffer;
  cacheControl?: string;
  expires?: string;
}

async function requestMapResource(url: URL, signal: AbortSignal, redirects: number): Promise<MapResource> {
  const response = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
    const request = get(url, { lookup: mapLookup, family: 4, signal,
      headers: { 'Accept-Encoding': 'gzip, deflate, br' } }, resolve);
    request.once('error', reject);
  });
  const status = response.statusCode ?? 0;
  const { location, 'content-encoding': encoding, 'cache-control': cacheControl, expires } = response.headers;
  if ([301, 302, 303, 307, 308].includes(status) && location && redirects < MAX_REDIRECTS) {
    response.destroy();
    return requestMapResource(mapUrl(new URL(location, url).href), signal, redirects + 1);
  }
  if (status < 200 || status >= 300 || Number(response.headers['content-length']) > MAX_RESOURCE_BYTES) {
    response.destroy();
    throw new Error(`无法读取地图资源（HTTP ${status}）`);
  }
  const decoder = encoding === 'gzip' ? createGunzip() : encoding === 'br' ? createBrotliDecompress()
    : encoding === 'deflate' ? createInflate() : undefined;
  const body = decoder ? response.pipe(decoder) : response;
  if (decoder) response.once('error', (error) => decoder.destroy(error));
  addAbortSignal(signal, body);
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for await (const chunk of body as AsyncIterable<Buffer>) {
      length += chunk.length;
      if (length > MAX_RESOURCE_BYTES) throw new Error('地图资源超过大小限制');
      chunks.push(chunk);
    }
  } finally {
    response.destroy();
  }
  const data = new ArrayBuffer(length);
  new Uint8Array(data).set(Buffer.concat(chunks, length));
  return { data, url: url.href, cacheControl, expires };
}

export async function fetchMapResource(input: unknown): Promise<MapResource> {
  if (typeof input !== 'string' || input.length > 8192) throw new Error('地图资源地址无效');
  if (pending >= MAX_CONCURRENT) throw new Error('地图资源请求过多');
  const url = mapUrl(input);
  pending++;
  try { return await requestMapResource(url, AbortSignal.timeout(15_000), 0); }
  finally { pending--; }
}
