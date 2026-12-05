package com.codereader.mobile;

import android.provider.DocumentsContract.Document;
import com.codereader.mobile.VaultDocumentTree.Entry;
import com.codereader.mobile.VaultWriteJournal.Pending;
import java.io.IOException;
import java.io.InputStream;
import java.util.Objects;

// 文本保存和同步共用发布事务；目标文件只在暂存内容通过校验后才被移动。
final class VaultFilePublication {
    @FunctionalInterface
    interface Guard {
        void check(Entry entry) throws IOException;
    }

    @FunctionalInterface
    interface Authority {
        void check() throws IOException;
    }

    private final VaultDocumentTree tree;
    private final VaultWriteJournal journal;

    VaultFilePublication(VaultDocumentTree tree, VaultWriteJournal journal) {
        this.tree = tree;
        this.journal = journal;
    }

    void publish(String path, Entry directory, String name, InputStream input, String revision,
                 Guard guard, Authority authority) throws IOException {
        Entry previous = tree.child(directory, name);
        requireReplaceable(previous);
        guard.check(previous);
        String original = previous == null ? null : tree.revision(previous);
        guard.check(tree.child(directory, name));

        Pending pending = new Pending(path, original, revision);
        journal.save(pending);
        try {
            Entry stage = tree.stage(directory, pending.stage());
            tree.write(stage, input);
            if (!revision.equals(tree.revision(stage))) throw new IOException("暂存内容校验失败。");

            Entry latest = tree.child(directory, name);
            requireReplaceable(latest);
            guard.check(latest);
            String latestRevision = latest == null ? null : tree.revision(latest);
            if (!Objects.equals(original, latestRevision)) throw original == null ? VaultSyncException.occupied() : VaultSyncException.changed();
            guard.check(tree.child(directory, name));
            authority.check();
            if (latest != null) {
                Entry backup = tree.rename(directory, latest, pending.backup());
                if (!original.equals(tree.revision(backup))) throw VaultSyncException.changed();
            }
            if (tree.child(directory, name) != null) throw VaultSyncException.occupied();

            journal.save(pending.readyToPublish());
            authority.check();
            Entry published = tree.rename(directory, stage, name);
            if (!revision.equals(tree.revision(published))) throw new IOException("已保存内容校验失败。");
            recover();
        } catch (IOException | RuntimeException error) {
            try {
                recover();
            } catch (IOException | RuntimeException recoveryError) {
                error.addSuppressed(recoveryError);
                throw new IOException(recoveryError.getMessage(), error);
            }
            throw error;
        }
    }

    static void requireReplaceable(Entry entry) throws IOException {
        if (entry != null && (!entry.regular() || !entry.supports(Document.FLAG_SUPPORTS_RENAME | Document.FLAG_SUPPORTS_DELETE))) {
            throw VaultSyncException.occupied();
        }
    }

    void recover() throws IOException {
        Pending pending = journal.read();
        if (pending == null) return;
        String[] parts = VaultPath.visibleParts(pending.path());
        String name = parts[parts.length - 1];
        Entry directory = tree.parent(parts);
        Entry backup = tree.child(directory, pending.backup());
        if (backup != null) {
            Entry target = tree.child(directory, name);
            // 未发布时恢复原件。仅在确认新旧字节都符合日志时清除备份。
            if (target == null) {
                tree.rename(directory, backup, name);
            } else if (pending.publishing() && pending.revision().equals(tree.revision(target))
                && Objects.equals(pending.original(), tree.revision(backup))) {
                tree.delete(backup);
            } else {
                throw new IOException("文档在保存期间被其他应用修改。原文件仍保留在 " + pending.backup() + "。");
            }
        }
        Entry stage = tree.child(directory, pending.stage());
        if (stage != null) tree.delete(stage);
        journal.clear();
    }
}
