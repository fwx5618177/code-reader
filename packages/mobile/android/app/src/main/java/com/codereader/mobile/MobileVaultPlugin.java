package com.codereader.mobile;

import android.app.Activity;
import android.content.ContentResolver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.util.Base64;
import androidx.activity.result.ActivityResult;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Logger;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.util.ArrayList;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.BooleanSupplier;
import org.json.JSONObject;

@CapacitorPlugin(name = "MobileVault")
public class MobileVaultPlugin extends Plugin {
    private static final int ACCESS_FLAGS = Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION;
    private static final String FOLDER_ID = VaultFolderIdentity.FOLDER_ID;
    // 同一进程内串行处理切换与写入。即使 Activity 重建，也只有一项事务可以修改文件。
    private static final ExecutorService IO = Executors.newSingleThreadExecutor();
    private static VaultAttachmentCache attachmentCache;
    private static VaultSyncSessions syncTransfers;
    private final AtomicBoolean picking = new AtomicBoolean();

    private record Selection(VaultDocumentTree tree, String id) {}

    private record SyncSelection(Selection vault, VaultSyncFolders.Folder exchange, VaultSyncSessions.Binding binding) {
        VaultDocumentTree tree(String role) throws IOException {
            return switch (role) {
                case "vault" -> vault.tree;
                case "exchange" -> {
                    if (exchange == null) throw new IOException("请先选择同步交换文件夹。");
                    yield exchange.tree();
                }
                default -> throw new IllegalArgumentException("同步文件夹类型无效。");
            };
        }
    }

    @FunctionalInterface
    private interface Operation {
        JSObject run() throws IOException;
    }

    @Override
    public void load() {
        IO.execute(() -> {
            try {
                attachments();
            } catch (IOException error) {
                Logger.warn("MobileVault", "无法初始化附件缓存。");
            }
            try {
                syncTransfers();
            } catch (IOException error) {
                Logger.warn("MobileVault", "无法初始化同步暂存目录。");
            }
        });
    }

    @PluginMethod
    public void selectFolder(PluginCall call) {
        if (beginPicker(call)) showPicker(call, "folderSelected");
    }

    @PluginMethod
    public void selectSyncFolder(PluginCall call) {
        if (!beginPicker(call)) return;
        IO.execute(() -> {
            try {
                requireSyncSelection(call);
                showPicker(call, "syncFolderSelected");
            } catch (IOException | RuntimeException error) {
                picking.set(false);
                reject(call, error);
            }
        });
    }

    private boolean beginPicker(PluginCall call) {
        if (picking.compareAndSet(false, true)) return true;
        call.reject("文件夹选择器已打开。");
        return false;
    }

    private void showPicker(PluginCall call, String callback) {
        Intent picker = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE)
            .putExtra(Intent.EXTRA_LOCAL_ONLY, true)
            .addFlags(ACCESS_FLAGS | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION | Intent.FLAG_GRANT_PREFIX_URI_PERMISSION);
        getActivity().runOnUiThread(() -> {
            try {
                startActivityForResult(call, picker, callback);
            } catch (RuntimeException error) {
                picking.set(false);
                call.reject("无法打开系统文件夹选择器。");
            }
        });
    }

    @ActivityCallback
    private void folderSelected(PluginCall call, ActivityResult result) {
        if (call == null) {
            picking.set(false);
            return;
        }
        submit(call, () -> {
            try {
                Uri uri = pickedUri(result);
                return uri == null ? folder(null, null) : select(uri);
            } finally {
                picking.set(false);
            }
        });
    }

    @ActivityCallback
    private void syncFolderSelected(PluginCall call, ActivityResult result) {
        if (call == null) {
            picking.set(false);
            return;
        }
        submit(call, () -> {
            try {
                Uri uri = pickedUri(result);
                if (uri == null) return folder(null, null);
                SyncSelection current = requireSyncSelection(call);
                VaultSyncFolders.Folder exchange = syncFolders().select(current.vault.tree, uri);
                retainSyncTransfers(syncSelection());
                return folder(exchange.id(), exchange.tree().root().name());
            } finally {
                picking.set(false);
            }
        });
    }

    private static Uri pickedUri(ActivityResult result) throws IOException {
        Intent data = result.getData();
        if (result.getResultCode() != Activity.RESULT_OK || data == null || data.getData() == null) return null;
        if ((data.getFlags() & ACCESS_FLAGS) != ACCESS_FLAGS) throw new IOException("请选择允许读写的文件夹。");
        return data.getData();
    }

    @PluginMethod
    public void currentFolder(PluginCall call) {
        submit(call, () -> {
            Selection selected = selected();
            if (selected == null) return folder(null, null);
            if (!hasAccess(selected.tree.uri)) {
                revokeAttachments(selected.id);
                retainSyncTransfers(null);
                return folder(null, null);
            }
            String name;
            try {
                name = selected.tree.root().name();
            } catch (FileNotFoundException | SecurityException error) {
                revokeAttachments(selected.id);
                retainSyncTransfers(null);
                return folder(null, null);
            }
            documents(selected.tree).recover();
            return folder(selected.id, name);
        });
    }

    @PluginMethod
    public void list(PluginCall call) {
        submit(call, () -> {
            VaultDocumentTree.Listing listing = activeTree(call).list();
            JSArray files = new JSArray();
            for (VaultDocumentTree.FileEntry file : listing.files()) {
                files.put(new JSObject().put("path", file.path()).put("modified", file.modified()).put("size", file.size()));
            }
            JSArray folders = new JSArray();
            listing.folders().forEach(folders::put);
            return new JSObject().put("files", files).put("folders", folders);
        });
    }

    @PluginMethod
    public void createDirectory(PluginCall call) {
        submit(call, () -> {
            new VaultFileManagement(activeTree(call)).createDirectory(required(call, "path"));
            return null;
        });
    }

    @PluginMethod
    public void directoryIdentity(PluginCall call) {
        submit(call, () -> {
            String identity = new VaultFileManagement(activeTree(call)).directoryIdentity(required(call, "path"));
            return new JSObject().put("identity", identity);
        });
    }

    @PluginMethod
    public void relocateDirectory(PluginCall call) {
        submit(call, () -> {
            boolean moved = new VaultFileManagement(activeTree(call))
                .relocateDirectory(required(call, "path"), required(call, "target"), required(call, "expectedIdentity"));
            return new JSObject().put("outcome", moved ? "moved" : "conflict");
        });
    }

    @PluginMethod
    public void listTrash(PluginCall call) {
        submit(call, () -> {
            JSArray items = new JSArray();
            for (VaultTrash.Item item : new VaultTrash(activeTree(call)).list()) {
                items.put(new JSObject().put("id", item.id()).put("name", item.name()).put("kind", item.kind())
                    .put("originalPath", item.originalPath() == null ? JSONObject.NULL : item.originalPath())
                    .put("deletedAt", item.deletedAt()));
            }
            return new JSObject().put("items", items);
        });
    }

    @PluginMethod
    public void trashItem(PluginCall call) {
        submit(call, () -> {
            boolean moved = new VaultTrash(activeTree(call))
                .trash(required(call, "path"), required(call, "kind"), required(call, "expected"));
            return new JSObject().put("outcome", moved ? "moved" : "conflict");
        });
    }

    @PluginMethod
    public void restoreTrashItem(PluginCall call) {
        submit(call, () -> {
            String directory = call.getData().has("directory") ? required(call, "directory") : null;
            VaultTrash.RestoreResult result = new VaultTrash(activeTree(call)).restore(required(call, "id"), directory);
            JSObject value = new JSObject().put("outcome", result.outcome());
            return result.path() == null ? value : value.put("path", result.path());
        });
    }

    @PluginMethod
    public void shareList(PluginCall call) {
        submit(call, () -> {
            JSArray items = new JSArray();
            for (VaultShareInbox.Item item : VaultShareInbox.get(getContext()).list()) {
                JSArray files = new JSArray();
                for (VaultShareInbox.SharedFile file : item.files()) {
                    files.put(new JSObject().put("id", file.id()).put("name", file.name()).put("size", file.size())
                        .put("mimeType", file.mimeType()));
                }
                items.put(new JSObject().put("id", item.id()).put("createdAt", item.createdAt())
                    .put("title", item.title()).put("text", item.text()).put("url", item.url()).put("files", files)
                    .put("origin", item.origin()).put("durationMs", item.durationMs()));
            }
            return new JSObject().put("items", items);
        });
    }

    @PluginMethod
    public void shareCopyFile(PluginCall call) {
        submit(call, () -> {
            VaultDocumentTree tree = activeTree(call);
            var source = VaultShareInbox.get(getContext()).source(required(call, "id"), required(call, "fileId"));
            VaultShareImport.copy(tree, new VaultWriteJournal(getContext(), tree.uri), required(call, "path"), source,
                () -> requireActiveSelection(call).tree.root());
            return null;
        });
    }

    @PluginMethod
    public void shareRemove(PluginCall call) {
        submit(call, () -> {
            VaultShareInbox.get(getContext()).remove(required(call, "id"));
            return null;
        });
    }

    void shareInboxChanged() {
        notifyListeners("shareInboxChanged", new JSObject(), true);
    }

    @PluginMethod
    public void fileRevision(PluginCall call) {
        submit(call, () -> {
            String revision = new VaultFileManagement(activeTree(call)).revision(required(call, "path"));
            return new JSObject().put("revision", revision);
        });
    }

    @PluginMethod
    public void relocate(PluginCall call) {
        submit(call, () -> {
            String expected = call.getData().has("expectedRevision") ? required(call, "expectedRevision") : null;
            boolean moved = new VaultFileManagement(activeTree(call))
                .relocate(required(call, "path"), required(call, "target"), expected);
            return new JSObject().put("outcome", moved ? "moved" : "conflict");
        });
    }

    @PluginMethod
    public void read(PluginCall call) {
        submit(call, () -> snapshot(documents(activeTree(call)).read(required(call, "path"))));
    }

    @PluginMethod
    public void listObsidianProfiles(PluginCall call) {
        submit(call, () -> {
            JSArray profiles = new JSArray();
            for (String name : requireActiveSelection(call).tree.listObsidianProfiles()) profiles.put(name);
            return new JSObject().put("profiles", profiles);
        });
    }

    @PluginMethod
    public void readObsidianDailyNotes(PluginCall call) {
        submit(call, () -> {
            // 配置导入只读取当前授权的目录，不执行写入恢复。
            String text = requireActiveSelection(call).tree.readObsidianDailyNotes(call.getString("profile"));
            return new JSObject().put("text", text == null ? JSONObject.NULL : text);
        });
    }

    @PluginMethod
    public void readObsidianBookmarks(PluginCall call) {
        submit(call, () -> {
            String text = requireActiveSelection(call).tree.readObsidianBookmarks(call.getString("profile"));
            return new JSObject().put("text", text == null ? JSONObject.NULL : text);
        });
    }

    @PluginMethod
    public void readObsidianAppearance(PluginCall call) {
        submit(call, () -> {
            String text = requireActiveSelection(call).tree.readObsidianAppearance(call.getString("profile"));
            return new JSObject().put("text", text == null ? JSONObject.NULL : text);
        });
    }

    @PluginMethod
    public void readSearchBatch(PluginCall call) {
        submit(call, () -> {
            JSArray input = call.getArray("paths");
            if (input == null || input.length() < 1 || input.length() > 20) {
                throw new IllegalArgumentException("搜索读取批次无效。");
            }
            var paths = new ArrayList<String>(input.length());
            for (int index = 0; index < input.length(); index++) {
                if (!(input.opt(index) instanceof String path)) throw new IllegalArgumentException("搜索读取路径无效。");
                paths.add(path);
            }
            JSArray result = new JSArray();
            documents(activeTree(call)).readSearchBatch(paths).forEach((path, content) ->
                result.put(new JSObject().put("path", path).put("content", content)));
            return new JSObject().put("documents", result);
        });
    }

    @PluginMethod
    public void write(PluginCall call) {
        submit(call, () -> {
            if (!call.getData().has("expected")) throw new IllegalArgumentException("缺少文档版本。");
            String expected = call.getData().isNull("expected") ? null : required(call, "expected");
            VaultDocuments.WriteResult result = documents(activeTree(call)).write(required(call, "path"), required(call, "content"), expected);
            if (result.revision() != null) {
                return new JSObject().put("outcome", "saved").put("revision", result.revision());
            }
            return new JSObject().put("outcome", "conflict")
                .put("current", result.current() == null ? JSONObject.NULL : snapshot(result.current()));
        });
    }

    @PluginMethod
    public void prepareAttachment(PluginCall call) {
        submit(call, () -> {
            if (picking.get()) throw new IOException("请先完成文件夹选择。");
            String[] parts = VaultPath.visibleParts(required(call, "path"));
            Selection selected = requireActiveSelection(call);
            Long grant = VaultSyncFolders.grantTime(resolver(), selected.tree.uri);
            if (grant == null) throw new IOException("附件授权已失效。");
            selected.tree.root();
            VaultAttachmentCache cache = attachments();
            VaultAttachmentCache.Lease lease = cache.prepare(selected.id, parts[parts.length - 1], grant, () -> selected.tree.openAttachment(parts));
            if (picking.get() || !grant.equals(VaultSyncFolders.grantTime(resolver(), selected.tree.uri))) {
                cache.release(lease.token());
                throw new IOException("附件授权已失效，请重新打开。");
            }
            return new JSObject().put("token", lease.token()).put("uri", Uri.fromFile(lease.file()).toString()).put("size", lease.size());
        });
    }

    CompletableFuture<VaultAttachmentCache.TranscriptionFile> openTranscriptionAttachment(String token, BooleanSupplier shouldOpen) {
        var result = new CompletableFuture<VaultAttachmentCache.TranscriptionFile>();
        IO.execute(() -> {
            try {
                if (picking.get() || !shouldOpen.getAsBoolean()) throw new IOException("附件暂时无法读取。");
                Selection selected = selected();
                Long grant = selected == null ? null : VaultSyncFolders.grantTime(resolver(), selected.tree.uri);
                if (grant == null) {
                    if (selected != null) revokeAttachments(selected.id);
                    throw new IOException("附件授权已失效。");
                }
                selected.tree.root();
                if (picking.get() || !shouldOpen.getAsBoolean() || !grant.equals(VaultSyncFolders.grantTime(resolver(), selected.tree.uri))) {
                    throw new IOException("附件暂时无法读取。");
                }
                result.complete(attachments().openTranscription(selected.id, grant, token));
            } catch (IOException | RuntimeException error) {
                result.completeExceptionally(error);
            }
        });
        return result;
    }

    @PluginMethod
    public void readAttachmentChunk(PluginCall call) {
        submit(call, () -> {
            Selection selected = selected();
            if (selected == null || !hasAccess(selected.tree.uri)) {
                if (selected != null) revokeAttachments(selected.id);
                throw new IOException("附件预览已失效，请重新打开。");
            }
            String token = required(call, "token");
            long offset = rangeInteger(call, "offset");
            long length = rangeInteger(call, "length");
            byte[] bytes = attachments().read(selected.id, token, offset, length);
            return new JSObject().put("base64", Base64.encodeToString(bytes, Base64.NO_WRAP));
        });
    }

    @PluginMethod
    public void releaseAttachment(PluginCall call) {
        submit(call, () -> {
            String token = required(call, "token");
            if (attachmentCache != null) attachmentCache.release(token);
            return null;
        });
    }

    @PluginMethod
    public void currentSyncFolder(PluginCall call) {
        submit(call, () -> {
            SyncSelection current = requireSyncSelection(call);
            retainSyncTransfers(current);
            if (current.exchange == null) return folder(null, null);
            try {
                return folder(current.exchange.id(), current.exchange.tree().root().name());
            } catch (FileNotFoundException | SecurityException error) {
                retainSyncTransfers(null);
                return folder(null, null);
            }
        });
    }

    @PluginMethod
    public void syncList(PluginCall call) {
        submit(call, () -> {
            VaultSyncFiles files = syncFiles(requireSyncSelection(call), required(call, "role"));
            JSArray entries = new JSArray();
            for (VaultSyncFiles.Info entry : files.list(required(call, "path"))) entries.put(syncEntry(entry));
            return new JSObject().put("entries", entries);
        });
    }

    @PluginMethod
    public void syncStat(PluginCall call) {
        submit(call, () -> {
            VaultSyncFiles files = syncFiles(requireSyncSelection(call), required(call, "role"));
            return new JSObject().put("entry", syncEntry(files.stat(required(call, "path"))));
        });
    }

    @PluginMethod
    public void syncOpenRead(PluginCall call) {
        submit(call, () -> {
            SyncSelection current = requireSyncSelection(call);
            String role = required(call, "role");
            String path = required(call, "path");
            String expected = call.getData().has("expected") ? required(call, "expected") : null;
            VaultSyncFiles files = syncFiles(current, role);
            VaultSyncSessions.Address address = new VaultSyncSessions.Address(current.binding, role, path);
            VaultSyncSessions.Session session = syncTransfers().openRead(address, file -> {
                long size = files.copyRead(path, expected, file);
                requireSameSyncBinding(address.binding());
                return size;
            });
            return new JSObject().put("token", session.token()).put("size", session.size());
        });
    }

    @PluginMethod
    public void syncReadChunk(PluginCall call) {
        submit(call, () -> {
            VaultSyncSessions sessions = syncTransfers();
            VaultSyncSessions.Session session = syncSession(call, sessions, false);
            byte[] bytes = sessions.read(session, rangeInteger(call, "offset"), rangeInteger(call, "length"));
            return new JSObject().put("base64", Base64.encodeToString(bytes, Base64.NO_WRAP));
        });
    }

    @PluginMethod
    public void syncOpenWrite(PluginCall call) {
        submit(call, () -> {
            SyncSelection current = requireSyncSelection(call);
            String role = required(call, "role");
            String path = required(call, "path");
            VaultSyncRules.Expected expected = syncExpected(call, role, true);
            syncFiles(current, role).checkWrite(path, expected);
            VaultSyncSessions.Address address = new VaultSyncSessions.Address(current.binding, role, path);
            return new JSObject().put("token", syncTransfers().openWrite(address, expected).token());
        });
    }

    @PluginMethod
    public void syncWriteChunk(PluginCall call) {
        submit(call, () -> {
            VaultSyncSessions sessions = syncTransfers();
            VaultSyncSessions.Session session = syncSession(call, sessions, true);
            String encoded = required(call, "base64");
            if (encoded.length() > ((VaultSyncRules.MAX_CHUNK + 2) / 3) * 4) {
                throw new IllegalArgumentException("同步数据块过大。");
            }
            sessions.write(session, rangeInteger(call, "offset"), Base64.decode(encoded, Base64.NO_WRAP));
            return new JSObject();
        });
    }

    @PluginMethod
    public void syncCommitWrite(PluginCall call) {
        submit(call, () -> {
            VaultSyncSessions sessions = syncTransfers();
            SyncSelection current = syncSelection();
            String token = required(call, "token");
            VaultSyncSessions.Session session = sessions.require(token, current == null ? null : current.binding, true);
            try {
                VaultSyncSessions.Address address = session.address();
                syncFiles(current, address.role()).commit(address.path(), session.expected(), session.file(),
                    () -> requireSameSyncBinding(address.binding()));
            } finally {
                try {
                    sessions.release(token);
                } catch (IOException error) {
                    Logger.warn("MobileVault", "无法清理同步暂存文件。");
                }
            }
            return new JSObject();
        });
    }

    @PluginMethod
    public void syncRelease(PluginCall call) {
        submit(call, () -> {
            String token = required(call, "token");
            if (syncTransfers != null) syncTransfers.release(token);
            return new JSObject();
        });
    }

    @PluginMethod
    public void readSyncCredentials(PluginCall call) {
        submit(call, () -> {
            var scope = credentialScope(call);
            var binding = new VaultSyncCredentialFields.Binding(scope, required(call, "remoteId"), optional(call, "endpoint"));
            var credentials = new VaultSyncCredentials(getContext()).read(binding);
            if (credentials == null) return new JSObject().put("credentials", JSONObject.NULL);
            JSObject value = new JSObject().put("passphrase", credentials.passphrase());
            if (scope.relay()) value.put("token", credentials.token());
            return new JSObject().put("credentials", value);
        });
    }

    @PluginMethod
    public void saveSyncCredentials(PluginCall call) {
        submit(call, () -> {
            var scope = credentialScope(call);
            var binding = new VaultSyncCredentialFields.Binding(scope, required(call, "remoteId"), optional(call, "endpoint"));
            var credentials = VaultSyncCredentialFields.credentials(scope, required(call, "passphrase"), optional(call, "token"));
            new VaultSyncCredentials(getContext()).save(binding, credentials);
            return new JSObject();
        });
    }

    @PluginMethod
    public void clearSyncCredentials(PluginCall call) {
        submit(call, () -> {
            new VaultSyncCredentials(getContext()).clear(credentialScope(call));
            return new JSObject();
        });
    }

    @PluginMethod
    public void syncRemove(PluginCall call) {
        submit(call, () -> {
            String role = required(call, "role");
            VaultSyncRules.Expected expected = syncExpected(call, role, false);
            syncFiles(requireSyncSelection(call), role).remove(required(call, "path"), role, expected);
            return new JSObject();
        });
    }

    @PluginMethod
    public void openExternal(PluginCall call) {
        String url = call.getString("url");
        Uri uri = url == null ? Uri.EMPTY : Uri.parse(url).normalizeScheme();
        if ((!"http".equals(uri.getScheme()) && !"https".equals(uri.getScheme())) || uri.getHost() == null || uri.getHost().isEmpty()) {
            call.reject("仅支持打开 HTTP 或 HTTPS 链接。");
            return;
        }
        getActivity().runOnUiThread(() -> {
            try {
                getActivity().startActivity(new Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE));
                call.resolve();
            } catch (RuntimeException error) {
                call.reject("无法打开外部链接。");
            }
        });
    }

    private JSObject select(Uri uri) throws IOException {
        VaultDocumentTree tree = new VaultDocumentTree(resolver(), uri);
        Selection previous = selected();
        boolean hadAccess = hasAccess(uri);
        resolver().takePersistableUriPermission(uri, ACCESS_FLAGS);
        String id;
        String name;
        try {
            name = tree.root().name();
            documents(tree).recover();
            SharedPreferences prefs = preferences();
            VaultFolderIdentity.Update identity = VaultFolderIdentity.select(uri.toString(), key -> prefs.getString(key, null));
            SharedPreferences.Editor editor = prefs.edit();
            identity.values().forEach(editor::putString);
            if (!editor.commit()) throw new IOException("无法记住所选文件夹。");
            id = identity.id();
        } catch (IOException | RuntimeException error) {
            if (!hadAccess) release(uri);
            throw error;
        }
        boolean switchedTree = previous != null && !previous.tree.uri.equals(uri);
        if (previous != null && (switchedTree || !hadAccess)) revokeAttachments(previous.id);
        retainSyncTransfers(syncSelection());
        if (switchedTree) {
            // 有待恢复的旧文件夹需保留授权，重新选中时可以继续恢复。
            try {
                if (!syncFolders().retains(previous.tree.uri)
                    && new VaultWriteJournal(getContext(), previous.tree.uri).read() == null) release(previous.tree.uri);
            } catch (IOException error) {
                // 恢复记录不可读时也保留旧授权。
            }
        }
        return folder(id, name);
    }

    private Selection selected() {
        String uri = preferences().getString(VaultFolderIdentity.TREE, null);
        String id = preferences().getString(FOLDER_ID, null);
        return uri == null || id == null ? null : new Selection(new VaultDocumentTree(resolver(), Uri.parse(uri)), id);
    }

    private VaultDocumentTree activeTree(PluginCall call) throws IOException {
        Selection selected = requireActiveSelection(call);
        selected.tree.root();
        documents(selected.tree).recover();
        return selected.tree;
    }

    private Selection requireActiveSelection(PluginCall call) throws IOException {
        Selection selected = selected();
        if (selected == null || !selected.id.equals(required(call, FOLDER_ID)) || !hasAccess(selected.tree.uri)) {
            throw new IOException("文件夹选择已变更或授权失效，请重新打开文档。");
        }
        return selected;
    }

    private VaultSyncCredentialFields.Scope credentialScope(PluginCall call) throws IOException {
        String transport = required(call, "transport");
        if ("preferences".equals(transport)) {
            return new VaultSyncCredentialFields.Scope(required(call, FOLDER_ID), transport);
        }
        Selection selected = requireActiveSelection(call);
        selected.tree.root();
        return new VaultSyncCredentialFields.Scope(selected.id, transport);
    }

    private VaultDocuments documents(VaultDocumentTree tree) {
        return new VaultDocuments(tree, new VaultWriteJournal(getContext(), tree.uri));
    }

    private VaultSyncFolders syncFolders() {
        return new VaultSyncFolders(getContext());
    }

    private SyncSelection syncSelection() {
        Selection vault = selected();
        if (vault == null) return null;
        Long vaultGrant = VaultSyncFolders.grantTime(resolver(), vault.tree.uri);
        if (vaultGrant == null) return null;
        VaultSyncFolders.Folder exchange = syncFolders().stored(vault.tree);
        Long exchangeGrant = exchange == null ? null : VaultSyncFolders.grantTime(resolver(), exchange.tree().uri);
        if (exchangeGrant == null) exchange = null;
        VaultSyncSessions.Binding binding = new VaultSyncSessions.Binding(vault.id, vaultGrant,
            exchange == null ? null : exchange.id(), exchangeGrant == null ? -1 : exchangeGrant);
        return new SyncSelection(vault, exchange, binding);
    }

    private SyncSelection requireSyncSelection(PluginCall call) throws IOException {
        SyncSelection current = syncSelection();
        if (current == null || !current.vault.id.equals(required(call, FOLDER_ID))) throw VaultSyncException.changed();
        return current;
    }

    private void requireSameSyncBinding(VaultSyncSessions.Binding expected) throws VaultSyncException {
        SyncSelection current = syncSelection();
        if (current == null || !expected.equals(current.binding)) throw VaultSyncException.changed();
    }

    private VaultSyncFiles syncFiles(SyncSelection current, String role) throws IOException {
        VaultDocumentTree tree = current.tree(role);
        documents(tree).recover();
        return new VaultSyncFiles(tree, new VaultWriteJournal(getContext(), tree.uri));
    }

    private VaultSyncSessions syncTransfers() throws IOException {
        if (syncTransfers == null) syncTransfers = new VaultSyncSessions(getContext().getCacheDir());
        return syncTransfers;
    }

    private VaultSyncSessions.Session syncSession(PluginCall call, VaultSyncSessions sessions, boolean writable) throws IOException {
        SyncSelection current = syncSelection();
        return sessions.require(required(call, "token"), current == null ? null : current.binding, writable);
    }

    private void retainSyncTransfers(SyncSelection current) {
        if (syncTransfers == null) return;
        try {
            syncTransfers.retain(current == null ? null : current.binding);
        } catch (IOException error) {
            Logger.warn("MobileVault", "无法清理已关闭的同步传输。");
        }
    }

    private static VaultSyncRules.Expected syncExpected(PluginCall call, String role, boolean allowNull) {
        boolean supplied = call.getData().has("expected");
        String stamp = supplied && !(allowNull && call.getData().isNull("expected")) ? required(call, "expected") : null;
        VaultSyncRules.Expected expected = new VaultSyncRules.Expected(supplied, stamp);
        expected.requireVaultCas(role);
        return expected;
    }

    private static Object syncEntry(VaultSyncFiles.Info entry) {
        return entry == null ? JSONObject.NULL : new JSObject().put("name", entry.name()).put("kind", entry.kind())
            .put("stamp", entry.stamp()).put("size", entry.size());
    }

    private VaultAttachmentCache attachments() throws IOException {
        if (attachmentCache == null) attachmentCache = new VaultAttachmentCache(getContext().getCacheDir());
        return attachmentCache;
    }

    private void revokeAttachments(String folderId) {
        if (attachmentCache == null) return;
        try {
            attachmentCache.revokeFolder(folderId);
        } catch (IOException error) {
            Logger.warn("MobileVault", "无法清理已关闭的附件缓存。");
        }
    }

    private SharedPreferences preferences() {
        return getContext().getSharedPreferences("mobile-vault", Context.MODE_PRIVATE);
    }

    private ContentResolver resolver() {
        return getContext().getContentResolver();
    }

    private boolean hasAccess(Uri uri) {
        return VaultSyncFolders.grantTime(resolver(), uri) != null;
    }

    private void release(Uri uri) {
        try {
            resolver().releasePersistableUriPermission(uri, ACCESS_FLAGS);
        } catch (SecurityException error) {
            // 授权可能已由系统撤销。
        }
    }

    private void submit(PluginCall call, Operation operation) {
        IO.execute(() -> {
            try {
                JSObject result = operation.run();
                if (result == null) call.resolve();
                else call.resolve(result);
            } catch (IOException | RuntimeException error) {
                reject(call, error);
            }
        });
    }

    private static void reject(PluginCall call, Exception error) {
        if (error instanceof VaultSyncException syncError) {
            call.reject(syncError.getMessage(), syncError.code);
        } else if (error instanceof IllegalArgumentException || error instanceof IOException) {
            call.reject(error.getMessage() == null ? "无法处理本地文档。" : error.getMessage());
        } else if (error instanceof SecurityException) {
            call.reject("无法访问该文件夹，请重新选择。");
        } else {
            call.reject("设备无法完成文件操作。");
        }
    }

    private static String required(PluginCall call, String name) {
        String value = call.getString(name);
        if (value == null) throw new IllegalArgumentException("文件操作缺少必要字段。");
        return value;
    }

    private static String optional(PluginCall call, String name) {
        return call.getData().has(name) ? required(call, name) : null;
    }

    private static long rangeInteger(PluginCall call, String name) {
        Object value = call.getData().opt(name);
        if (value instanceof Integer || value instanceof Long) return ((Number) value).longValue();
        if (value instanceof Double number && number >= 0 && number < 0x1p63 && number == Math.rint(number)) {
            return number.longValue();
        }
        throw new IllegalArgumentException("文件读取或写入范围无效。");
    }

    private static JSObject folder(String id, String name) {
        return new JSObject().put("folder", id == null ? JSONObject.NULL : new JSObject().put("id", id).put("name", name));
    }

    private static JSObject snapshot(VaultDocuments.Snapshot snapshot) {
        return new JSObject().put("content", snapshot.content()).put("revision", snapshot.revision());
    }
}
