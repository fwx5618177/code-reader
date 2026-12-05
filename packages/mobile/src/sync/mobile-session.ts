import { Capacitor } from '@capacitor/core';
import { makeSha256 } from '@code-reader/vault-sync/bytes';
import type { BookmarkTransport } from '@code-reader/vault-sync/bookmark-sync';
import { managedVaultConnection, SyncHubClient } from '@code-reader/vault-sync/hub';
import { runVaultSync } from '@code-reader/vault-sync/engine';
import { parseHistoryQuery, previewVaultHistory, restoreVaultHistory, type HistoryQuery, type HistoryTicket } from '@code-reader/vault-sync/history';
import { VaultObjectExchange, type ExchangeIO } from '@code-reader/vault-sync/exchange';
import { HttpExchangeIO, normalizeRelayEndpoint } from '@code-reader/vault-sync/http';
import { encryptionIdentity, type SyncFolderInfo } from '@code-reader/vault-sync/protocol';
import type { VaultSyncScope } from '@code-reader/vault-sync/scope';
import { createUuid } from '../uuid';
import { MobileOriginalFiles, mobileSyncFiles } from './mobile-files';
import { MobileVaultState } from './mobile-state';

export function inspectSyncFolder(vault: string): Promise<SyncFolderInfo | null> {
  return VaultObjectExchange.inspect(mobileSyncFiles(vault, 'exchange'));
}

export function connectSyncFolder(vault: string, passphrase: string, expectedId: string | null) {
  return connect(vault, mobileSyncFiles(vault, 'exchange'), passphrase, expectedId);
}

export async function connectSyncRelay(vault: string, input: string, token: string, passphrase: string,
  previous?: { endpoint: string; remoteId: string }) {
  if (!token.trim() || !passphrase.trim()) throw new Error('请输入访问令牌和同步口令');
  const endpoint = normalizeRelayEndpoint(input);
  const exchange = new HttpExchangeIO(endpoint, token.trim());
  const expectedId = previous?.endpoint === endpoint ? previous.remoteId : (await VaultObjectExchange.inspect(exchange))?.id ?? null;
  const session = await connect(vault, exchange, passphrase, expectedId, true);
  const binding = managedVaultConnection(endpoint);
  const client = binding ? new SyncHubClient(binding.endpoint, { signal: session.signal }) : null;
  const bookmarkTransport: BookmarkTransport | null = binding && client ? {
    read: async () => ({ ...binding, ...await client.readBookmarks(token.trim(), binding.vaultId) }),
    write: async (expected, revision, payload) => {
      if (expected.endpoint !== binding.endpoint || expected.vaultId !== binding.vaultId) throw new Error('书签同步连接已变化');
      return client.saveBookmarks(token.trim(), binding.vaultId, expected.account, revision, payload);
    },
  } : null;
  return { ...session, endpoint, bookmarkTransport };
}

async function connect(vault: string, exchange: ExchangeIO, passphrase: string,
  expectedId: string | null, requireEncryption = false) {
  const { folder, info } = await VaultObjectExchange.connect(exchange, passphrase, expectedId, { requireEncryption });
  const encryption = encryptionIdentity(info.encryption);
  let store: MobileVaultState;
  try { store = await MobileVaultState.open(vault, info.id, encryption); }
  catch (error) { folder.lock(); throw error; }

  const deviceName = Capacitor.getPlatform() === 'ios' ? 'iPhone／iPad' : 'Android';
  const files = new MobileOriginalFiles(mobileSyncFiles(vault, 'vault'));
  const lifetime = new AbortController();
  let locked = false;
  const requireUnlocked = () => {
    if (locked) throw new Error('同步已暂停，请重新连接');
  };
  async function checkTarget() {
    requireUnlocked();
    const current = await VaultObjectExchange.inspect(exchange);
    requireUnlocked();
    if (current?.id !== info.id || encryptionIdentity(current.encryption) !== encryption) {
      throw new Error('同步目标身份已变化，请重新连接');
    }
  }
  const context = JSON.stringify([vault, info.id]);
  const historySource = (scope?: VaultSyncScope) => ({
    context, folder, files, scope, version: (id: string) => store.version(id), localFile: (path: string) => store.localFile(path),
  });
  return {
    id: info.id, encrypted: info.encryption !== null, bookmarkTransport: null, signal: lifetime.signal,
    lock: () => {
      locked = true;
      lifetime.abort();
      folder.lock();
    },
    async run(scope?: VaultSyncScope) {
      await checkTarget();
      return runVaultSync({ files, folder, store, scope, deviceId: store.deviceId, deviceName, sha256: makeSha256, uuid: createUuid,
        prepareLocal: () => store.recognizeRestores(vault) });
    },
    async listHistory(query: HistoryQuery) {
      requireUnlocked();
      return store.history(parseHistoryQuery(query));
    },
    async previewHistory(id: string, scope?: VaultSyncScope) {
      await checkTarget();
      return previewVaultHistory(historySource(scope), id);
    },
    async restoreHistory(ticket: HistoryTicket, scope?: VaultSyncScope) {
      await checkTarget();
      return restoreVaultHistory(historySource(scope), ticket);
    },
  };
}

export type MobileSyncSession = Awaited<ReturnType<typeof connectSyncFolder> | ReturnType<typeof connectSyncRelay>>;
