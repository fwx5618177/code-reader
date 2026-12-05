package com.codereader.mobile;

import com.codereader.mobile.VaultDocumentTree.Entry;
import com.codereader.mobile.VaultDocumentTree.FileStamp;
import java.io.FileInputStream;
import java.io.IOException;

final class VaultShareImport {
    private VaultShareImport() {}

    static void copy(VaultDocumentTree tree, VaultWriteJournal journal, String path, VaultShareInbox.Source source,
                     VaultFilePublication.Authority authority) throws IOException {
        String[] parts = VaultShareRules.destination(path);
        String name = parts[parts.length - 1];
        Entry parent = tree.parent(parts);
        Entry existing = tree.child(parent, name);
        var file = source.metadata();
        if (existing != null) {
            if (!existing.regular()) throw VaultSyncException.occupied();
            FileStamp stamp = tree.stamp(existing);
            if (stamp.size() != file.size() || !file.revision().equals(tree.revision(existing, stamp))) {
                throw VaultSyncException.occupied();
            }
            Entry current = tree.child(tree.parent(parts), name);
            if (current == null || !current.regular() || !stamp.equals(tree.stamp(current))) throw VaultSyncException.changed();
            authority.check();
            return;
        }

        var management = new VaultFileManagement(tree);
        try (FileInputStream input = new FileInputStream(source.payload())) {
            new VaultFilePublication(tree, journal).publish(path, parent, name, input, file.revision(), current -> {
                if (current != null || management.occupied(parent, name)) throw VaultSyncException.occupied();
            }, authority);
        }
    }
}
