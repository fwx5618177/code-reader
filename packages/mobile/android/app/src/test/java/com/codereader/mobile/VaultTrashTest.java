package com.codereader.mobile;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

public class VaultTrashTest {
    private static final String LEGACY = "610293a8-4b17-4c5d-9126-c2ab9fbb3545";
    private static final byte[] BINARY = {0, (byte) 0xff, 9};

    @Rule
    public TemporaryFolder temp = new TemporaryFolder();

    @Test
    public void archivesAndRestoresOriginalFileBytesWithoutReplacingAConflict() throws Exception {
        var disk = new VaultFileManagementTest.Disk(temp.getRoot().toPath());
        var trash = new VaultTrash(disk);
        Path original = Files.createDirectory(disk.root.resolve("笔记")).resolve("图.png");
        Files.write(original, BINARY);
        assertFalse(trash.trash("笔记/图.png", "file", "过期修订"));
        assertTrue(trash.list().isEmpty());
        assertTrue(trash.trash("笔记/图.png", "file", VaultText.revision(BINARY)));
        assertFalse(Files.exists(original));
        var item = trash.list().get(0);
        assertEquals("笔记/图.png", item.originalPath());
        assertTrue(item.id().startsWith("cr-"));
        assertTrue(item.deletedAt() > 0);
        assertArrayEquals(BINARY, Files.readAllBytes(disk.root.resolve(".trash/" + item.id() + "/item/图.png")));

        Files.write(original, new byte[] {3});
        assertEquals("conflict", trash.restore(item.id(), null).outcome());
        assertArrayEquals(new byte[] {3}, Files.readAllBytes(original));
        Files.delete(original);
        assertEquals("笔记/图.png", trash.restore(item.id(), null).path());
        assertArrayEquals(BINARY, Files.readAllBytes(original));
        assertEquals("missing", trash.restore(item.id(), "").outcome());
        assertTrue(trash.list().isEmpty());
    }

    @Test
    public void restoresDirectoryWithOpaqueChildrenAndEmptyFoldersAfterOriginalParentDisappears() throws Exception {
        var disk = new VaultFileManagementTest.Disk(temp.getRoot().toPath());
        var trash = new VaultTrash(disk);
        Path directory = Files.createDirectories(disk.root.resolve("原父/目录"));
        Files.createDirectory(directory.resolve("空"));
        Files.write(directory.resolve(".内容"), BINARY);
        var manager = new VaultFileManagement(disk);
        String identity = manager.directoryIdentity("原父/目录");

        assertFalse(trash.trash("原父/目录", "directory", "过期身份"));
        assertTrue(trash.trash("原父/目录", "directory", identity));
        Files.delete(disk.root.resolve("原父"));
        var item = trash.list().get(0);
        assertEquals("directory", item.kind());
        assertThrows(IOException.class, () -> trash.restore(item.id(), null));
        assertThrows(IllegalArgumentException.class, () -> trash.restore(item.id(), "../越界"));
        assertEquals("目录", trash.restore(item.id(), "").path());
        assertEquals(identity, manager.directoryIdentity("目录"));
        assertTrue(Files.isDirectory(disk.root.resolve("目录/空")));
        assertArrayEquals(BINARY, Files.readAllBytes(disk.root.resolve("目录/.内容")));
    }

    @Test
    public void ignoresPartialAndUnknownBucketsAndRequiresExplicitDestinationForLegacyBuckets() throws Exception {
        var disk = new VaultFileManagementTest.Disk(temp.getRoot().toPath());
        var trash = new VaultTrash(disk);
        Path legacy = Files.createDirectories(disk.root.resolve(".trash/" + LEGACY));
        Files.write(legacy.resolve("旧数据.bin"), BINARY);
        Files.createDirectories(disk.root.resolve(".trash/cr-" + LEGACY + "/item"));
        Files.createDirectories(disk.root.resolve(".trash/unknown/item"));
        Files.write(disk.root.resolve(".trash/cr-" + LEGACY + "/item/错名.md"), BINARY);
        var trashRoot = disk.child(disk.root(), ".trash");
        disk.writeTrashOrigin(disk.child(trashRoot, "cr-" + LEGACY), new VaultTrash.Origin("原名.md", 123));
        Files.createSymbolicLink(disk.root.resolve(".trash/110293a8-4b17-4c5d-9126-c2ab9fbb3545"), legacy);

        var items = trash.list();
        assertEquals(1, items.size());
        assertEquals(LEGACY, items.get(0).id());
        assertNull(items.get(0).originalPath());
        assertThrows(IOException.class, () -> trash.restore(LEGACY, null));
        assertThrows(IllegalArgumentException.class, () -> trash.restore("../" + LEGACY, ""));
        assertEquals("旧数据.bin", trash.restore(LEGACY, "").path());
        assertArrayEquals(BINARY, Files.readAllBytes(disk.root.resolve("旧数据.bin")));
    }

    @Test
    public void retainsSourceWhenOriginCannotBeVerifiedAndHidesUnpublishedBucket() throws Exception {
        var disk = new VaultFileManagementTest.Disk(temp.getRoot().toPath());
        var trash = new VaultTrash(disk);
        Files.write(disk.root.resolve("原件.md"), BINARY);
        disk.corruptTrashOrigin = true;

        assertThrows(IOException.class, () -> trash.trash("原件.md", "file", VaultText.revision(BINARY)));
        assertArrayEquals(BINARY, Files.readAllBytes(disk.root.resolve("原件.md")));
        assertTrue(trash.list().isEmpty());
    }

    @Test
    public void refusesToArchiveAReplacementFileWithTheOldSyncStamp() throws Exception {
        var disk = new VaultFileManagementTest.Disk(temp.getRoot().toPath());
        var trash = new VaultTrash(disk);
        var parent = disk.root();
        Path file = disk.root.resolve("原件.md");
        Files.write(file, BINARY);
        var source = disk.child(parent, "原件.md");
        var original = disk.stamp(source);
        Files.move(file, disk.root.resolve("备份.md"));
        Files.write(file, new byte[] {1});

        var error = assertThrows(VaultSyncException.class, () -> trash.archiveSync("原件.md", parent, source, original));
        assertEquals("SYNC_CHANGED", error.code);
        assertArrayEquals(new byte[] {1}, Files.readAllBytes(file));
        assertTrue(trash.list().isEmpty());
    }
}
