import 'node-forge/lib/aes.js';
import forge from 'node-forge/lib/forge.js';
import { scryptAsync } from '@noble/hashes/scrypt.js';
import {
  AUTH_TAG_OFFSET, ENCRYPTION_HEADER_BYTES, ENCRYPTION_IV_BYTES, ENCRYPTION_MAGIC, ENCRYPTION_TAG_BYTES,
  PASSPHRASE_CHECK, type EncryptionInfo, type KdfParams,
} from './protocol.js';
import { base64, fromBinary, oneChunk, toBinary, unbase64 } from './bytes.js';
import type { WriteAt } from './exchange-io.js';

export type SyncRandom = (size: number) => Uint8Array;
export const systemRandom: SyncRandom = (size) => crypto.getRandomValues(new Uint8Array(size));

export async function sealStream(key: Uint8Array, plain: AsyncIterable<Uint8Array>, write: WriteAt,
  random: SyncRandom = systemRandom): Promise<void> {
  const header = new Uint8Array(ENCRYPTION_HEADER_BYTES);
  const iv = random(ENCRYPTION_IV_BYTES);
  header.set(fromBinary(ENCRYPTION_MAGIC));
  header.set(iv, ENCRYPTION_MAGIC.length);
  const cipher = forge.cipher.createCipher('AES-GCM', toBinary(key));
  cipher.start({ iv: toBinary(iv), tagLength: ENCRYPTION_TAG_BYTES * 8 });
  await write(header, 0);
  let offset = header.length;
  for await (const chunk of plain) {
    cipher.update(forge.util.createBuffer(toBinary(chunk)));
    const encoded = fromBinary(cipher.output.getBytes());
    if (encoded.length) await write(encoded, offset);
    offset += encoded.length;
  }
  if (!cipher.finish()) throw new Error('同步文件加密失败');
  const tail = fromBinary(cipher.output.getBytes());
  if (tail.length) await write(tail, offset);
  await write(fromBinary(cipher.mode.tag.getBytes()), AUTH_TAG_OFFSET);
}

/** 明文流只用于私有暂存，调用方必须等认证通过后才发布文件。 */
export async function* openEncryptedStream(key: Uint8Array, header: Uint8Array, cipher: AsyncIterable<Uint8Array>):
AsyncGenerator<Uint8Array> {
  if (header.length !== ENCRYPTION_HEADER_BYTES || toBinary(header.subarray(0, ENCRYPTION_MAGIC.length)) !== ENCRYPTION_MAGIC) {
    throw new Error('不是加密的同步文件');
  }
  const decipher = forge.cipher.createDecipher('AES-GCM', toBinary(key));
  decipher.start({
    iv: toBinary(header.subarray(ENCRYPTION_MAGIC.length, AUTH_TAG_OFFSET)),
    tag: forge.util.createBuffer(toBinary(header.subarray(AUTH_TAG_OFFSET))),
    tagLength: ENCRYPTION_TAG_BYTES * 8,
  });
  for await (const chunk of cipher) {
    decipher.update(forge.util.createBuffer(toBinary(chunk)));
    const decoded = fromBinary(decipher.output.getBytes());
    if (decoded.length) yield decoded;
  }
  if (!decipher.finish()) throw new Error('同步文件解密校验失败');
  const tail = fromBinary(decipher.output.getBytes());
  if (tail.length) yield tail;
}

export async function deriveSyncKey(passphrase: string, kdf: KdfParams): Promise<Uint8Array> {
  // 同步目录提供 KDF 参数。先校验资源范围，再开始派生。
  if (kdf?.algorithm !== 'scrypt' || typeof kdf.salt !== 'string' || kdf.salt.length > 120 ||
      !Number.isSafeInteger(kdf.N) || kdf.N < (1 << 15) || kdf.N > (1 << 17) || (kdf.N & (kdf.N - 1)) !== 0 ||
      !Number.isSafeInteger(kdf.r) || kdf.r < 8 || kdf.N * kdf.r > (1 << 20) ||
      !Number.isSafeInteger(kdf.p) || kdf.p < 1 || kdf.p > 4) throw new Error('同步目录的加密参数无效');
  const salt = unbase64(kdf.salt);
  if (salt.length < 16) throw new Error('同步目录的加密参数无效');
  return scryptAsync(passphrase.normalize('NFKC'), salt, {
    N: kdf.N, r: kdf.r, p: kdf.p, dkLen: 32, maxmem: 128 * (1 << 20) + 64 * 1024,
  });
}

export async function createVaultEncryption(passphrase: string, random: SyncRandom = systemRandom): Promise<{ info: EncryptionInfo; key: Uint8Array }> {
  const kdf: KdfParams = {
    algorithm: 'scrypt', salt: base64(random(16)), N: 1 << 15, r: 8, p: 1,
  };
  const key = await deriveSyncKey(passphrase, kdf);
  const check = new Uint8Array(ENCRYPTION_HEADER_BYTES + PASSPHRASE_CHECK.length);
  await sealStream(key, oneChunk(fromBinary(PASSPHRASE_CHECK)), async (bytes, offset) => { check.set(bytes, offset); }, random);
  return { info: { kdf, check: base64(check) }, key };
}

export async function unlockVault(passphrase: string, info: EncryptionInfo): Promise<Uint8Array> {
  const key = await deriveSyncKey(passphrase, info.kdf);
  try {
    if (typeof info.check !== 'string' || info.check.length > 128) throw new Error('同步口令校验记录无效');
    const sealed = unbase64(info.check);
    let text = '';
    for await (const bytes of openEncryptedStream(key, sealed.subarray(0, ENCRYPTION_HEADER_BYTES),
      oneChunk(sealed.subarray(ENCRYPTION_HEADER_BYTES)))) text += toBinary(bytes);
    if (text !== PASSPHRASE_CHECK) throw new Error('同步口令校验记录无效');
    return key;
  } catch {
    key.fill(0);
    throw new Error('同步口令错误');
  }
}
