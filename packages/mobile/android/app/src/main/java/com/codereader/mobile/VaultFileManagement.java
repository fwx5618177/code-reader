package com.codereader.mobile;

import com.codereader.mobile.VaultDocumentTree.Entry;
import com.codereader.mobile.VaultDocumentTree.FileStamp;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.util.List;

final class VaultFileManagement {
    interface Access {
        Entry parent(String[] parts) throws IOException;
        Entry child(Entry directory, String name) throws IOException;
        List<Entry> visibleChildren(Entry directory) throws IOException;
        Entry createDirectory(Entry parent, String name) throws IOException;
        Entry rename(Entry directory, Entry file, String name) throws IOException;
        Entry move(Entry sourceParent, Entry file, Entry destinationParent) throws IOException;
        Entry renameDirectory(Entry parent, Entry directory, String name) throws IOException;
        Entry moveDirectory(Entry sourceParent, Entry directory, Entry destinationParent) throws IOException;
        String directoryIdentity(Entry directory) throws IOException;
        FileStamp stamp(Entry file) throws IOException;
        String revision(Entry file, FileStamp expected) throws IOException;
    }

    private final Access tree;

    VaultFileManagement(Access tree) {
        this.tree = tree;
    }

    void createDirectory(String path) throws IOException {
        String[] parts = VaultPath.visibleParts(path);
        String name = leaf(parts);
        VaultText.validateWritableName(name);
        Entry parent = tree.parent(parts);
        Entry existing = tree.child(parent, name);
        if (existing != null && existing.folder()) return;
        if (existing != null || caseCollision(parent, name)) throw VaultSyncException.occupied();
        tree.createDirectory(parent, name);
    }

    String revision(String path) throws IOException {
        String[] parts = VaultPath.visibleParts(path);
        String name = leaf(parts);
        if (!supported(name)) throw new IllegalArgumentException("此文件类型暂不支持版本校验。");
        Entry parent = tree.parent(parts);
        Entry original = requireFile(parent, name);
        FileStamp stamp = tree.stamp(original);
        // 分别核对打开的文件描述符和目录中的当前路径，拒绝在读取期间被替换的文件。
        String revision = tree.revision(original, stamp);
        Entry current = requireFile(tree.parent(parts), name);
        if (!stamp.equals(tree.stamp(current))) throw new IOException("文件在校验期间发生变化，请重试。");
        return revision;
    }

    String directoryIdentity(String path) throws IOException {
        String[] parts = VaultPath.visibleParts(path);
        Entry directory = tree.child(tree.parent(parts), leaf(parts));
        if (directory == null || !directory.folder()) throw new FileNotFoundException("文件夹已移动或被删除。");
        return tree.directoryIdentity(directory);
    }

    boolean relocateDirectory(String path, String target, String expectedIdentity) throws IOException {
        String[] from = VaultPath.visibleParts(path);
        String[] to = VaultPath.visibleParts(target);
        String name = leaf(from);
        String targetName = leaf(to);
        VaultText.validateWritableName(targetName);

        Entry parent;
        Entry source;
        try {
            parent = tree.parent(from);
            source = tree.child(parent, name);
        } catch (FileNotFoundException error) {
            return false;
        }
        if (source == null || !source.folder()) return false;
        if (target.startsWith(path + "/")) throw new IllegalArgumentException("无法将文件夹移动到自身子目录。");

        Entry destination = tree.parent(to);
        if (destination.id().equals(source.id()) || destination.id().startsWith(source.id() + "/")) {
            throw new IllegalArgumentException("无法将文件夹移动到自身子目录。");
        }
        boolean rename = parent.id().equals(destination.id());
        if (!rename && !name.equals(targetName)) throw new IllegalArgumentException("请分开移动和重命名文件夹。");
        // 系统可能自动给同名目录加编号，提前检查名称，提交后核对目标路径和目录身份。
        if (occupied(destination, targetName)) return false;
        Entry latest;
        try {
            if (!expectedIdentity.equals(tree.directoryIdentity(source))) return false;
            if (occupied(destination, targetName)) return false;
            latest = tree.child(parent, name);
            if (latest == null || !latest.folder() || !expectedIdentity.equals(tree.directoryIdentity(latest))) return false;
        } catch (FileNotFoundException error) {
            return false;
        }

        Entry result;
        try {
            result = rename ? tree.renameDirectory(parent, latest, targetName) : tree.moveDirectory(parent, latest, destination);
        } catch (FileNotFoundException error) {
            return false;
        } catch (IOException | IllegalStateException error) {
            if (tree.child(parent, name) != null && occupied(destination, targetName)) return false;
            if (error instanceof VaultSyncException) {
                throw new IOException("系统文件提供方未按指定路径移动文件夹，请刷新目录确认实际名称。", error);
            }
            throw error;
        }
        Entry moved = tree.child(destination, targetName);
        if (moved == null || !moved.folder() || !moved.id().equals(result.id())) {
            throw new IOException("移动后无法确认原文件夹身份，请刷新目录后重试。");
        }
        String actualIdentity = tree.directoryIdentity(moved);
        if (!expectedIdentity.equals(actualIdentity)) {
            IOException mismatch = new IOException("移动时原文件夹被替换，请刷新目录并核对原位置和目标位置。");
            try {
                // 文件提供方按路径提交操作。若旧路径仍空闲，尝试归还此次被移走的目录。
                if (!occupied(parent, name)) {
                    Entry current = tree.child(destination, targetName);
                    if (current != null && current.folder() && current.id().equals(moved.id())
                        && actualIdentity.equals(tree.directoryIdentity(current))) {
                        Entry restored = rename ? tree.renameDirectory(destination, current, name)
                            : tree.moveDirectory(destination, current, parent);
                        if (!actualIdentity.equals(tree.directoryIdentity(restored))) {
                            mismatch.addSuppressed(new IOException("无法确认归还目录的身份。"));
                        }
                    }
                }
            } catch (IOException | IllegalStateException error) {
                mismatch.addSuppressed(error);
            }
            throw mismatch;
        }
        return true;
    }

    boolean relocate(String path, String target, String expectedRevision) throws IOException {
        String[] from = VaultPath.visibleParts(path);
        String[] to = VaultPath.visibleParts(target);
        String name = leaf(from);
        String targetName = leaf(to);
        if (!supported(name)) {
            throw new IllegalArgumentException("此文件类型暂不支持移动或重命名。");
        }
        if (!suffix(name).equals(suffix(targetName))) throw new IllegalArgumentException("请保留原文件扩展名。");
        VaultText.validateWritableName(targetName);

        Entry parent;
        Entry original;
        try {
            parent = tree.parent(from);
            original = tree.child(parent, name);
        } catch (FileNotFoundException error) {
            return false;
        }
        if (original == null || !original.regular()) return false;

        Entry destination = tree.parent(to);
        boolean rename = parent.id().equals(destination.id());
        if (!rename && !name.equals(targetName)) {
            throw new IllegalArgumentException("请分开移动和重命名文件。");
        }
        // 系统文件提供方可能自动给同名文件加编号，只改大小写也按名称冲突处理。
        if (occupied(destination, targetName)) return false;

        FileStamp stamp;
        try {
            stamp = tree.stamp(original);
            if (expectedRevision != null && !expectedRevision.equals(tree.revision(original, stamp))) return false;
            if (occupied(destination, targetName)) return false;
            if (!stamp.equals(tree.stamp(original))) return false;
        } catch (FileNotFoundException | VaultSyncException error) {
            return false;
        }
        Entry moved;
        try {
            moved = rename ? tree.rename(parent, original, targetName) : tree.move(parent, original, destination);
        } catch (FileNotFoundException error) {
            return false;
        } catch (IOException | IllegalStateException error) {
            if (tree.child(parent, name) != null && occupied(destination, targetName)) return false;
            if (error instanceof VaultSyncException) {
                throw new IOException("系统文件提供方未按指定路径移动文件，请刷新目录确认实际名称。", error);
            }
            throw error;
        }
        if (!stamp.identity().equals(tree.stamp(moved).identity())) {
            throw new IOException("移动后无法确认原文件身份，请刷新目录后重试。");
        }
        return true;
    }

    boolean occupied(Entry directory, String name) throws IOException {
        try {
            return tree.child(directory, name) != null || caseCollision(directory, name);
        } catch (VaultSyncException error) {
            return true;
        }
    }

    private Entry requireFile(Entry parent, String name) throws IOException {
        Entry file = tree.child(parent, name);
        if (file == null) throw new FileNotFoundException("文件已移动或被删除。");
        if (!file.regular()) throw new IOException("无法校验非普通文件。");
        return file;
    }

    private static boolean supported(String name) {
        return VaultText.supportedName(name) || !VaultPath.attachmentExtension(name).isEmpty();
    }

    private boolean caseCollision(Entry directory, String name) throws IOException {
        return tree.visibleChildren(directory).stream().anyMatch((entry) -> entry.name().equalsIgnoreCase(name));
    }

    private static String leaf(String[] parts) {
        return parts[parts.length - 1];
    }

    private static String suffix(String name) {
        int dot = name.lastIndexOf('.');
        return dot < 0 ? "" : name.substring(dot);
    }
}
