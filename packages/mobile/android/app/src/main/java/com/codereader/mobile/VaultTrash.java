package com.codereader.mobile;

import com.codereader.mobile.VaultDocumentTree.Entry;
import com.codereader.mobile.VaultDocumentTree.FileStamp;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.nio.charset.CharacterCodingException;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.UUID;
import java.util.regex.Pattern;

final class VaultTrash {
    private static final String TRASH = ".trash";
    private static final String ITEM = "item";
    static final String METADATA = "origin.json";
    private static final Pattern ID = Pattern.compile("(?:cr-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}");

    interface Access extends VaultFileManagement.Access {
        Entry root() throws IOException;
        List<Entry> internalChildren(Entry directory) throws IOException;
        Origin readTrashOrigin(Entry metadata) throws IOException;
        void writeTrashOrigin(Entry bucket, Origin origin) throws IOException;
    }

    record Item(String id, String name, String kind, String originalPath, long deletedAt) {}

    record RestoreResult(String outcome, String path) {}

    record Origin(String originalPath, long deletedAt) {}

    private record Archived(Item item, Entry holder, Entry payload) {}

    private record Version(String directory, FileStamp file) {
        boolean matchesMoved(Version moved) {
            return file == null ? directory.equals(moved.directory) : moved.file != null && file.matchesAfterMove(moved.file);
        }
    }

    private final Access tree;
    private final VaultFileManagement management;

    VaultTrash(Access tree) {
        this.tree = tree;
        management = new VaultFileManagement(tree);
    }

    List<Item> list() throws IOException {
        Entry root = trashRoot(false);
        List<Item> items = new ArrayList<>();
        if (root == null) return items;
        for (Entry bucket : tree.internalChildren(root)) {
            Archived entry = archived(root, bucket);
            if (entry != null) items.add(entry.item);
        }
        items.sort(Comparator.comparingLong(Item::deletedAt).reversed().thenComparing(Item::id));
        return items;
    }

    boolean trash(String path, String kind, String expected) throws IOException {
        String[] parts = VaultPath.visibleParts(path);
        boolean folder = switch (kind) {
            case "directory" -> true;
            case "file" -> false;
            default -> throw new IllegalArgumentException("无效的回收内容类型。");
        };
        Entry parent;
        Entry source;
        Version version;
        try {
            parent = tree.parent(parts);
            source = tree.child(parent, parts[parts.length - 1]);
            if (source == null || !(folder ? source.folder() : source.regular())) return false;
            version = version(source);
            String actual = folder ? version.directory : tree.revision(source, version.file);
            if (!expected.equals(actual)) return false;
        } catch (FileNotFoundException | VaultSyncException error) {
            return false;
        }
        return archive(path, parent, source, version);
    }

    void archiveSync(String path, Entry parent, Entry source, FileStamp stamp) throws IOException {
        if (!archive(path, parent, source, new Version(null, stamp)) && tree.child(parent, source.name()) != null) {
            throw VaultSyncException.changed();
        }
    }

    RestoreResult restore(String id, String directory) throws IOException {
        if (!ID.matcher(id).matches()) throw new IllegalArgumentException("无效的回收站条目。");
        Entry root = trashRoot(false);
        Archived entry = root == null ? null : archived(root, childIfSafe(root, id));
        if (entry == null) return new RestoreResult("missing", null);
        String target = directory;
        if (target == null) {
            String original = entry.item.originalPath;
            if (original == null) throw new IOException("此条目没有原路径，请选择恢复文件夹。");
            target = original.substring(0, Math.max(0, original.lastIndexOf('/')));
        }
        String name = entry.item.name;
        String path = target.isEmpty() ? name : target + "/" + name;
        String[] parts = VaultPath.visibleParts(path);
        Entry destination;
        try {
            destination = tree.parent(parts);
        } catch (FileNotFoundException error) {
            throw new IOException("恢复文件夹已移动或删除，请另选一个文件夹。", error);
        }
        Version version;
        try {
            version = version(entry.payload);
        } catch (FileNotFoundException error) {
            return new RestoreResult("missing", null);
        }
        if (moveChecked(entry.holder, entry.payload, destination, version)) return new RestoreResult("restored", path);
        return new RestoreResult(childIfSafe(entry.holder, name) == null ? "missing" : "conflict", null);
    }

    private boolean archive(String path, Entry parent, Entry source, Version version) throws IOException {
        Entry trash = trashRoot(true);
        Entry bucket = tree.createDirectory(trash, "cr-" + UUID.randomUUID());
        Entry holder = tree.createDirectory(bucket, ITEM);
        Origin origin = new Origin(path, System.currentTimeMillis());
        // 原路径先持久化并复读。中断留下的空桶不会出现在回收站里。
        tree.writeTrashOrigin(bucket, origin);
        Origin verified = verifiedOrigin(bucket, tree.internalChildren(bucket));
        if (!origin.equals(verified)) throw new IOException("回收站原路径校验失败，原内容未移动。");
        return moveChecked(parent, source, holder, version);
    }

    private boolean moveChecked(Entry parent, Entry source, Entry destination, Version expected) throws IOException {
        String name = source.name();
        if (management.occupied(destination, name)) return false;
        Entry latest = tree.child(parent, name);
        if (latest == null || latest.folder() != source.folder() || !usable(latest)) return false;
        try {
            if (!expected.equals(version(latest))) return false;
        } catch (FileNotFoundException error) {
            return false;
        }

        Entry result;
        try {
            result = move(parent, latest, destination);
        } catch (IOException | IllegalStateException error) {
            boolean hasSource = tree.child(parent, name) != null;
            boolean hasDestination = management.occupied(destination, name);
            if (hasSource && hasDestination) return false;
            if (error instanceof FileNotFoundException && !hasSource && !hasDestination) return false;
            throw error;
        }
        Entry moved = tree.child(destination, name);
        if (moved == null || !directChild(destination, result) || !moved.id().equals(result.id()) || moved.folder() != source.folder()) {
            throw new IOException("设备未按指定路径移动回收内容。");
        }
        Version actual = version(moved);
        if (expected.matchesMoved(actual)) return true;

        IOException mismatch = new IOException("移动期间原内容已变化，请刷新并检查原位置和回收站。");
        try {
            // 若系统移动了同时出现的替代内容，只在原位置仍空闲时尝试归还。
            Entry current = tree.child(destination, name);
            if (current != null && !management.occupied(parent, name) && actual.equals(version(current))) {
                Entry returned = move(destination, current, parent);
                if (actual.matchesMoved(version(returned))) return false;
            }
        } catch (IOException | IllegalStateException error) {
            mismatch.addSuppressed(error);
        }
        throw mismatch;
    }

    private Entry move(Entry parent, Entry source, Entry destination) throws IOException {
        return source.folder() ? tree.moveDirectory(parent, source, destination) : tree.move(parent, source, destination);
    }

    private Version version(Entry entry) throws IOException {
        return entry.folder() ? new Version(tree.directoryIdentity(entry), null) : new Version(null, tree.stamp(entry));
    }

    private Entry trashRoot(boolean create) throws IOException {
        Entry root = tree.root();
        Entry trash = create ? tree.child(root, TRASH) : childIfSafe(root, TRASH);
        if (trash == null && create) return tree.createDirectory(root, TRASH);
        if (trash != null && !trash.folder()) {
            if (create) throw VaultSyncException.occupied();
            return null;
        }
        return trash;
    }

    private Archived archived(Entry root, Entry bucket) throws IOException {
        if (bucket == null || !directChild(root, bucket) || !bucket.folder() || !ID.matcher(bucket.name()).matches()) return null;
        try {
            List<Entry> contents = tree.internalChildren(bucket);
            if (!bucket.name().startsWith("cr-")) {
                Entry payload = singlePayload(bucket, contents);
                return payload == null ? null : new Archived(item(bucket, payload, null, timestamp(bucket.modified())), bucket, payload);
            }

            Origin origin = verifiedOrigin(bucket, contents);
            if (origin == null) return null;
            Entry holder = named(contents, ITEM);
            Entry payload = singlePayload(holder, tree.internalChildren(holder));
            if (payload == null || !origin.originalPath.substring(origin.originalPath.lastIndexOf('/') + 1).equals(payload.name())) return null;
            return new Archived(item(bucket, payload, origin.originalPath, origin.deletedAt), holder, payload);
        } catch (FileNotFoundException | VaultSyncException error) {
            return null;
        }
    }

    private Origin verifiedOrigin(Entry bucket, List<Entry> contents) throws IOException {
        if (contents.size() != 2) return null;
        Entry metadata = named(contents, METADATA);
        Entry holder = named(contents, ITEM);
        if (metadata == null || !metadata.regular() || !directChild(bucket, metadata)
            || holder == null || !holder.folder() || !directChild(bucket, holder)) return null;
        Origin origin = tree.readTrashOrigin(metadata);
        if (origin == null || timestamp(origin.deletedAt) != origin.deletedAt) return null;
        try {
            VaultPath.visibleParts(origin.originalPath);
            VaultText.encode(origin.originalPath);
            return origin;
        } catch (CharacterCodingException | IllegalArgumentException error) {
            return null;
        }
    }

    private Entry childIfSafe(Entry parent, String name) throws IOException {
        try {
            return tree.child(parent, name);
        } catch (VaultSyncException error) {
            return null;
        }
    }

    private static Entry named(List<Entry> entries, String name) {
        return entries.stream().filter(entry -> name.equals(entry.name())).findFirst().orElse(null);
    }

    private static Entry singlePayload(Entry holder, List<Entry> children) {
        if (children.size() != 1) return null;
        Entry child = children.get(0);
        return usable(child) && directChild(holder, child) && !child.name().startsWith(".") ? child : null;
    }

    private static boolean directChild(Entry parent, Entry child) {
        return child.name() != null && VaultPath.validSegment(child.name()) && (parent.id() + "/" + child.name()).equals(child.id());
    }

    private static boolean usable(Entry entry) {
        return entry.folder() || entry.regular();
    }

    private static long timestamp(long value) {
        return value >= 0 && value <= 8_640_000_000_000_000L ? value : 0;
    }

    private static Item item(Entry bucket, Entry payload, String originalPath, long deletedAt) {
        return new Item(bucket.name(), payload.name(), payload.folder() ? "directory" : "file", originalPath, deletedAt);
    }
}
