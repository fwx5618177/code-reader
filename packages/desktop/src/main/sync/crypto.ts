// ================================
// 同步文件夹的可选加密：口令经 scrypt 派生 256 位密钥，每个文件用 AES-256-GCM 单独加密
// 加密文件格式：魔数 "CRS1" + 12 字节随机 IV + 16 字节认证标签 + 密文；
// sync.json 中保存盐、scrypt 参数与一段已知明文的密文（用于校验口令是否正确）
// ================================

import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'crypto';
import {
  AUTH_TAG_OFFSET, ENCRYPTION_HEADER_BYTES, ENCRYPTION_IV_BYTES, ENCRYPTION_MAGIC, ENCRYPTION_TAG_BYTES,
  PASSPHRASE_CHECK, type EncryptionInfo, type KdfParams,
} from '@code-reader/vault-sync/protocol';

const MAGIC = Buffer.from(ENCRYPTION_MAGIC);

/** 默认 scrypt 参数（N=2^15，约需 32 MB 内存） */
export function newKdfParams(): KdfParams {
  return { algorithm: 'scrypt', salt: randomBytes(16).toString('base64'), N: 1 << 15, r: 8, p: 1 };
}

export function deriveKey(passphrase: string, kdf: KdfParams): Buffer {
  if (kdf.algorithm !== 'scrypt') throw new Error('不支持的密钥派生算法');
  return scryptSync(passphrase.normalize('NFKC'), Buffer.from(kdf.salt, 'base64'), 32, {
    N: kdf.N,
    r: kdf.r,
    p: kdf.p,
    maxmem: 128 * kdf.N * kdf.r * 2,
  });
}

export function startEncryption(key: Buffer) {
  const iv = randomBytes(ENCRYPTION_IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  return { cipher, header: Buffer.concat([MAGIC, iv, Buffer.alloc(ENCRYPTION_TAG_BYTES)]) };
}

export function encrypt(data: Buffer, key: Buffer): Buffer {
  const { cipher, header } = startEncryption(key);
  const ciphertext = Buffer.concat([cipher.update(data), cipher.final()]);
  cipher.getAuthTag().copy(header, AUTH_TAG_OFFSET);
  return Buffer.concat([header, ciphertext]);
}

export function startDecryption(header: Buffer, key: Buffer) {
  if (header.length !== ENCRYPTION_HEADER_BYTES || !header.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new Error('不是加密的同步文件');
  }
  const iv = header.subarray(MAGIC.length, AUTH_TAG_OFFSET);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(header.subarray(AUTH_TAG_OFFSET));
  return decipher;
}

export function decrypt(data: Buffer, key: Buffer): Buffer {
  const decipher = startDecryption(data.subarray(0, ENCRYPTION_HEADER_BYTES), key);
  try {
    return Buffer.concat([decipher.update(data.subarray(ENCRYPTION_HEADER_BYTES)), decipher.final()]);
  } catch {
    throw new Error('解密失败：口令错误或文件已损坏');
  }
}

/** 为新的同步文件夹生成加密信息 */
export function createEncryptionInfo(passphrase: string): { info: EncryptionInfo; key: Buffer } {
  const kdf = newKdfParams();
  const key = deriveKey(passphrase, kdf);
  return { info: { kdf, check: encrypt(Buffer.from(PASSPHRASE_CHECK), key).toString('base64') }, key };
}

/** 校验口令并返回密钥；口令错误时抛出 */
export function unlock(passphrase: string, info: EncryptionInfo): Buffer {
  const key = deriveKey(passphrase, info.kdf);
  let plain: Buffer;
  try {
    plain = decrypt(Buffer.from(info.check, 'base64'), key);
  } catch {
    throw new Error('同步口令错误');
  }
  if (plain.toString() !== PASSPHRASE_CHECK) throw new Error('同步口令错误');
  return key;
}

/** 早期桌面版在连接时去掉首尾空白。先匹配完整口令，再尝试旧行为。 */
export function unlockWithLegacyWhitespace(input: string, info: EncryptionInfo): { key: Buffer; passphrase: string } {
  try { return { key: unlock(input, info), passphrase: input }; }
  catch (error) {
    const passphrase = input.trim();
    if (!passphrase || passphrase === input) throw error;
    return { key: unlock(passphrase, info), passphrase };
  }
}
