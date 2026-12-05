// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';

const storage = vi.hoisted(() => ({
  isEncryptionAvailable: vi.fn(), getSelectedStorageBackend: vi.fn(),
  encryptString: vi.fn(), decryptString: vi.fn(),
}));
vi.mock('electron', () => ({ safeStorage: storage }));

import { readNetworkCredentials, saveNetworkCredentials } from '../network-credentials';

const credentials = { token: 'test-token', passphrase: 'test-passphrase' };
const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
afterEach(() => { Object.defineProperty(process, 'platform', platform); });

describe('网络同步凭据', () => {
  it('Linux 无安全钥匙串时保留会话凭据，忽略 basic_text 或未知提供方', () => {
    Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
    storage.isEncryptionAvailable.mockReturnValue(true);
    for (const provider of ['basic_text', 'unknown']) {
      storage.getSelectedStorageBackend.mockReturnValue(provider);
      expect(saveNetworkCredentials(credentials)).toBeNull();
      expect(readNetworkCredentials('Y2lwaGVy')).toBeNull();
    }
    expect(storage.encryptString).not.toHaveBeenCalled();
    expect(storage.decryptString).not.toHaveBeenCalled();
  });

  it('只保存系统加密后的数据，无法解密或轮换钥匙串时重新输入', () => {
    Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
    storage.isEncryptionAvailable.mockReturnValue(true);
    storage.getSelectedStorageBackend.mockReturnValue('gnome_libsecret');
    storage.encryptString.mockReturnValue(Buffer.from('system-encrypted'));
    storage.decryptString.mockReturnValue(JSON.stringify(credentials));
    const saved = saveNetworkCredentials(credentials);
    expect(saved).toBe(Buffer.from('system-encrypted').toString('base64'));
    expect(readNetworkCredentials(saved)).toEqual(credentials);
    storage.decryptString.mockImplementation(() => { throw new Error('系统钥匙串不可用'); });
    expect(readNetworkCredentials(saved)).toBeNull();
    storage.encryptString.mockImplementation(() => { throw new Error('系统钥匙串不可用'); });
    expect(saveNetworkCredentials(credentials)).toBeNull();
  });
});
