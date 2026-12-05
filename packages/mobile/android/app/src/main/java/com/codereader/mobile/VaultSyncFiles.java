package com.codereader.mobile;

import com.codereader.mobile.VaultDocumentTree.Entry;
import com.codereader.mobile.VaultDocumentTree.FileStamp;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.List;

final class VaultSyncFiles {
    record Info(String name, String kind, String stamp, long size) {}

    private final VaultDocumentTree tree;
    private final VaultFilePublication publication;

    VaultSyncFiles(VaultDocumentTree tree, VaultWriteJournal journal) {
        this.tree = tree;
        this.publication = new VaultFilePublication(tree, journal);
    }

    List<Info> list(String path) throws IOException {
        String[] parts = VaultSyncRules.parts(path, true);
        Entry directory = directory(parts, parts.length, false);
        List<Info> result = new ArrayList<>();
        if (directory == null) return result;
        for (Entry child : tree.visibleChildren(directory)) {
            try {
                result.add(info(child));
            } catch (FileNotFoundException error) {
                // 该文件在列举完成后已删除，后续重新扫描时从磁盘读取最新状态。
            }
        }
        return result;
    }

    Info stat(String path) throws IOException {
        String[] parts = VaultSyncRules.parts(path, true);
        Entry entry = lookup(parts);
        if (entry == null) return null;
        if (!entry.folder()) VaultFilePublication.requireReplaceable(entry);
        try {
            return info(entry);
        } catch (FileNotFoundException error) {
            return null;
        }
    }

    long copyRead(String path, String expected, File destination) throws IOException {
        String[] parts = VaultSyncRules.parts(path, false);
        Entry entry = lookup(parts);
        if (entry == null) throw VaultSyncException.missing();
        if (!entry.regular()) throw VaultSyncException.occupied();
        try {
            FileStamp snapshot = tree.copySnapshot(entry, expected, destination);
            Entry latest = lookup(parts);
            if (latest == null || !latest.regular() || !snapshot.equals(tree.stamp(latest))) throw VaultSyncException.changed();
            return snapshot.size();
        } catch (FileNotFoundException error) {
            throw VaultSyncException.changed();
        }
    }

    void checkWrite(String path, VaultSyncRules.Expected expected) throws IOException {
        String[] parts = VaultSyncRules.parts(path, false);
        requireExpected(expected, lookup(parts));
    }

    void commit(String path, VaultSyncRules.Expected expected, File source, VaultFilePublication.Authority authority) throws IOException {
        String[] parts = VaultSyncRules.parts(path, false);
        requireExpected(expected, lookup(parts));
        String revision = revision(source);
        authority.check();
        Entry parent = directory(parts, parts.length - 1, true);
        try (FileInputStream input = new FileInputStream(source)) {
            publication.publish(path, parent, parts[parts.length - 1], input, revision,
                current -> requireExpected(expected, current), authority);
        }
    }

    void remove(String path, String role, VaultSyncRules.Expected expected) throws IOException {
        if ("exchange".equals(role)) VaultSyncRules.requireExchangeMarker(path);
        String[] parts = VaultSyncRules.parts(path, false);
        Entry parent = directory(parts, parts.length - 1, false);
        if (parent == null) return;
        String name = parts[parts.length - 1];
        Entry current = tree.child(parent, name);
        if (current == null) return;
        FileStamp stamp = requireExpected(expected, current);
        if ("exchange".equals(role)) {
            if (stamp.size() != 0) throw VaultSyncException.occupied();
            tree.deleteRegular(current);
            return;
        }

        new VaultTrash(tree).archiveSync(path, parent, current, stamp);
    }

    private Info info(Entry entry) throws IOException {
        if (entry.folder()) return new Info(entry.name(), "directory", "directory:" + entry.modified(), 0);
        FileStamp stamp = tree.stamp(entry);
        return new Info(entry.name(), "file", stamp.value(), stamp.size());
    }

    private Entry lookup(String[] parts) throws IOException {
        if (parts.length == 0) return tree.root();
        Entry parent = directory(parts, parts.length - 1, false);
        return parent == null ? null : tree.child(parent, parts[parts.length - 1]);
    }

    private Entry directory(String[] parts, int length, boolean create) throws IOException {
        Entry directory = tree.root();
        for (int index = 0; index < length; index++) {
            String segment = parts[index];
            Entry child = tree.child(directory, segment);
            if (child == null && create) {
                try {
                    child = tree.createDirectory(directory, segment);
                } catch (VaultSyncException error) {
                    child = tree.child(directory, segment);
                    if (child == null) throw error;
                }
            }
            if (child == null) return null;
            if (!child.folder()) throw VaultSyncException.occupied();
            directory = child;
        }
        return directory;
    }

    private FileStamp requireExpected(VaultSyncRules.Expected expected, Entry entry) throws IOException {
        VaultFilePublication.requireReplaceable(entry);
        try {
            FileStamp stamp = entry == null ? null : tree.stamp(entry);
            expected.check(stamp == null ? null : stamp.value());
            return stamp;
        } catch (FileNotFoundException error) {
            throw VaultSyncException.changed();
        }
    }

    private static String revision(File source) throws IOException {
        MessageDigest digest = VaultText.digest();
        try (FileInputStream input = new FileInputStream(source)) {
            byte[] bytes = new byte[64 * 1024];
            int count;
            while ((count = input.read(bytes)) != -1) digest.update(bytes, 0, count);
        }
        return VaultText.hex(digest.digest());
    }
}
