import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { UUID } from './access.mjs';

export const MAX_PUBLISHERS = 32;
const TOKEN = /^crpub_[A-Za-z0-9_-]{43}$/u;
const SHA256 = /^[a-f0-9]{64}$/u;

export function isPublisherToken(value) {
  return typeof value === 'string' && value.length === 49 && TOKEN.test(value);
}

export function publisherName(value) {
  if (typeof value !== 'string' || /[\u0000-\u001f\u007f]/u.test(value)) return undefined;
  const name = value.trim();
  return name.length > 0 && name.length <= 64 ? name : undefined;
}

export function createPublisher(name) {
  const token = `crpub_${randomBytes(32).toString('base64url')}`;
  const tokenHash = createHash('sha256').update(token).digest('hex');
  return { token, entry: { id: randomUUID(), name, tokenHash } };
}

export function restorePublishers(value) {
  if (!Array.isArray(value) || value.length > MAX_PUBLISHERS) throw new Error('Invalid site publisher registry');
  const names = new Set();
  const ids = new Set();
  const hashes = new Set();
  return value.map((item) => {
    const { id, name, tokenHash } = item ?? {};
    if (typeof id !== 'string' || id.length !== 36 || !UUID.test(id) || ids.has(id) ||
        typeof name !== 'string' || publisherName(name) !== name || names.has(name.toLowerCase()) ||
        typeof tokenHash !== 'string' || tokenHash.length !== 64 || !SHA256.test(tokenHash) || hashes.has(tokenHash)) {
      throw new Error('Invalid site publisher registry');
    }
    ids.add(id);
    names.add(name.toLowerCase());
    hashes.add(tokenHash);
    return { id, name, tokenHash };
  });
}

export function findPublisher(publishers, tokenHash) {
  let found;
  for (const entry of publishers) {
    if (timingSafeEqual(tokenHash, Buffer.from(entry.tokenHash, 'hex'))) found = entry.id;
  }
  return found;
}

export function publisherMetadata(publishers) {
  return { publishers: publishers.map(({ id, name }) => ({ id, name })) };
}
