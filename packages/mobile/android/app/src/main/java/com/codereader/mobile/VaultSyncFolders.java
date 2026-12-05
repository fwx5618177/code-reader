package com.codereader.mobile;

import android.content.ContentResolver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.UriPermission;
import android.net.Uri;
import android.provider.DocumentsContract.Document;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.UUID;

final class VaultSyncFolders {
    private static final int ACCESS = Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION;
    private static final String URI_SUFFIX = ".tree";
    private static final String ID_SUFFIX = ".id";

    record Folder(String id, VaultDocumentTree tree) {}

    private final Context context;
    private final ContentResolver resolver;
    private final SharedPreferences preferences;

    VaultSyncFolders(Context context) {
        this.context = context;
        this.resolver = context.getContentResolver();
        this.preferences = context.getSharedPreferences("mobile-vault-sync", Context.MODE_PRIVATE);
    }

    Folder stored(VaultDocumentTree vault) {
        String key = key(vault);
        String uri = preferences.getString(key + URI_SUFFIX, null);
        String id = preferences.getString(key + ID_SUFFIX, null);
        if (uri == null || id == null) return null;
        VaultDocumentTree tree = new VaultDocumentTree(resolver, Uri.parse(uri));
        if (tree.overlaps(vault)) return null;
        return new Folder(id, tree);
    }

    Folder select(VaultDocumentTree vault, Uri uri) throws IOException {
        VaultDocumentTree tree = new VaultDocumentTree(resolver, uri);
        if (tree.overlaps(vault)) throw new IOException("请选择与知识库互不包含的同步文件夹。");
        Folder previous = stored(vault);
        boolean hadGrant = grantTime(resolver, uri) != null;
        resolver.takePersistableUriPermission(uri, ACCESS);
        String id = UUID.randomUUID().toString();
        String key = key(vault);
        try {
            if (!tree.root().supports(Document.FLAG_DIR_SUPPORTS_CREATE)) {
                throw new IOException("请选择可创建文件的同步文件夹。");
            }
            new VaultFilePublication(tree, new VaultWriteJournal(context, uri)).recover();
            if (!preferences.edit().putString(key + URI_SUFFIX, uri.toString()).putString(key + ID_SUFFIX, id).commit()) {
                throw new IOException("无法记住同步文件夹。");
            }
        } catch (IOException | RuntimeException error) {
            if (!hadGrant) release(resolver, uri);
            throw error;
        }
        if (previous != null && !previous.tree.uri.equals(uri) && !retains(previous.tree.uri)) {
            releaseWhenRecovered(previous.tree.uri);
        }
        return new Folder(id, tree);
    }

    boolean retains(Uri uri) {
        return preferences.getAll().entrySet().stream()
            .anyMatch(value -> value.getKey().endsWith(URI_SUFFIX) && uri.toString().equals(value.getValue()));
    }

    static Long grantTime(ContentResolver resolver, Uri uri) {
        for (UriPermission permission : resolver.getPersistedUriPermissions()) {
            if (uri.equals(permission.getUri()) && permission.isReadPermission() && permission.isWritePermission()) {
                return permission.getPersistedTime();
            }
        }
        return null;
    }

    private void releaseWhenRecovered(Uri uri) {
        try {
            if (new VaultWriteJournal(context, uri).read() == null) release(resolver, uri);
        } catch (IOException error) {
            // 留下授权以便重新选择时恢复未结束的写入。
        }
    }

    private static void release(ContentResolver resolver, Uri uri) {
        try {
            resolver.releasePersistableUriPermission(uri, ACCESS);
        } catch (SecurityException error) {
            // 系统已经释放了授权。
        }
    }

    private static String key(VaultDocumentTree vault) {
        return VaultText.revision(vault.uri.toString().getBytes(StandardCharsets.UTF_8));
    }
}
