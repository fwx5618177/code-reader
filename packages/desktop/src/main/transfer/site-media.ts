import type { FileHandle } from 'node:fs/promises';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const WEBM = Buffer.from([0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d]);
const AVIF_BRANDS = new Set(['avif', 'avis']);
const MP4_BRANDS = new Set(['isom', 'iso2', 'iso3', 'iso4', 'iso5', 'iso6', 'iso7', 'iso8', 'iso9',
  'mp41', 'mp42', 'avc1', 'dash', 'M4V ', 'M4A ', 'M4B ', 'F4V ', 'F4A ', '3gp4', '3gp5', 'MSNV']);

function label(bytes: Buffer, offset: number, length = 4): string {
  return bytes.toString('latin1', offset, offset + length);
}

function hasMediaBrand(bytes: Buffer, brands: ReadonlySet<string>): boolean {
  if (bytes.length < 16 || label(bytes, 4) !== 'ftyp') return false;
  const size = bytes.readUInt32BE(0);
  const header = size === 1 ? 16 : 8;
  if (bytes.length < header + 8) return false;
  const end = size === 1 ? bytes.readBigUInt64BE(8) : BigInt(size);
  if (end < header + 8) return false;
  if (brands.has(label(bytes, header))) return true;
  for (let offset = header + 8; offset + 4 <= bytes.length && BigInt(offset + 4) <= end; offset += 4) {
    if (brands.has(label(bytes, offset))) return true;
  }
  return false;
}

function isMpegAudio(bytes: Buffer): boolean {
  if (bytes.length < 4 || bytes[0] !== 0xff || (bytes[1]! & 0xe0) !== 0xe0) return false;
  const format = bytes[1]!;
  const rates = bytes[2]!;
  return (format & 0x18) !== 0x08 && (format & 0x06) === 0x02 &&
    (rates & 0xf0) !== 0xf0 && (rates & 0x0c) !== 0x0c;
}

async function isMp3(source: FileHandle, bytes: Buffer): Promise<boolean> {
  if (isMpegAudio(bytes)) return true;
  if (bytes.length < 10 || label(bytes, 0, 3) !== 'ID3' || ![2, 3, 4].includes(bytes[3]!) || bytes[4] === 0xff) return false;
  const sizeBytes = bytes.subarray(6, 10);
  if (sizeBytes.some((part) => part >= 128)) return false;
  const size = sizeBytes.reduce((total, part) => total * 128 + part, 0);
  const footer = bytes[3] === 4 && (bytes[5]! & 0x10) ? 10 : 0;
  const frame = Buffer.alloc(4);
  const { bytesRead } = await source.read(frame, 0, frame.length, 10 + size + footer);
  return bytesRead === frame.length && isMpegAudio(frame);
}

/** 用同一个已打开的文件描述符检查媒体签名，防止把普通网页作为内联媒体发布。 */
export async function matchesWebsiteMedia(extension: string, source: FileHandle): Promise<boolean> {
  const buffer = Buffer.alloc(4096);
  const { bytesRead } = await source.read(buffer, 0, buffer.length, 0);
  const bytes = buffer.subarray(0, bytesRead);
  switch (extension) {
    case '.png': return bytes.subarray(0, PNG.length).equals(PNG) && label(bytes, 12) === 'IHDR';
    case '.jpg':
    case '.jpeg': return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    case '.gif': return ['GIF87a', 'GIF89a'].includes(label(bytes, 0, 6));
    case '.webp': return label(bytes, 0) === 'RIFF' && label(bytes, 8) === 'WEBP' &&
      ['VP8 ', 'VP8L', 'VP8X'].includes(label(bytes, 12));
    case '.avif': return hasMediaBrand(bytes, AVIF_BRANDS);
    case '.bmp': return bytes.length >= 18 && label(bytes, 0, 2) === 'BM' &&
      [12, 40, 52, 56, 64, 108, 124].includes(bytes.readUInt32LE(14));
    case '.mp3': return isMp3(source, bytes);
    case '.wav': return ['RIFF', 'RF64', 'RIFX'].includes(label(bytes, 0)) && label(bytes, 8) === 'WAVE';
    case '.ogg':
    case '.ogv': return bytes.length >= 27 && label(bytes, 0) === 'OggS' && bytes[4] === 0;
    case '.m4a':
    case '.mp4': return hasMediaBrand(bytes, MP4_BRANDS);
    case '.flac': return label(bytes, 0) === 'fLaC';
    case '.webm': return bytes.length >= 5 && bytes.readUInt32BE(0) === 0x1a45dfa3 && bytes.includes(WEBM, 4);
    case '.pdf': return label(bytes, 0, 5) === '%PDF-';
    default: return false;
  }
}
