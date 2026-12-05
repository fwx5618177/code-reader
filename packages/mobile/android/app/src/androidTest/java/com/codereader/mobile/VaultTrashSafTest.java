package com.codereader.mobile;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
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
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public class VaultTrashSafTest {
    @Test
    public void archivedFileAndDirectoryRoundTripThroughTheRegisteredBridge() throws Exception {
        String qaTree = InstrumentationRegistry.getArguments().getString("qaTree");
        assumeTrue("本用例要求先在 App 中选择 QA 文件夹。", qaTree != null);
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        var preferences = context.getSharedPreferences("mobile-vault", Context.MODE_PRIVATE);
        assertEquals(qaTree, preferences.getString(VaultFolderIdentity.TREE, null));
        String folderId = preferences.getString(VaultFolderIdentity.FOLDER_ID, null);
        assertNotNull(folderId);
        var resolver = context.getContentResolver();
        Uri selected = Uri.parse(qaTree);
        String rootId = DocumentsContract.getTreeDocumentId(selected);
        VaultDocumentTree tree = new VaultDocumentTree(resolver, selected);
        String fixture = "VaultTrashQA-" + UUID.randomUUID();
        var parent = tree.createDirectory(tree.root(), fixture);
        List<String> testBuckets = new ArrayList<>();
        try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
            AtomicReference<PluginHandle> handle = new AtomicReference<>();
            scenario.onActivity(activity -> handle.set(activity.getBridge().getPlugin("MobileVault")));
            assertNotNull(handle.get());

            String file = fixture + "/样本.png";
            byte[] bytes = {0, (byte) 0xff, 9};
            tree.write(tree.stage(parent, "样本.png"), new ByteArrayInputStream(bytes));
            String revision = call(handle.get(), "fileRevision", params(folderId).put("path", file)).getString("revision");
            assertEquals("conflict", call(handle.get(), "trashItem", params(folderId).put("path", file)
                .put("kind", "file").put("expected", "旧修订")).getString("outcome"));
            assertEquals("moved", call(handle.get(), "trashItem", params(folderId).put("path", file)
                .put("kind", "file").put("expected", revision)).getString("outcome"));
            JSONObject item = listed(handle.get(), folderId, file);
            String id = item.getString("id");
            testBuckets.add(id);
            assertEquals("样本.png", item.getString("name"));
            assertEquals("file", item.getString("kind"));
            assertTrue(item.getLong("deletedAt") > 0);
            tree.write(tree.stage(parent, "样本.png"), new ByteArrayInputStream(new byte[] {1}));
            assertEquals("conflict", call(handle.get(), "restoreTrashItem", params(folderId).put("id", id)).getString("outcome"));
            tree.deleteRegular(tree.child(parent, "样本.png"));
            JSObject restored = call(handle.get(), "restoreTrashItem", params(folderId).put("id", id));
            assertEquals("restored", restored.getString("outcome"));
            assertEquals(file, restored.getString("path"));
            assertEquals(VaultText.revision(bytes), tree.revision(tree.child(parent, "样本.png")));
            assertEquals("missing", call(handle.get(), "restoreTrashItem", params(folderId).put("id", id)).getString("outcome"));

            String directory = fixture + "/空目录";
            tree.createDirectory(parent, "空目录");
            String identity = call(handle.get(), "directoryIdentity", params(folderId).put("path", directory)).getString("identity");
            assertEquals("moved", call(handle.get(), "trashItem", params(folderId).put("path", directory)
                .put("kind", "directory").put("expected", identity)).getString("outcome"));
            String directoryId = listed(handle.get(), folderId, directory).getString("id");
            testBuckets.add(directoryId);
            assertEquals(directory, call(handle.get(), "restoreTrashItem", params(folderId).put("id", directoryId)).getString("path"));
            assertEquals(identity, tree.directoryIdentity(tree.child(parent, "空目录")));

            VaultSyncFiles sync = new VaultSyncFiles(tree, new VaultWriteJournal(context, selected));
            String stamp = sync.stat(file).stamp();
            sync.remove(file, "vault", new VaultSyncRules.Expected(true, stamp));
            String syncedId = listed(handle.get(), folderId, file).getString("id");
            testBuckets.add(syncedId);
            assertEquals(file, call(handle.get(), "restoreTrashItem", params(folderId).put("id", syncedId)).getString("path"));
            assertEquals(VaultText.revision(bytes), tree.revision(tree.child(parent, "样本.png")));
        } finally {
            for (String id : testBuckets) {
                Uri bucket = DocumentsContract.buildDocumentUriUsingTree(selected, rootId + "/.trash/" + id);
                assertTrue(DocumentsContract.deleteDocument(resolver, bucket));
            }
            Uri fixtureUri = DocumentsContract.buildDocumentUriUsingTree(selected, parent.id());
            assertTrue(DocumentsContract.deleteDocument(resolver, fixtureUri));
        }
    }

    @Test
    public void readsExactJsonKeysAndIgnoresMalformedMetadata() throws Exception {
        String path = "计划/引用\"与反斜线";
        var origin = new VaultTrash.Origin(path, 123);
        assertEquals(origin, VaultTrashMetadata.read(new ByteArrayInputStream(VaultTrashMetadata.write(origin))));
        assertNull(parse("{\"originalPath\":\"a.md\",\"originalPath\":\"b.md\",\"deletedAt\":1}"));
        assertNull(parse("{\"originalPath\":\"a.md\",\"deletedAt\":1,\"unknown\":true}"));
        assertNull(parse("{\"originalPath\":\"a.md\",\"deletedAt\":\"1\"}"));
        assertNull(parse("{\"originalPath\":\"a.md\",\"deletedAt\":1}[]"));
        assertNull(parse("{\"originalPath\":\"a.md\",\"deletedAt\":"));
    }

    private static VaultTrash.Origin parse(String json) throws Exception {
        return VaultTrashMetadata.read(new ByteArrayInputStream(json.getBytes(StandardCharsets.UTF_8)));
    }

    private static JSObject params(String folderId) {
        return new JSObject().put("folderId", folderId);
    }

    private static JSONObject listed(PluginHandle handle, String folderId, String path) throws Exception {
        var items = call(handle, "listTrash", params(folderId)).getJSONArray("items");
        for (int index = 0; index < items.length(); index++) {
            JSONObject item = items.getJSONObject(index);
            if (path.equals(item.optString("originalPath"))) return item;
        }
        throw new AssertionError("未返回已回收内容：" + path);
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
}
