package com.codereader.mobile;

import android.content.ContentResolver;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Process;
import android.provider.OpenableColumns;
import android.system.ErrnoException;
import android.system.Os;
import android.system.OsConstants;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileNotFoundException;
import java.io.FileOutputStream;
import java.io.IOException;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashSet;
import java.util.List;
import java.util.UUID;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

final class VaultShareInbox {
    enum Intake { SAVED, PARTIAL, EMPTY }

    record SharedFile(String id, String name, long size, String mimeType, String revision) {}

    record Item(String id, long createdAt, String title, String text, String url, List<SharedFile> files,
                String origin, Long durationMs) {}

    record Source(File payload, SharedFile metadata) {}

    private static final String RECORD = "item.json";
    private static final String PENDING = ".incoming-";
    private static final String DISCARDED = ".discarded-";
    private static final String RECORDING_RECEIPT = ".recorded-";
    private static final String RECORDING_ORIGIN = "recording";
    private static final int MAX_RECORD_BYTES = 2 * 1024 * 1024;
    private static VaultShareInbox instance;
    private final File root;

    static synchronized VaultShareInbox get(Context context) throws IOException {
        if (instance == null) instance = new VaultShareInbox(new File(context.getNoBackupFilesDir(), "share-inbox"));
        return instance;
    }

    VaultShareInbox(File directory) throws IOException {
        root = directory.getCanonicalFile();
        if (!root.mkdir() && !root.isDirectory()) throw new IOException("无法创建分享收件箱。");
        for (File file : children(root)) {
            String name = file.getName();
            if (unfinished(name, PENDING) || unfinished(name, DISCARDED)) {
                try {
                    delete(file);
                } catch (IOException error) {
                    // 忽略尚未发布或已移除的暂存目录，保留已完成的分享。
                }
            }
        }
    }

    Intake ingest(Context context, VaultAndroidShare.Incoming incoming) throws IOException {
        String id = UUID.randomUUID().toString();
        long createdAt = System.currentTimeMillis();
        File draft = new File(root, PENDING + id);
        if (!draft.mkdir()) throw new IOException("无法创建分享暂存目录。");
        boolean published = false;
        try {
            List<SharedFile> files = new ArrayList<>();
            boolean unreadable = incoming.rejectedAttachment();
            for (Uri uri : incoming.files()) {
                SharedFile file = intakeFile(context, draft, uri, incoming.mimeType());
                if (file == null) unreadable = true;
                else files.add(file);
            }
            if (incoming.text() == null && incoming.url() == null && files.isEmpty()) return Intake.EMPTY;
            Item item = new Item(id, createdAt, incoming.title(), incoming.text(), incoming.url(), files, null, null);
            writeRecord(draft, item);
            syncDirectory(draft);
            if (!draft.renameTo(new File(root, id))) throw new IOException("无法发布分享。");
            published = true;
            syncDirectory(root);
            return unreadable ? Intake.PARTIAL : Intake.SAVED;
        } finally {
            if (!published) delete(draft);
        }
    }

    synchronized boolean hasRecording(String id) throws IOException {
        VaultShareRules.requireId(id);
        File receipt = new File(root, RECORDING_RECEIPT + id);
        if (receipt.isFile() && receipt.getCanonicalFile().equals(receipt) && receipt.length() == 0) return true;
        Item item = readItem(new File(root, id));
        return item != null && RECORDING_ORIGIN.equals(item.origin);
    }

    synchronized String publishRecording(String id, long startedAt, Long durationMs, File source) throws IOException {
        VaultShareRules.requireId(id);
        if (startedAt <= 0 || (durationMs != null && durationMs < 0)) throw new IOException("录音信息无效。");
        if (hasRecording(id)) {
            syncDirectory(root);
            return id;
        }
        File target = new File(root, id);
        if (target.exists()) throw new IOException("录音收件箱位置已占用。");
        if (!source.isFile() || !source.getCanonicalFile().equals(source) || source.length() <= 0) {
            throw new IOException("原始录音无法读取。");
        }
        File draft = new File(root, PENDING + id);
        if (draft.exists()) delete(draft);
        if (!draft.mkdir()) throw new IOException("无法创建录音收件箱暂存目录。");
        boolean published = false;
        try {
            long expected = source.length();
            long copied = 0;
            MessageDigest digest = VaultText.digest();
            try (var input = new FileInputStream(source); var output = new FileOutputStream(new File(draft, id))) {
                byte[] buffer = new byte[64 * 1024];
                int count;
                while ((count = input.read(buffer)) != -1) {
                    if (expected - copied < count) throw new IOException("原始录音已变化。");
                    output.write(buffer, 0, count);
                    digest.update(buffer, 0, count);
                    copied += count;
                }
                if (copied != expected || source.length() != expected) throw new IOException("原始录音已变化。");
                output.getFD().sync();
            }
            var file = new SharedFile(id, "录音-" + id.substring(0, 8) + ".m4a", copied, "audio/mp4", VaultText.hex(digest.digest()));
            writeRecord(draft, new Item(id, startedAt, "录音", null, null, List.of(file), RECORDING_ORIGIN, durationMs));
            syncDirectory(draft);
            if (target.exists() || !draft.renameTo(target)) throw new IOException("无法发布录音。");
            published = true;
            syncDirectory(root);
            return id;
        } finally {
            if (!published) delete(draft);
        }
    }

    List<Item> list() throws IOException {
        List<Item> result = new ArrayList<>();
        for (File dir : children(root)) {
            if (!VaultShareRules.validId(dir.getName())) continue;
            Item item = readItem(dir);
            if (item != null) result.add(item);
        }
        result.sort(Comparator.comparingLong(Item::createdAt).reversed().thenComparing(Item::id));
        return result;
    }

    Source source(String id, String fileId) throws IOException {
        VaultShareRules.requireId(id);
        VaultShareRules.requireId(fileId);
        File dir = new File(root, id);
        Item item = readItem(dir);
        if (item != null) {
            for (SharedFile file : item.files) {
                if (file.id.equals(fileId)) return new Source(new File(dir, fileId), file);
            }
        }
        throw new FileNotFoundException("分享附件不存在或无法读取。");
    }

    synchronized void remove(String id) throws IOException {
        VaultShareRules.requireId(id);
        File directory = new File(root, id);
        if (!directory.exists()) return;
        Item item = readItem(directory);
        if (item != null && RECORDING_ORIGIN.equals(item.origin)) {
            // 持久记录已消费的录音，防止进程在保存和移除之间被终止时重新发布同一原文件。
            File receipt = new File(root, RECORDING_RECEIPT + id);
            if (receipt.createNewFile()) {
                try (var output = new FileOutputStream(receipt)) { output.getFD().sync(); }
            } else if (!receipt.isFile() || !receipt.getCanonicalFile().equals(receipt) || receipt.length() != 0) {
                throw new IOException("无法确认录音收件状态。");
            }
            syncDirectory(root);
        }
        File discarded = new File(root, DISCARDED + id);
        if (!directory.renameTo(discarded)) throw new IOException("无法移除分享。");
        syncDirectory(root);
        delete(discarded);
    }

    private static SharedFile intakeFile(Context context, File draft, Uri uri, String intentType) throws IOException {
        // 即使是带授权标记的系统载体，也要确认当前进程有读取权限。
        if (!"content".equals(uri.getScheme()) || uri.getAuthority() == null
            || (context.getPackageName() + ".fileprovider").equals(uri.getAuthority())
            || context.checkUriPermission(uri, Process.myPid(), Process.myUid(), Intent.FLAG_GRANT_READ_URI_PERMISSION)
            != PackageManager.PERMISSION_GRANTED) return null;
        String id = UUID.randomUUID().toString();
        File payload = new File(draft, id);
        ContentResolver resolver = context.getContentResolver();
        String name = displayName(resolver, uri);
        String type = mimeType(resolver, uri, intentType);
        MessageDigest digest = VaultText.digest();
        long size = 0;
        try (var input = resolver.openInputStream(uri)) {
            if (input == null) return null;
            try (var output = new FileOutputStream(payload)) {
                byte[] buffer = new byte[64 * 1024];
                int count;
                while ((count = input.read(buffer)) != -1) {
                    output.write(buffer, 0, count);
                    digest.update(buffer, 0, count);
                    size += count;
                }
                output.getFD().sync();
            }
            return new SharedFile(id, name, size, type, VaultText.hex(digest.digest()));
        } catch (IOException | RuntimeException error) {
            delete(payload);
            return null;
        }
    }

    private static String displayName(ContentResolver resolver, Uri uri) {
        try (var cursor = resolver.query(uri, new String[] {OpenableColumns.DISPLAY_NAME}, null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) return VaultShareRules.fileName(cursor.getString(0));
        } catch (RuntimeException error) {
            // 某些发送端只提供文件描述符，不提供名称列。
        }
        return VaultShareRules.fileName(null);
    }

    private static String mimeType(ContentResolver resolver, Uri uri, String fallback) {
        String mimeType;
        try {
            mimeType = resolver.getType(uri);
        } catch (RuntimeException error) {
            mimeType = null;
        }
        if (mimeType == null) mimeType = fallback;
        return mimeType != null && mimeType.length() <= 200 && mimeType.matches("[A-Za-z0-9!#$&^_.+-]+/[A-Za-z0-9!#$&^_.+-]+")
            ? mimeType : null;
    }

    private static void writeRecord(File directory, Item item) throws IOException {
        try {
            JSONArray files = new JSONArray();
            for (SharedFile file : item.files) {
                files.put(new JSONObject().put("id", file.id).put("name", file.name)
                    .put("size", file.size).put("mimeType", file.mimeType).put("revision", file.revision));
            }
            JSONObject record = new JSONObject().put("id", item.id).put("createdAt", item.createdAt)
                .put("title", item.title).put("text", item.text).put("url", item.url).put("files", files)
                .put("origin", item.origin).put("durationMs", item.durationMs);
            byte[] bytes = VaultText.encode(record.toString());
            if (bytes.length > MAX_RECORD_BYTES) throw new IOException("分享内容过长。");
            try (var output = new FileOutputStream(new File(directory, RECORD))) {
                output.write(bytes);
                output.getFD().sync();
            }
        } catch (JSONException error) {
            throw new IOException("无法记录分享。", error);
        }
    }

    private static Item readItem(File directory) {
        try {
            if (!directory.isDirectory() || !directory.getCanonicalFile().equals(directory)) return null;
            File metadata = new File(directory, RECORD);
            if (!metadata.isFile() || !metadata.getCanonicalFile().equals(metadata)) return null;
            JSONObject record = new JSONObject(readMetadata(metadata));
            String id = record.getString("id");
            long createdAt = record.getLong("createdAt");
            if (!directory.getName().equals(id) || createdAt <= 0) return null;
            String title = optional(record, "title");
            String text = optional(record, "text");
            String url = VaultShareRules.webUrl(optional(record, "url"));
            String origin = RECORDING_ORIGIN.equals(optional(record, "origin")) ? RECORDING_ORIGIN : null;
            Object duration = record.opt("durationMs");
            Long durationMs = origin != null && duration instanceof Number number && number.longValue() >= 0 ? number.longValue() : null;
            List<SharedFile> files = new ArrayList<>();
            var seen = new HashSet<String>();
            JSONArray entries = record.getJSONArray("files");
            for (int index = 0; index < entries.length(); index++) {
                JSONObject entry = entries.getJSONObject(index);
                String fileId = entry.getString("id");
                String name = entry.getString("name");
                long size = entry.getLong("size");
                String revision = entry.getString("revision");
                if (!VaultShareRules.validId(fileId) || !seen.add(fileId) || size < 0
                    || !name.equals(VaultShareRules.fileName(name)) || !revision.matches("[0-9a-f]{64}")) return null;
                File payload = new File(directory, fileId);
                if (!payload.isFile() || !payload.getCanonicalFile().equals(payload) || payload.length() != size) return null;
                files.add(new SharedFile(fileId, name, size, optional(entry, "mimeType"), revision));
            }
            return text == null && url == null && files.isEmpty() ? null : new Item(id, createdAt, title, text, url, files, origin, durationMs);
        } catch (IOException | JSONException | RuntimeException error) {
            return null;
        }
    }

    private static String readMetadata(File file) throws IOException {
        try (var input = new FileInputStream(file); var output = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[16 * 1024];
            int count;
            while ((count = input.read(buffer)) != -1) {
                if (output.size() + count > MAX_RECORD_BYTES) throw new IOException("分享记录过长。");
                output.write(buffer, 0, count);
            }
            return VaultText.decode(output.toByteArray());
        }
    }

    private static String optional(JSONObject record, String key) {
        Object value = record.opt(key);
        return value instanceof String string ? string : null;
    }

    private static boolean unfinished(String name, String prefix) {
        return name.startsWith(prefix) && VaultShareRules.validId(name.substring(prefix.length()));
    }

    private static File[] children(File directory) throws IOException {
        File[] entries = directory.listFiles();
        if (entries == null) throw new IOException("无法读取分享收件箱。");
        return entries;
    }

    private static void delete(File file) throws IOException {
        if (file.isDirectory() && file.getCanonicalFile().equals(file)) {
            for (File child : children(file)) delete(child);
        }
        if (!file.delete() && file.exists()) throw new IOException("无法清理分享暂存文件。");
    }

    private static void syncDirectory(File directory) throws IOException {
        try {
            var descriptor = Os.open(directory.getPath(), OsConstants.O_RDONLY, 0);
            try {
                if (!OsConstants.S_ISDIR(Os.fstat(descriptor).st_mode)) throw new IOException("分享收件箱目录无效。");
                Os.fsync(descriptor);
            } finally {
                Os.close(descriptor);
            }
        } catch (ErrnoException error) {
            throw new IOException("无法确认分享已保存。", error);
        }
    }
}
