import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import type { VaultDigest } from './engine.js';

export function fromBinary(input: string): Uint8Array {
  const bytes = new Uint8Array(input.length);
  for (let index = 0; index < input.length; index += 1) bytes[index] = input.charCodeAt(index);
  return bytes;
}

export function toBinary(input: Uint8Array): string {
  const blocks: string[] = [];
  for (let index = 0; index < input.length; index += 8192) {
    blocks.push(String.fromCharCode(...input.subarray(index, index + 8192)));
  }
  return blocks.join('');
}

export const unbase64 = (text: string): Uint8Array => fromBinary(atob(text));
export const base64 = (bytes: Uint8Array): string => btoa(toBinary(bytes));

export function makeSha256(): VaultDigest {
  const digest = sha256.create();
  return { update: (bytes) => { digest.update(bytes); }, hex: () => bytesToHex(digest.digest()) };
}

export async function* oneChunk(bytes: Uint8Array): AsyncGenerator<Uint8Array> {
  if (bytes.length) yield bytes;
}
