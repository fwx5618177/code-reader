package com.codereader.mobile;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;
import static org.junit.Assume.assumeTrue;

import android.content.Context;
import android.net.Uri;
import android.provider.DocumentsContract;
import androidx.test.core.app.ActivityScenario;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import com.codereader.mobile.VaultSyncCredentialFields.Binding;
import com.codereader.mobile.VaultSyncCredentialFields.Scope;
import com.getcapacitor.JSObject;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginHandle;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public class VaultSyncCredentialsTest {
    private static final String REMOTE = "de305d54-75b4-431b-adb2-eb6b9e546014";
    private static final String OTHER = "c80ef495-23d0-4a31-ac96-ea551c608580";
    private static final String ENDPOINT = "https://relay.example/vault";
    private static final String TOKEN = "synthetic-credential-token-for-instrumentation";
    private static final String PASSPHRASE = " synthetic android credential passphrase ";

    @Test
    public void sealsTheRecordWithAUniqueNonexportableKeyAndAuthenticatesItsScope() throws Exception {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        var store = new VaultSyncCredentials(context);
        Scope first = new Scope(UUID.randomUUID().toString(), "relay");
        Scope second = new Scope(UUID.randomUUID().toString(), "relay");
        Binding firstBinding = new Binding(first, REMOTE, ENDPOINT);
        Binding secondBinding = new Binding(second, REMOTE, ENDPOINT);
        try {
            Set<File> before = records(context);
            store.save(firstBinding, VaultSyncCredentialFields.credentials(first, PASSPHRASE, TOKEN));
            File firstRecord = addedRecord(context, before);
            byte[] encrypted = read(firstRecord);
            String bytes = new String(encrypted, StandardCharsets.ISO_8859_1);
            assertFalse(bytes.contains(PASSPHRASE));
            assertFalse(bytes.contains(TOKEN));
            assertFalse(bytes.contains(ENDPOINT));
            KeyStore keyStore = KeyStore.getInstance("AndroidKeyStore");
            keyStore.load(null);
            var key = keyStore.getKey(firstRecord.getName().replaceFirst("\\.bin$", ""), null);
            assertNotNull(key);
            assertNull(key.getEncoded());
            store.save(firstBinding, VaultSyncCredentialFields.credentials(first, PASSPHRASE, TOKEN));
            assertFalse(Arrays.equals(encrypted, read(firstRecord)));

            before = records(context);
            store.save(secondBinding, VaultSyncCredentialFields.credentials(second, "another synthetic passphrase", TOKEN));
            File secondRecord = addedRecord(context, before);
            try (var output = new FileOutputStream(secondRecord)) {
                output.write(encrypted);
            }
            assertThrows(IOException.class, () -> store.read(secondBinding));
            assertEquals(PASSPHRASE, new VaultSyncCredentials(context).read(firstBinding).passphrase());
        } finally {
            store.clear(first);
            store.clear(second);
        }
    }

    @Test
    public void restoresThroughRecreatedActivityAndRejectsOtherVaultsAndRevokedGrants() throws Exception {
        String qaTree = InstrumentationRegistry.getArguments().getString("qaTree");
        assumeTrue("本用例要求先在 App 中选择 QA 文件夹。", qaTree != null);
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        var preferences = context.getSharedPreferences("mobile-vault", Context.MODE_PRIVATE);
        assertEquals(qaTree, preferences.getString(VaultFolderIdentity.TREE, null));
        String previousId = preferences.getString(VaultFolderIdentity.FOLDER_ID, null);
        String temporaryId = UUID.randomUUID().toString();
        assertTrue(preferences.edit().putString(VaultFolderIdentity.FOLDER_ID, temporaryId).commit());
        var store = new VaultSyncCredentials(context);

        try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
            PluginHandle handle = handle(scenario);
            JSObject relay = args(temporaryId, "relay").put("remoteId", REMOTE).put("endpoint", ENDPOINT);
            JSObject folder = args(temporaryId, "folder").put("remoteId", REMOTE);
            assertTrue(call(handle, "readSyncCredentials", relay).isNull("credentials"));
            call(handle, "saveSyncCredentials", relay.put("passphrase", PASSPHRASE).put("token", TOKEN));
            call(handle, "saveSyncCredentials", folder.put("passphrase", "synthetic folder passphrase"));
            relay = args(temporaryId, "relay").put("remoteId", REMOTE).put("endpoint", ENDPOINT);
            folder = args(temporaryId, "folder").put("remoteId", REMOTE);

            scenario.recreate();
            PluginHandle recreated = handle(scenario);
            JSONObject credentials = call(recreated, "readSyncCredentials", relay).getJSONObject("credentials");
            assertEquals(PASSPHRASE, credentials.getString("passphrase"));
            assertEquals(TOKEN, credentials.getString("token"));
            JSONObject folderValue = call(recreated, "readSyncCredentials", folder).getJSONObject("credentials");
            assertEquals("synthetic folder passphrase", folderValue.getString("passphrase"));
            assertFalse(folderValue.has("token"));
            assertTrue(call(recreated, "readSyncCredentials",
                args(temporaryId, "relay").put("remoteId", OTHER).put("endpoint", ENDPOINT)).isNull("credentials"));
            assertTrue(call(recreated, "readSyncCredentials",
                args(temporaryId, "relay").put("remoteId", REMOTE).put("endpoint", ENDPOINT + "-other")).isNull("credentials"));
            assertThrows(ExecutionException.class, () -> call(recreated, "clearSyncCredentials", args(previousId, "relay")));

            Uri selected = Uri.parse(qaTree);
            Uri ungranted = DocumentsContract.buildTreeDocumentUri(selected.getAuthority(),
                DocumentsContract.getTreeDocumentId(selected) + "-" + UUID.randomUUID());
            assertTrue(preferences.edit().putString(VaultFolderIdentity.TREE, ungranted.toString()).commit());
            JSObject relayInput = relay;
            assertThrows(ExecutionException.class, () -> call(recreated, "readSyncCredentials", relayInput));
            assertTrue(preferences.edit().putString(VaultFolderIdentity.TREE, qaTree).commit());

            call(recreated, "clearSyncCredentials", args(temporaryId, "relay"));
            call(recreated, "clearSyncCredentials", args(temporaryId, "relay"));
            assertTrue(call(recreated, "readSyncCredentials", relay).isNull("credentials"));
            assertFalse(call(recreated, "readSyncCredentials", folder).isNull("credentials"));
        } finally {
            preferences.edit().putString(VaultFolderIdentity.TREE, qaTree).putString(VaultFolderIdentity.FOLDER_ID, previousId).commit();
            store.clear(new Scope(temporaryId, "relay"));
            store.clear(new Scope(temporaryId, "folder"));
        }
    }

    private static PluginHandle handle(ActivityScenario<MainActivity> scenario) {
        AtomicReference<PluginHandle> handle = new AtomicReference<>();
        scenario.onActivity(activity -> {
            assertFalse(activity.getBridge().getConfig().isLoggingEnabled());
            handle.set(activity.getBridge().getPlugin("MobileVault"));
        });
        assertNotNull(handle.get());
        return handle.get();
    }

    private static JSObject args(String id, String transport) {
        return new JSObject().put("folderId", id).put("transport", transport);
    }

    private static JSObject call(PluginHandle handle, String method, JSObject params) throws Exception {
        CompletableFuture<JSObject> reply = new CompletableFuture<>();
        handle.invoke(method, new PluginCall(null, "MobileVault", "qa", method, params) {
            @Override
            public void resolve(JSObject value) {
                reply.complete(value);
            }

            @Override
            public void reject(String message, String code, Exception error, JSObject data) {
                reply.completeExceptionally(new AssertionError(message, error));
            }
        });
        return reply.get(10, TimeUnit.SECONDS);
    }

    private static Set<File> records(Context context) {
        File[] files = context.getNoBackupFilesDir().listFiles((dir, name) -> name.startsWith("code-reader-sync-credentials-v1-") && name.endsWith(".bin"));
        assertNotNull(files);
        return new HashSet<>(Arrays.asList(files));
    }

    private static File addedRecord(Context context, Set<File> previous) {
        Set<File> current = records(context);
        current.removeAll(previous);
        assertEquals(1, current.size());
        return current.iterator().next();
    }

    private static byte[] read(File file) throws IOException {
        try (var input = new FileInputStream(file); var output = new java.io.ByteArrayOutputStream()) {
            byte[] buffer = new byte[4096];
            int count;
            while ((count = input.read(buffer)) != -1) output.write(buffer, 0, count);
            return output.toByteArray();
        }
    }
}
