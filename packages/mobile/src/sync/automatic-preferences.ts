import { AutomaticPreferenceSync, type AutomaticPreferenceBinding } from '@code-reader/vault-sync/preference-auto';
import { SyncHubClient } from '@code-reader/vault-sync/hub';
import { loadAppearance, saveAppearance } from '../appearance';
import { mobileVault } from '../native-vault';

const scope = { folderId: 'account-profile', transport: 'preferences' } as const;
const target = (binding: AutomaticPreferenceBinding) => ({ ...scope, remoteId: binding.deviceId, endpoint: binding.endpoint });

export const automaticPreferences = new AutomaticPreferenceSync({
  foregroundOnly: true,
  capture: () => ({ appearance: loadAppearance() }),
  apply: ({ appearance }) => { if (appearance) saveAppearance(appearance); },
  credentials: async (binding) => {
    const { credentials } = await mobileVault.readSyncCredentials(target(binding));
    return credentials?.token ? { token: credentials.token, passphrase: credentials.passphrase } : null;
  },
  saveCredentials: (binding, secret) => mobileVault.saveSyncCredentials({ ...target(binding), ...secret }),
  clearCredentials: () => mobileVault.clearSyncCredentials(scope),
  issue: (endpoint, session) => new SyncHubClient(endpoint).issuePreferenceDevice(session),
  revoke: (endpoint, token) => new SyncHubClient(endpoint).revokePreferenceDevice(token),
  read: (endpoint, token) => new SyncHubClient(endpoint).readPreferences(token),
  write: (endpoint, token, revision, payload) => new SyncHubClient(endpoint).savePreferences(token, revision, payload),
});
