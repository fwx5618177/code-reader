package com.codereader.mobile;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertThrows;

import com.codereader.mobile.VaultSyncCredentialFields.Binding;
import com.codereader.mobile.VaultSyncCredentialFields.Scope;
import org.junit.Test;

public class VaultSyncCredentialFieldsTest {
    private static final String REMOTE = "de305d54-75b4-431b-adb2-eb6b9e546014";
    private static final Scope FOLDER = new Scope("vault-a", "folder");
    private static final Scope RELAY = new Scope("vault-a", "relay");
    private static final String TOKEN = "012345678901234567890123456789ab";

    @Test
    public void separatesVaultAndTransportAndRequiresCanonicalRemoteIds() {
        assertNotEquals(FOLDER, RELAY);
        assertNotEquals(FOLDER, new Scope("vault-b", "folder"));
        assertThrows(IllegalArgumentException.class, () -> new Scope("vault-a", "other"));
        assertThrows(IllegalArgumentException.class, () -> new Binding(FOLDER, REMOTE.toUpperCase(java.util.Locale.ROOT), null));
        assertThrows(IllegalArgumentException.class, () -> new Binding(FOLDER, "1-1-1-1-1", null));
        assertThrows(IllegalArgumentException.class, () -> new Binding(FOLDER, REMOTE, "https://localhost"));
        assertThrows(IllegalArgumentException.class, () -> new Binding(RELAY, REMOTE, null));
    }

    @Test
    public void keepsTheExactNormalizedEndpointAndRejectsUnsafeForms() {
        String endpoint = "https://vault.example:8443/exchange/%E6%B5%8B";
        assertEquals(endpoint, new Binding(RELAY, REMOTE, endpoint).endpoint());
        assertEquals("http://[::1]:8787", new Binding(RELAY, REMOTE, "http://[::1]:8787").endpoint());
        for (String invalid : new String[] {
            "https://vault.example/", "https://VAULT.example", " https://vault.example",
            "https://vault.example:443", "https://user@vault.example", "http://vault.example",
            "https://localhost/../vault", "https://localhost/%2e%2e/vault", "https://localhost/#",
            "https://localhost?", "https://localhost:99999", "https://localhost/".repeat(300),
        }) {
            assertThrows(IllegalArgumentException.class, () -> new Binding(RELAY, REMOTE, invalid));
        }
    }

    @Test
    public void keepsAccountPreferencesInASeparateNetworkScope() {
        Scope preferences = new Scope(VaultSyncCredentialFields.PROFILE_SCOPE, "preferences");
        assertNotEquals(RELAY, preferences);
        assertThrows(IllegalArgumentException.class, () -> new Scope("vault-a", "preferences"));
        assertThrows(IllegalArgumentException.class, () -> new Binding(preferences, REMOTE, null));
        assertEquals("https://vault.example", new Binding(preferences, REMOTE, "https://vault.example").endpoint());
        assertEquals(TOKEN, VaultSyncCredentialFields.credentials(preferences, "偏好口令", TOKEN).token());
    }

    @Test
    public void validatesPassphrasesWithoutTrimmingAndAllowsTokensOnlyForRelay() {
        String passphrase = " 有空格的口令 ";
        assertEquals(passphrase, VaultSyncCredentialFields.credentials(RELAY, passphrase, TOKEN).passphrase());
        assertEquals(TOKEN, VaultSyncCredentialFields.credentials(RELAY, passphrase, TOKEN).token());
        assertThrows(IllegalArgumentException.class, () -> VaultSyncCredentialFields.credentials(FOLDER, "", null));
        assertThrows(IllegalArgumentException.class, () -> VaultSyncCredentialFields.credentials(FOLDER, passphrase, TOKEN));
        assertThrows(IllegalArgumentException.class, () -> VaultSyncCredentialFields.credentials(RELAY, passphrase, "short"));
        assertThrows(IllegalArgumentException.class, () -> VaultSyncCredentialFields.credentials(RELAY, passphrase, "中".repeat(32)));
        assertThrows(IllegalArgumentException.class, () -> VaultSyncCredentialFields.credentials(RELAY, passphrase, null));
        assertThrows(IllegalArgumentException.class, () -> VaultSyncCredentialFields.credentials(FOLDER, "中".repeat(6000), null));
    }
}
