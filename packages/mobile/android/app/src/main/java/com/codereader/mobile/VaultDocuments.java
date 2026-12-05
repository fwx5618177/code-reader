package com.codereader.mobile;

import com.codereader.mobile.VaultDocumentTree.Entry;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;

final class VaultDocuments {
    record Snapshot(String content, String revision) {}

    record WriteResult(String revision, Snapshot current) {}

    private final VaultDocumentTree tree;
    private final VaultFilePublication publication;

    VaultDocuments(VaultDocumentTree tree, VaultWriteJournal journal) {
        this.tree = tree;
        this.publication = new VaultFilePublication(tree, journal);
    }

    Snapshot read(String path) throws IOException {
        String[] parts = VaultText.path(path);
        return snapshot(tree.child(tree.parent(parts), parts[parts.length - 1]));
    }

    Map<String, String> readSearchBatch(List<String> paths) throws IOException {
        Entry root = tree.root();
        Map<String, Map<String, Entry>> directories = new HashMap<>();
        Map<String, String> results = new LinkedHashMap<>();
        for (String path : paths) {
            String[] parts = VaultText.path(path);
            try {
                Entry entry = root;
                for (String part : parts) {
                    if (entry == null || !entry.folder()) {
                        entry = null;
                        break;
                    }
                    Map<String, Entry> children = directories.get(entry.id());
                    if (children == null) {
                        children = new HashMap<>();
                        for (Entry child : tree.visibleChildren(entry)) children.put(child.name(), child);
                        directories.put(entry.id(), children);
                    }
                    entry = children.get(part);
                }
                if (entry != null && entry.regular()) results.put(path, VaultText.decode(tree.read(entry)));
            } catch (IOException error) {
                // 某个原文件已移动或无法解码时，继续读取同一批次的其他文件。
            }
        }
        return results;
    }

    WriteResult write(String path, String content, String expected) throws IOException {
        String[] parts = VaultText.path(path);
        String name = parts[parts.length - 1];
        Entry directory = tree.parent(parts);
        byte[] bytes = VaultText.encode(content);
        String revision = VaultText.revision(bytes);
        VaultText.validateWritableName(name);

        Entry previous = tree.child(directory, name);
        String previousRevision = previous == null ? null : tree.revision(previous);
        if (!Objects.equals(expected, previousRevision)) return new WriteResult(null, optionalSnapshot(previous));
        if (revision.equals(previousRevision)) return new WriteResult(revision, null);
        try {
            publication.publish(path, directory, name, new ByteArrayInputStream(bytes), revision, latest -> {
                if (!Objects.equals(expected, latest == null ? null : tree.revision(latest))) throw VaultSyncException.changed();
            }, () -> {});
            return new WriteResult(revision, null);
        } catch (VaultSyncException error) {
            Entry latest = tree.child(directory, name);
            if (latest != null && !latest.regular()) throw error;
            return new WriteResult(null, optionalSnapshot(latest));
        }
    }

    void recover() throws IOException {
        publication.recover();
    }

    private Snapshot snapshot(Entry entry) throws IOException {
        byte[] bytes = tree.read(entry);
        return new Snapshot(VaultText.decode(bytes), VaultText.revision(bytes));
    }

    private Snapshot optionalSnapshot(Entry entry) throws IOException {
        return entry == null ? null : snapshot(entry);
    }
}
