import { createCipheriv, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createEncryptionInfo, decrypt, encrypt, unlock, unlockWithLegacyWhitespace } from '../../../desktop/src/main/sync/crypto';
import { createVaultEncryption, openEncryptedStream, sealStream, unlockVault } from '@code-reader/vault-sync/crypto';

async function* chunks(data: Uint8Array, size: number): AsyncGenerator<Uint8Array> {
  for (let offset = 0; offset < data.length; offset += size) yield data.subarray(offset, offset + size);
}

async function collect(stream: AsyncIterable<Uint8Array>): Promise<Buffer> {
  const output: Uint8Array[] = [];
  for await (const piece of stream) output.push(piece);
  return Buffer.concat(output);
}

describe('移动端加密与桌面文件夹协议互通', () => {
  it('桌面可解锁手机创建的同步目录并验证分块写入', async () => {
    const passphrase = '  同步－互通  ';
    const { info, key } = await createVaultEncryption(passphrase);
    const { key: desktopKey, passphrase: accepted } = unlockWithLegacyWhitespace(passphrase, info);
    expect(accepted).toBe(passphrase);
    expect(() => unlock(passphrase.trim(), info)).toThrow('同步口令错误');
    const input = randomBytes(513 * 1024 + 5);
    const output = Buffer.alloc(input.length + 32);

    await sealStream(key, chunks(input, 67_337), async (bytes, offset) => { output.set(bytes, offset); });

    expect(Buffer.compare(decrypt(output, desktopKey), input)).toBe(0);
  });

  it('桌面仍接受早期版本保存过的去空白口令', () => {
    const { info, key } = createEncryptionInfo('旧口令');
    expect(unlockWithLegacyWhitespace(' 旧口令 ', info)).toEqual({ key, passphrase: '旧口令' });
  });

  it('手机拒绝错误口令和损坏密文，能按任意分块读取桌面文件', async () => {
    const password = '中文 ＡＢＣ';
    const { info, key } = createEncryptionInfo(password);
    await expect(unlockVault('另一个口令', info)).rejects.toThrow('同步口令错误');
    const mobileKey = await unlockVault(password, info);
    const input = randomBytes(256 * 1024 + 7);
    const ciphertext = encrypt(input, key);
    const read = () => collect(openEncryptedStream(mobileKey, ciphertext.subarray(0, 32), chunks(ciphertext.subarray(32), 58_731)));
    expect(Buffer.compare(await read(), input)).toBe(0);

    ciphertext[ciphertext.length - 1] = ciphertext[ciphertext.length - 1]! ^ 1;
    await expect(read()).rejects.toThrow('同步文件解密校验失败');
  });

  it('空文件的认证标签也会验证', async () => {
    const key = randomBytes(32);
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.final();
    const header = Buffer.concat([Buffer.from('CRS1'), iv, cipher.getAuthTag()]);
    expect((await collect(openEncryptedStream(key, header, chunks(Buffer.alloc(0), 4)))).length).toBe(0);
    header[16] = header[16]! ^ 1;
    await expect(collect(openEncryptedStream(key, header, chunks(Buffer.alloc(0), 4)))).rejects.toThrow('同步文件解密校验失败');
  });
});
