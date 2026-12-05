import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { UUID } from './access.mjs';
import { publisherName } from './publishers.mjs';

export const MAX_ACCOUNTS = 64;
const tokenPattern = /^cracct_[A-Za-z0-9_-]{43}$/u;
const sha256 = /^[a-f0-9]{64}$/u;

export const isAccountToken = (value) => typeof value === 'string' && tokenPattern.test(value);
export const accountMetadata = ({ id, name, tokenHash }) => ({ id, name, enabled: tokenHash !== null });
export const isAccountActor = (actor) => typeof actor?.accountId === 'string';

export function provisionAccount(name, id = randomUUID()) {
  const token = 'cracct_' + randomBytes(32).toString('base64url');
  const tokenHash = createHash('sha256').update(token).digest('hex');
  return { token, entry: { id, name, tokenHash } };
}

export function restoreAccounts(value) {
  if (!Array.isArray(value) || value.length > MAX_ACCOUNTS) throw new Error('Invalid site account registry');
  const accounts = new Map();
  const names = new Set();
  const hashes = new Set();
  for (const item of value) {
    const { id, name, tokenHash } = item ?? {};
    if (typeof id !== 'string' || !UUID.test(id) || accounts.has(id) || typeof name !== 'string' ||
        publisherName(name) !== name || names.has(name.toLowerCase()) ||
        tokenHash !== null && (typeof tokenHash !== 'string' || !sha256.test(tokenHash) || hashes.has(tokenHash))) {
      throw new Error('Invalid site account registry');
    }
    accounts.set(id, { id, name, tokenHash });
    names.add(name.toLowerCase());
    if (tokenHash) hashes.add(tokenHash);
  }
  return accounts;
}

export function matchAccountToken(accounts, hash) {
  let match;
  for (const entry of accounts.values()) {
    if (entry.tokenHash && timingSafeEqual(hash, Buffer.from(entry.tokenHash, 'hex'))) match = entry;
  }
  return match ? { accountId: match.id, tokenHash: hash.toString('hex') } : undefined;
}
