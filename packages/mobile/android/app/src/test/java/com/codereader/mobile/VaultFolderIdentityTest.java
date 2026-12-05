package com.codereader.mobile;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotEquals;

import java.util.HashMap;
import java.util.Map;
import org.junit.Test;

public class VaultFolderIdentityTest {
    private static final String FIRST = "content://com.android.externalstorage.documents/tree/primary%3ADocuments%2FNotes";
    private static final String SECOND = "content://com.android.externalstorage.documents/tree/primary%3ADocuments%2FOther";

    @Test
    public void reusesIdWhenReselectingSameTree() {
        Map<String, String> preferences = new HashMap<>();
        String id = switchTo(FIRST, preferences);

        assertEquals(id, switchTo(FIRST, new HashMap<>(preferences)));
    }

    @Test
    public void preservesLegacyIdWhenSwitchingAwayWithoutExistingMapping() {
        Map<String, String> preferences = new HashMap<>();
        preferences.put("tree", FIRST);
        preferences.put("folderId", "legacy-vault-id");

        String second = switchTo(SECOND, preferences);
        assertNotEquals("legacy-vault-id", second);
        assertEquals("legacy-vault-id", switchTo(FIRST, preferences));
        assertEquals(second, switchTo(SECOND, preferences));
    }

    @Test
    public void preservesLegacyIdWhenReselectingActiveTreeBeforeFirstSwitch() {
        Map<String, String> preferences = new HashMap<>();
        preferences.put("tree", FIRST);
        preferences.put("folderId", "legacy-vault-id");

        assertEquals("legacy-vault-id", switchTo(FIRST, preferences));
    }

    private static String switchTo(String uri, Map<String, String> preferences) {
        VaultFolderIdentity.Update update = VaultFolderIdentity.select(uri, preferences::get);
        preferences.putAll(update.values());
        return update.id();
    }
}
