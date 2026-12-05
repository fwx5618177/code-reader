package com.codereader.mobile;

import static org.junit.Assert.assertEquals;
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
import com.getcapacitor.JSObject;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginHandle;
import java.io.ByteArrayInputStream;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.Test;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public class VaultObsidianDailyNotesSafTest {
    private static final String METHOD = "readObsidianDailyNotes";
    private static final String DIRECTORY = ".obsidian";
    private static final String CONFIG = "daily-notes.json";

    @Test
    public void readsOnlyTheSelectedTreeAndDistinguishesMissingInvalidAndValidConfig() throws Exception {
        String qaTree = InstrumentationRegistry.getArguments().getString("qaTree");
        assumeTrue("本用例需要明确授权的一次性 QA 文件夹。", qaTree != null);
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        var preferences = context.getSharedPreferences("mobile-vault", Context.MODE_PRIVATE);
        assertEquals(qaTree, preferences.getString(VaultFolderIdentity.TREE, null));
        String folderId = preferences.getString(VaultFolderIdentity.FOLDER_ID, null);
        assertNotNull(folderId);

        Uri selected = Uri.parse(qaTree);
        var resolver = context.getContentResolver();
        var tree = new VaultDocumentTree(resolver, selected);
        var root = tree.root();
        assertNull("QA 目录必须没有现有的 Obsidian 配置。", tree.child(root, DIRECTORY));

        try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
            AtomicReference<PluginHandle> bridge = new AtomicReference<>();
            scenario.onActivity(activity -> bridge.set(activity.getBridge().getPlugin("MobileVault")));
            assertNotNull(bridge.get());
            var request = new JSObject().put("folderId", folderId);
            var absent = call(bridge.get(), METHOD, request);
            assertTrue(absent.has("text") && absent.isNull("text"));
            assertThrows(ExecutionException.class,
                () -> call(bridge.get(), METHOD, new JSObject().put("folderId", "obsolete-qa-id")));

            var directory = tree.createDirectory(root, DIRECTORY);
            try {
                assertEquals("{}", call(bridge.get(), METHOD, request).getString("text"));

                var invalidDirectory = tree.createDirectory(directory, CONFIG);
                assertThrows(ExecutionException.class, () -> call(bridge.get(), METHOD, request));
                assertTrue(DocumentsContract.deleteDocument(resolver,
                    DocumentsContract.buildDocumentUriUsingTree(selected, invalidDirectory.id())));

                var config = tree.stage(directory, CONFIG);
                byte[] exact = new byte[64 * 1024];
                Arrays.fill(exact, (byte) ' ');
                exact[0] = '{';
                exact[1] = '}';
                tree.write(config, new ByteArrayInputStream(exact));
                assertEquals(exact.length, call(bridge.get(), METHOD, request).getString("text").length());

                tree.write(config, new ByteArrayInputStream(Arrays.copyOf(exact, exact.length + 1)));
                assertThrows(ExecutionException.class, () -> call(bridge.get(), METHOD, request));
                tree.write(config, new ByteArrayInputStream(new byte[] {(byte) 0xc3, 0x28}));
                assertThrows(ExecutionException.class, () -> call(bridge.get(), METHOD, request));

                String original = "\uFEFF{\r\n  \"folder\": \"日记/随笔\"\r\n}";
                byte[] bytes = original.getBytes(StandardCharsets.UTF_8);
                tree.write(config, new ByteArrayInputStream(bytes));
                assertEquals(original, call(bridge.get(), METHOD,
                    new JSObject().put("folderId", folderId).put("path", "another-file.json")).getString("text"));
                assertEquals(VaultText.revision(bytes), tree.revision(config));
                assertThrows(ExecutionException.class, () -> call(bridge.get(), "read",
                    new JSObject().put("folderId", folderId).put("path", DIRECTORY + "/" + CONFIG)));
            } finally {
                assertTrue(DocumentsContract.deleteDocument(resolver,
                    DocumentsContract.buildDocumentUriUsingTree(selected, directory.id())));
            }
        }
    }

    private static JSObject call(PluginHandle bridge, String method, JSObject params) throws Exception {
        CompletableFuture<JSObject> reply = new CompletableFuture<>();
        bridge.invoke(method, new PluginCall(null, "MobileVault", "qa", method, params) {
            @Override
            public void resolve(JSObject data) {
                reply.complete(data);
            }

            @Override
            public void reject(String message, String code, Exception error, JSObject data) {
                reply.completeExceptionally(new AssertionError(message, error));
            }
        });
        return reply.get(10, TimeUnit.SECONDS);
    }
}
