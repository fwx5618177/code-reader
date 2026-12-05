package com.codereader.mobile;

import android.content.ContentResolver;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.os.ParcelFileDescriptor;
import android.provider.DocumentsContract;
import android.provider.DocumentsContract.Document;
import android.system.ErrnoException;
import android.system.Os;
import android.system.OsConstants;
import android.system.StructStat;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileDescriptor;
import java.io.FileNotFoundException;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Comparator;
import java.util.List;

final class VaultDocumentTree implements VaultTrash.Access {
    private static final String PROVIDER = "com.android.externalstorage.documents";
    private static final String PRIMARY = "primary:";
    private static final int OBSIDIAN_DAILY_NOTES_LIMIT = 64 * 1024;
    private static final String OBSIDIAN_PROFILES_AMBIGUOUS =
        "找到多个 Obsidian 配置目录。请保留标准 .obsidian，或在副本中只保留要导入的配置目录。";
    private static final java.util.regex.Pattern INVALID_OBSIDIAN_PROFILE_CHARACTER =
        java.util.regex.Pattern.compile("[\\\\/:*?\"<>|\\x00-\\x1f\\x7f-\\x9f]");
    private static final String[] COLUMNS = {
        Document.COLUMN_DOCUMENT_ID, Document.COLUMN_DISPLAY_NAME, Document.COLUMN_MIME_TYPE,
        Document.COLUMN_FLAGS, Document.COLUMN_LAST_MODIFIED, Document.COLUMN_SIZE
    };

    record Entry(String id, String name, String mime, int flags, long modified, long size) {
        boolean folder() {
            return Document.MIME_TYPE_DIR.equals(mime);
        }

        boolean regular() {
            return mime != null && !folder() && (flags & Document.FLAG_VIRTUAL_DOCUMENT) == 0;
        }

        boolean supports(int required) {
            return (flags & required) == required;
        }
    }

    record FileEntry(String path, long modified, long size) {}

    record Listing(List<FileEntry> files, List<String> folders) {}

    record FileStamp(String identity, long size, String modified, String changed) {
        String value() {
            return identity + ":" + size + ":" + modified + ":" + changed;
        }

        boolean matchesAfterMove(FileStamp moved) {
            return identity.equals(moved.identity) && size == moved.size && modified.equals(moved.modified);
        }
    }

    private record Directory(String id, String prefix) {}

    private final ContentResolver resolver;
    final Uri uri;
    private final String rootId;

    VaultDocumentTree(ContentResolver resolver, Uri uri) {
        this.resolver = resolver;
        this.uri = uri;
        if (!PROVIDER.equals(uri.getAuthority()) || !DocumentsContract.isTreeUri(uri)) {
            throw new IllegalArgumentException("请选择设备内部存储中的文件夹。");
        }
        rootId = DocumentsContract.getTreeDocumentId(uri);
        // 只使用系统主存储。此卷禁止创建符号链接，第三方提供者和外接卷没有这个保证。
        if (!rootId.startsWith(PRIMARY) || !uri.equals(DocumentsContract.buildTreeDocumentUri(PROVIDER, rootId))) {
            throw new IllegalArgumentException("请选择设备内部存储中的文件夹。");
        }
        for (String segment : rootId.substring(PRIMARY.length()).split("/", -1)) {
            if (!VaultPath.validSegment(segment) || segment.startsWith(".")) {
                throw new IllegalArgumentException("请选择设备内部存储中的可见子文件夹。");
            }
        }
    }

    boolean overlaps(VaultDocumentTree other) {
        return VaultSyncRules.overlaps(rootId, other.rootId);
    }

    @Override
    public Entry root() throws IOException {
        try (Cursor cursor = resolver.query(document(rootId), COLUMNS, null, null, null)) {
            if (cursor == null || !cursor.moveToFirst()) throw new FileNotFoundException("文件夹已移动或被删除。");
            Entry root = entry(cursor);
            if (!rootId.equals(root.id) || !root.folder()) {
                throw new FileNotFoundException("文件夹已移动或被删除。");
            }
            return root;
        }
    }

    Listing list() throws IOException {
        List<FileEntry> files = new ArrayList<>();
        List<String> folders = new ArrayList<>();
        ArrayDeque<Directory> pending = new ArrayDeque<>();
        pending.add(new Directory(rootId, ""));
        while (!pending.isEmpty()) {
            Directory directory = pending.removeLast();
            try (Cursor cursor = children(directory.id)) {
                while (cursor.moveToNext()) {
                    Entry child = entry(cursor);
                    if (!directChild(directory.id, child) || child.name.startsWith(".")) continue;
                    String path = directory.prefix + child.name;
                    if (child.folder()) {
                        folders.add(path);
                        pending.add(new Directory(child.id, path + "/"));
                    } else if (child.regular() && (VaultText.supportedName(child.name) || !VaultPath.attachmentExtension(child.name).isEmpty())) {
                        files.add(new FileEntry(path, child.modified, child.size));
                    }
                }
            }
        }
        files.sort(Comparator.comparing(FileEntry::path));
        folders.sort(Comparator.naturalOrder());
        return new Listing(files, folders);
    }

    @Override
    public Entry parent(String[] path) throws IOException {
        Entry directory = root();
        for (int index = 0; index < path.length - 1; index++) {
            directory = child(directory, path[index]);
            if (directory == null || !directory.folder()) {
                throw new FileNotFoundException("文档所在的文件夹已移动或被删除。");
            }
        }
        return directory;
    }

    @Override
    public Entry child(Entry directory, String name) throws IOException {
        try (Cursor cursor = children(directory.id)) {
            while (cursor.moveToNext()) {
                Entry child = entry(cursor);
                if (!name.equals(child.name)) continue;
                if (!directChild(directory.id, child)) throw VaultSyncException.occupied();
                return child;
            }
            return null;
        }
    }

    @Override
    public List<Entry> visibleChildren(Entry directory) throws IOException {
        List<Entry> entries = new ArrayList<>();
        try (Cursor cursor = children(directory.id)) {
            while (cursor.moveToNext()) {
                Entry entry = entry(cursor);
                if (directChild(directory.id, entry) && !entry.name.startsWith(".") && (entry.folder() || entry.regular())) {
                    entries.add(entry);
                }
            }
        }
        entries.sort(Comparator.comparing(Entry::name));
        return entries;
    }

    @Override
    public List<Entry> internalChildren(Entry directory) throws IOException {
        List<Entry> entries = new ArrayList<>();
        try (Cursor cursor = children(directory.id)) {
            while (cursor.moveToNext()) entries.add(entry(cursor));
        }
        return entries;
    }

    byte[] read(Entry entry) throws IOException {
        file(entry, true);
        try (var input = openInput(entry)) {
            ByteArrayOutputStream bytes = new ByteArrayOutputStream();
            byte[] buffer = new byte[32 * 1024];
            int count;
            while ((count = input.read(buffer)) != -1) bytes.write(buffer, 0, count);
            return bytes.toByteArray();
        }
    }

    String readObsidianDailyNotes() throws IOException {
        return readObsidianDailyNotes(null);
    }

    String readObsidianDailyNotes(String profile) throws IOException {
        return readObsidianConfig("daily-notes.json", OBSIDIAN_DAILY_NOTES_LIMIT, "日记配置", "{}", profile);
    }

    String readObsidianBookmarks() throws IOException {
        return readObsidianBookmarks(null);
    }

    String readObsidianBookmarks(String profile) throws IOException {
        return readObsidianConfig("bookmarks.json", 4 * 1024 * 1024, "书签", null, profile);
    }

    String readObsidianAppearance(String profile) throws IOException {
        return readObsidianConfig("appearance.json", 64 * 1024, "外观设置", null, profile);
    }

    List<String> listObsidianProfiles() throws IOException {
        return obsidianProfiles(root()).stream().map(entry -> entry.name).collect(java.util.stream.Collectors.toList());
    }

    private String readObsidianConfig(String name, int limit, String label, String fallback, String profile) throws IOException {
        // 只读取固定的 Obsidian 设置文件，不放开普通文档接口的隐藏路径限制。
        Entry settings = obsidianDirectory(root(), profile);
        if (settings == null) return null;
        Entry config = child(settings, name);
        if (config == null) return fallback;
        if (!config.regular()) throw new IOException("Obsidian " + label + "不是普通文件。");

        try (var input = openInput(config)) {
            byte[] bytes = new byte[limit + 1];
            int size = 0;
            while (size < bytes.length) {
                int count = input.read(bytes, size, bytes.length - size);
                if (count < 0) break;
                size += count;
            }
            if (size > limit) throw new IOException("Obsidian " + label + "超过 " + (limit / 1024) + " KiB。");
            return VaultText.decode(Arrays.copyOf(bytes, size));
        } catch (CharacterCodingException error) {
            throw new IOException("Obsidian " + label + "不是有效的 UTF-8 文本。", error);
        }
    }

    private boolean hasObsidianConfig(Entry directory) throws IOException {
        return child(directory, "daily-notes.json") != null || child(directory, "bookmarks.json") != null ||
            child(directory, "appearance.json") != null || child(directory, "app.json") != null;
    }

    private List<Entry> obsidianProfiles(Entry root) throws IOException {
        Entry standard = child(root, ".obsidian");
        if (standard != null && !standard.folder()) throw new IOException("Obsidian 配置位置不是文件夹。");
        var profiles = new ArrayList<Entry>();
        int scanned = 0;
        for (Entry entry : internalChildren(root)) {
            if (!entry.folder() || !validObsidianProfileName(entry.name) || !directChild(root.id, entry)) continue;
            if (++scanned > 64) throw new IOException(OBSIDIAN_PROFILES_AMBIGUOUS);
            if (hasObsidianConfig(entry)) profiles.add(entry);
        }
        profiles.sort(java.util.Comparator.comparing(entry -> entry.name));
        if (standard != null) profiles.add(hasObsidianConfig(standard) ? 0 : profiles.size(), standard);
        return profiles;
    }

    private Entry obsidianDirectory(Entry root, String profile) throws IOException {
        List<Entry> profiles = obsidianProfiles(root);
        if (profile != null) {
            for (Entry entry : profiles) if (profile.equals(entry.name)) return entry;
            throw new IOException("Obsidian 配置目录已移除或不可用，请重新选择。");
        }
        if (profiles.isEmpty()) return null;
        Entry first = profiles.get(0);
        if (".obsidian".equals(first.name)) return first;
        if (profiles.size() > 1 && !".obsidian".equals(profiles.get(1).name)) throw new IOException(OBSIDIAN_PROFILES_AMBIGUOUS);
        return first;
    }

    private static boolean validObsidianProfileName(String name) {
        return name.length() > 1 && name.startsWith(".") && !name.startsWith("..") &&
            !".obsidian".equalsIgnoreCase(name) && name.getBytes(StandardCharsets.UTF_8).length <= 128 &&
            !name.endsWith(".") && !name.endsWith(" ") && !INVALID_OBSIDIAN_PROFILE_CHARACTER.matcher(name).find();
    }

    InputStream openAttachment(String[] parts) throws IOException {
        Entry entry = child(parent(parts), parts[parts.length - 1]);
        if (entry == null) throw new FileNotFoundException("附件已移动或被删除。");
        if (!entry.regular()) throw new IOException("无法打开该附件。");
        return openInput(entry);
    }

    String revision(Entry entry) throws IOException {
        return revision(entry, null);
    }

    @Override
    public String revision(Entry entry, FileStamp expected) throws IOException {
        file(entry, false);
        try (var input = openInput(entry)) {
            if (expected != null && !expected.equals(stamp(input.getFD(), entry.modified))) throw VaultSyncException.changed();
            MessageDigest digest = VaultText.digest();
            byte[] buffer = new byte[32 * 1024];
            int count;
            while ((count = input.read(buffer)) != -1) digest.update(buffer, 0, count);
            if (expected != null && !expected.equals(stamp(input.getFD(), entry.modified))) throw VaultSyncException.changed();
            return VaultText.hex(digest.digest());
        }
    }

    @Override
    public FileStamp stamp(Entry entry) throws IOException {
        file(entry, false);
        try (var input = openInput(entry)) {
            return stamp(input.getFD(), entry.modified);
        }
    }

    @Override
    public String directoryIdentity(Entry directory) throws IOException {
        try (ParcelFileDescriptor descriptor = resolver.openFileDescriptor(document(directory.id), "r")) {
            if (descriptor == null) throw new IOException("系统未提供可校验的文件夹描述符。");
            StructStat stat = Os.fstat(descriptor.getFileDescriptor());
            if (!OsConstants.S_ISDIR(stat.st_mode)) throw new FileNotFoundException("文件夹已移动或被删除。");
            return stat.st_dev + ":" + stat.st_ino;
        } catch (ErrnoException error) {
            throw new IOException("无法读取文件夹身份。", error);
        }
    }

    FileStamp copySnapshot(Entry entry, String expected, File destination) throws IOException {
        file(entry, false);
        try (var input = openInput(entry); FileOutputStream output = new FileOutputStream(destination)) {
            FileStamp before = stamp(input.getFD(), entry.modified);
            if (expected != null && !expected.equals(before.value())) throw VaultSyncException.changed();
            long size = copy(input, output);
            if (size != before.size || !before.equals(stamp(input.getFD(), entry.modified))) {
                throw VaultSyncException.changed();
            }
            return before;
        }
    }

    private ParcelFileDescriptor.AutoCloseInputStream openInput(Entry entry) throws IOException {
        ParcelFileDescriptor descriptor = resolver.openFileDescriptor(document(entry.id), "r");
        if (descriptor == null) throw new IOException("无法打开文档。");
        try {
            ensureRegular(descriptor);
            return new ParcelFileDescriptor.AutoCloseInputStream(descriptor);
        } catch (IOException error) {
            try {
                descriptor.close();
            } catch (IOException closeError) {
                error.addSuppressed(closeError);
            }
            throw error;
        }
    }

    void write(Entry entry, InputStream input) throws IOException {
        file(entry, false);
        ParcelFileDescriptor descriptor = resolver.openFileDescriptor(document(entry.id), "wt");
        if (descriptor == null) throw new IOException("无法打开暂存文档。");
        try (var output = new ParcelFileDescriptor.AutoCloseOutputStream(descriptor)) {
            ensureRegular(descriptor);
            copy(input, output);
            output.getFD().sync();
        }
    }

    private static long copy(InputStream input, OutputStream output) throws IOException {
        byte[] buffer = new byte[64 * 1024];
        long size = 0;
        int count;
        while ((count = input.read(buffer)) != -1) {
            output.write(buffer, 0, count);
            size += count;
        }
        return size;
    }

    Entry stage(Entry directory, String name) throws IOException {
        Entry entry = createFile(directory, name, "application/octet-stream");
        if (!entry.supports(Document.FLAG_SUPPORTS_RENAME | Document.FLAG_SUPPORTS_DELETE | Document.FLAG_SUPPORTS_WRITE)) {
            throw new IOException("此文件夹不支持安全写入。");
        }
        return entry;
    }

    @Override
    public VaultTrash.Origin readTrashOrigin(Entry metadata) throws IOException {
        try (var input = openInput(metadata)) {
            return VaultTrashMetadata.read(input);
        }
    }

    @Override
    public void writeTrashOrigin(Entry bucket, VaultTrash.Origin origin) throws IOException {
        byte[] metadata = VaultTrashMetadata.write(origin);
        Entry entry = createFile(bucket, VaultTrash.METADATA, "application/json");
        write(entry, new ByteArrayInputStream(metadata));
    }

    private Entry createFile(Entry directory, String name, String mimeType) throws IOException {
        if (!directory.supports(Document.FLAG_DIR_SUPPORTS_CREATE)) {
            throw new IOException("此文件夹不支持创建文档。");
        }
        Uri created = DocumentsContract.createDocument(resolver, document(directory.id), mimeType, name);
        if (created == null) throw new IOException("无法创建暂存文档。");
        return exactResult(directory, name, created, false);
    }

    @Override
    public Entry createDirectory(Entry parent, String name) throws IOException {
        if (!parent.supports(Document.FLAG_DIR_SUPPORTS_CREATE)) throw new IOException("此文件夹不支持创建子目录。");
        Uri created = DocumentsContract.createDocument(resolver, document(parent.id), Document.MIME_TYPE_DIR, name);
        if (created == null) throw new IOException("无法创建文件夹。");
        return exactResult(parent, name, created, true);
    }

    @Override
    public Entry rename(Entry directory, Entry file, String name) throws IOException {
        file(file, false);
        return renameDocument(directory, file, name, false);
    }

    @Override
    public Entry renameDirectory(Entry parent, Entry directory, String name) throws IOException {
        return renameDocument(parent, directory, name, true);
    }

    private Entry renameDocument(Entry parent, Entry entry, String name, boolean folder) throws IOException {
        if (!entry.supports(Document.FLAG_SUPPORTS_RENAME)) throw new IOException("此文档不支持安全重命名。");
        Uri result = DocumentsContract.renameDocument(resolver, document(entry.id), name);
        if (result == null) throw new IOException("无法重命名文档。");
        return exactResult(parent, name, result, folder);
    }

    @Override
    public Entry move(Entry sourceParent, Entry entry, Entry destinationParent) throws IOException {
        file(entry, false);
        return moveDocument(sourceParent, entry, destinationParent, false);
    }

    @Override
    public Entry moveDirectory(Entry sourceParent, Entry directory, Entry destinationParent) throws IOException {
        return moveDocument(sourceParent, directory, destinationParent, true);
    }

    private Entry moveDocument(Entry sourceParent, Entry entry, Entry destinationParent, boolean folder) throws IOException {
        if (!entry.supports(Document.FLAG_SUPPORTS_MOVE)) throw new IOException("此文档不支持安全移动。");
        Uri result = DocumentsContract.moveDocument(resolver, document(entry.id), document(sourceParent.id), document(destinationParent.id));
        if (result == null) throw new IOException("无法移动文档。");
        return exactResult(destinationParent, entry.name, result, folder);
    }

    void delete(Entry entry) throws IOException {
        file(entry, false);
        if (!entry.name.startsWith(".code-reader-")) {
            throw new IOException("无法清理暂存文档。");
        }
        deleteRegular(entry);
    }

    void deleteRegular(Entry entry) throws IOException {
        file(entry, false);
        if (!entry.supports(Document.FLAG_SUPPORTS_DELETE)
            || !DocumentsContract.deleteDocument(resolver, document(entry.id))) {
            throw new IOException("无法删除文档。");
        }
    }

    private Entry exactResult(Entry directory, String name, Uri result, boolean folder) throws IOException {
        if (!document(directory.id + "/" + name).equals(result)) throw VaultSyncException.occupied();
        Entry entry = child(directory, name);
        if (entry == null || (folder ? !entry.folder() : !entry.regular())) {
            throw new IOException("设备未按指定名称保存文档。");
        }
        return entry;
    }

    private Uri document(String id) {
        return DocumentsContract.buildDocumentUriUsingTree(uri, id);
    }

    private Cursor children(String directoryId) throws IOException {
        Uri children = DocumentsContract.buildChildDocumentsUriUsingTree(uri, directoryId);
        Cursor cursor = resolver.query(children, COLUMNS, null, null, null);
        if (cursor == null) throw new IOException("无法读取文件夹内容。");
        return cursor;
    }

    private static Entry entry(Cursor cursor) {
        return new Entry(cursor.getString(0), cursor.getString(1), cursor.getString(2), cursor.getInt(3),
            cursor.getLong(4), cursor.getLong(5));
    }

    private static boolean directChild(String directoryId, Entry child) {
        return child.name != null && VaultPath.validSegment(child.name) && (directoryId + "/" + child.name).equals(child.id);
    }

    private static void file(Entry entry, boolean visible) throws IOException {
        if (entry == null) throw new FileNotFoundException("文档已移动或被删除。");
        if (!entry.regular() || (visible && entry.name.startsWith("."))) {
            throw new IOException("无法将此内容作为文本文档打开。");
        }
    }

    private static void ensureRegular(ParcelFileDescriptor descriptor) throws IOException {
        try {
            if (!OsConstants.S_ISREG(Os.fstat(descriptor.getFileDescriptor()).st_mode)) {
                throw new IOException("此内容不是普通文件。");
            }
        } catch (ErrnoException error) {
            throw new IOException("无法读取文档属性。", error);
        }
    }

    private static FileStamp stamp(FileDescriptor descriptor, long providerModified) throws IOException {
        try {
            StructStat stat = Os.fstat(descriptor);
            if (!OsConstants.S_ISREG(stat.st_mode)) throw VaultSyncException.occupied();
            String identity = stat.st_dev + ":" + stat.st_ino;
            if (Build.VERSION.SDK_INT >= 27) {
                return new FileStamp(identity, stat.st_size, stat.st_mtim.tv_sec + "." + stat.st_mtim.tv_nsec,
                    stat.st_ctim.tv_sec + "." + stat.st_ctim.tv_nsec);
            }
            return new FileStamp(identity, stat.st_size, stat.st_mtime + "." + providerModified, Long.toString(stat.st_ctime));
        } catch (ErrnoException error) {
            throw new IOException("无法读取同步文件的版本。", error);
        }
    }
}
