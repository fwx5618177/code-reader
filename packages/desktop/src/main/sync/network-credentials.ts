import { safeStorage } from 'electron';

export interface NetworkCredentials {
  token: string;
  passphrase: string;
}

function protectedStorageAvailable(): boolean {
  if (!safeStorage.isEncryptionAvailable()) return false;
  if (process.platform !== 'linux') return true;
  // Electron 在 Linux 上可能用固定密钥回退，此时凭据只能留在会话中。
  const backend = safeStorage.getSelectedStorageBackend();
  return backend === 'gnome_libsecret' || backend === 'kwallet' || backend === 'kwallet5' || backend === 'kwallet6';
}

export function saveNetworkCredentials(credentials: NetworkCredentials): string | null {
  try {
    return protectedStorageAvailable() ? safeStorage.encryptString(JSON.stringify(credentials)).toString('base64') : null;
  } catch {
    return null;
  }
}

export function readNetworkCredentials(value: string | null): NetworkCredentials | null {
  try {
    if (!value || !protectedStorageAvailable()) return null;
    const credentials = JSON.parse(safeStorage.decryptString(Buffer.from(value, 'base64'))) as Partial<NetworkCredentials> | null;
    return typeof credentials?.token === 'string' && credentials.token.trim() &&
      typeof credentials.passphrase === 'string' && credentials.passphrase.trim()
      ? { token: credentials.token, passphrase: credentials.passphrase } : null;
  } catch {
    return null;
  }
}
