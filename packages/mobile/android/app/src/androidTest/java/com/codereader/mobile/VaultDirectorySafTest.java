package com.codereader.mobile;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;
import static org.junit.Assume.assumeTrue;

import android.content.ContentResolver;
import android.net.Uri;
import android.provider.DocumentsContract;
import android.provider.DocumentsContract.Document;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import java.io.ByteArrayInputStream;
import java.io.FileNotFoundException;
import java.util.UUID;
import org.junit.Test;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public class VaultDirectorySafTest {
    @Test
    public void preservesExternalStorageDirectoryIdentityAndChildrenAcrossRenameAndMove() throws Exception {
        String treeUri = InstrumentationRegistry.getArguments().getString("qaTree");
        assumeTrue("本用例要求用系统文件选择器授权独立的 QA 目录。", treeUri != null);
        Uri selected = Uri.parse(treeUri);
        ContentResolver resolver = InstrumentationRegistry.getInstrumentation().getTargetContext().getContentResolver();
        Uri root = DocumentsContract.buildDocumentUriUsingTree(selected, DocumentsContract.getTreeDocumentId(selected));
        String fixture = "VaultDirectoryQA-" + UUID.randomUUID();
        Uri fixtureUri = DocumentsContract.createDocument(resolver, root, Document.MIME_TYPE_DIR, fixture);
        assertNotNull(fixtureUri);
        try {
            VaultDocumentTree tree = new VaultDocumentTree(resolver, selected);
            VaultFileManagement manager = new VaultFileManagement(tree);
            String source = fixture + "/原目录";
            String renamed = fixture + "/新名称";
            String archive = fixture + "/归档";
            String moved = archive + "/新名称";
            manager.createDirectory(source);
            manager.createDirectory(archive);
            String identity = manager.directoryIdentity(source);

            assertFalse(manager.relocateDirectory(source, archive, identity));
            assertTrue(manager.relocateDirectory(source, renamed, identity));
            assertEquals(identity, manager.directoryIdentity(renamed));
            assertThrows(FileNotFoundException.class, () -> manager.directoryIdentity(source));

            manager.createDirectory(source);
            assertFalse(manager.relocateDirectory(source, fixture + "/过时操作", identity));
            assertThrows(IllegalArgumentException.class, () -> manager.relocateDirectory(renamed, renamed + "/新名称", identity));
            manager.createDirectory(renamed + "/子目录");
            var parent = tree.parent(VaultPath.visibleParts(renamed + "/子目录/sample.bin"));
            var binary = tree.stage(parent, "sample.bin");
            byte[] bytes = {0, (byte) 0xff, 9};
            tree.write(binary, new ByteArrayInputStream(bytes));

            assertTrue(manager.relocateDirectory(renamed, moved, identity));
            assertEquals(identity, manager.directoryIdentity(moved));
            assertThrows(FileNotFoundException.class, () -> manager.directoryIdentity(renamed));
            var movedParent = tree.parent(VaultPath.visibleParts(moved + "/子目录/sample.bin"));
            assertEquals(VaultText.revision(bytes), tree.revision(tree.child(movedParent, "sample.bin")));
        } finally {
            assertTrue(DocumentsContract.deleteDocument(resolver, fixtureUri));
        }
    }
}
