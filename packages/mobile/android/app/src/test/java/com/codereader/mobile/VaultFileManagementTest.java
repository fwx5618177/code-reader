package com.codereader.mobile;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import com.codereader.mobile.VaultDocumentTree.Entry;
import com.codereader.mobile.VaultDocumentTree.FileStamp;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.nio.file.attribute.BasicFileAttributes;
import java.util.ArrayList;
import java.util.List;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

public class VaultFileManagementTest {
    @Rule
    public TemporaryFolder temp = new TemporaryFolder();

    @Test
    public void createsOnlyTheNamedDirectoryAndRejectsHiddenAndOccupiedPaths() throws Exception {
        Disk disk = new Disk(temp.getRoot().toPath());
        VaultFileManagement manager = new VaultFileManagement(disk);
        manager.createDirectory("笔记");
        manager.createDirectory("笔记");
        manager.createDirectory("笔记/空");
        assertTrue(Files.isDirectory(disk.root.resolve("笔记/空")));
        assertThrows(FileNotFoundException.class, () -> manager.createDirectory("不存在/子目录"));
        assertThrows(IllegalArgumentException.class, () -> manager.createDirectory("笔记/.隐藏"));
        assertThrows(IllegalArgumentException.class, () -> manager.createDirectory("../其他"));
        Files.write(disk.root.resolve("笔记/占用"), bytes("已存在"));
        assertThrows(IOException.class, () -> manager.createDirectory("笔记/占用"));
        assertArrayEquals(bytes("已存在"), Files.readAllBytes(disk.root.resolve("笔记/占用")));
    }

    @Test
    public void renamesAndMovesThroughSingleProviderOperationsWithoutChangingBytes() throws Exception {
        Disk disk = new Disk(temp.getRoot().toPath());
        VaultFileManagement manager = new VaultFileManagement(disk);
        byte[] text = {(byte) 0xef, (byte) 0xbb, (byte) 0xbf, 'a', '\r', '\n'};
        Files.write(disk.root.resolve("原文.MD"), text);
        Files.createDirectory(disk.root.resolve("归档"));

        assertTrue(manager.relocate("原文.MD", "标题.MD", VaultText.revision(text)));
        assertEquals(1, disk.renames);
        assertEquals(0, disk.moves);
        assertFalse(Files.exists(disk.root.resolve("原文.MD")));
        assertArrayEquals(text, Files.readAllBytes(disk.root.resolve("标题.MD")));

        byte[] attachment = {0, (byte) 0xff, 9};
        Files.write(disk.root.resolve("图.PNG"), attachment);
        assertTrue(manager.relocate("图.PNG", "归档/图.PNG", null));
        assertEquals(1, disk.renames);
        assertEquals(1, disk.moves);
        assertFalse(Files.exists(disk.root.resolve("图.PNG")));
        assertArrayEquals(attachment, Files.readAllBytes(disk.root.resolve("归档/图.PNG")));
    }

    @Test
    public void conflictsLeaveSourceAndTargetUntouched() throws Exception {
        Disk disk = new Disk(temp.getRoot().toPath());
        VaultFileManagement manager = new VaultFileManagement(disk);
        Files.write(disk.root.resolve("source.md"), bytes("新版本"));
        Files.write(disk.root.resolve("existing.md"), bytes("其他文件"));
        assertFalse(manager.relocate("source.md", "existing.md", null));
        assertFalse(manager.relocate("source.md", "SOURCE.md", null));
        assertFalse(manager.relocate("source.md", "new.md", "失效版本"));
        assertFalse(manager.relocate("不存在.md", "new.md", null));
        assertThrows(IllegalArgumentException.class, () -> manager.relocate("source.md", "new.MD", null));
        assertThrows(IllegalArgumentException.class, () -> manager.relocate("source.md", "../new.md", null));
        Files.createDirectory(disk.root.resolve("目标"));
        assertThrows(IllegalArgumentException.class, () -> manager.relocate("source.md", "目标/new.md", null));
        assertArrayEquals(bytes("新版本"), Files.readAllBytes(disk.root.resolve("source.md")));
        assertArrayEquals(bytes("其他文件"), Files.readAllBytes(disk.root.resolve("existing.md")));
        assertEquals(0, disk.renames);
        assertEquals(0, disk.moves);
    }

    @Test
    public void computesRevisionForBinaryAttachmentAndChecksItOnMove() throws Exception {
        Disk disk = new Disk(temp.getRoot().toPath());
        VaultFileManagement manager = new VaultFileManagement(disk);
        byte[] attachment = {0, (byte) 0xff, 9};
        Files.write(disk.root.resolve("图.PNG"), attachment);

        String revision = manager.revision("图.PNG");
        assertEquals("b4ec1bf04a7e3de9d482e31cbc9ede6742ebd9649c6d2b952a2bde4e17e0976b", revision);
        assertTrue(manager.relocate("图.PNG", "新图.PNG", revision));
        assertEquals(revision, manager.revision("新图.PNG"));
        assertThrows(FileNotFoundException.class, () -> manager.revision("图.PNG"));
        assertThrows(IllegalArgumentException.class, () -> manager.revision(".hidden.png"));
    }

    @Test
    public void rejectsRevisionWhenAttachmentAtThePathIsReplaced() throws Exception {
        Disk disk = new Disk(temp.getRoot().toPath());
        VaultFileManagement manager = new VaultFileManagement(disk);
        Path attachment = disk.root.resolve("图.PNG");
        Files.write(attachment, new byte[] {0, (byte) 0xff, 9});
        disk.replaceAfterRevision = Files.write(disk.root.resolve("替换.png"), new byte[] {7, 8, 9});

        assertThrows(IOException.class, () -> manager.revision("图.PNG"));
        assertArrayEquals(new byte[] {7, 8, 9}, Files.readAllBytes(attachment));
    }

    @Test
    public void relocatingAnEmptyDirectoryPreservesIdentityAtTheExactTarget() throws Exception {
        Disk disk = new Disk(temp.getRoot().toPath());
        VaultFileManagement manager = new VaultFileManagement(disk);
        Files.createDirectory(disk.root.resolve("空目录"));
        String identity = manager.directoryIdentity("空目录");

        assertTrue(manager.relocateDirectory("空目录", "新名称", identity));
        assertEquals(identity, manager.directoryIdentity("新名称"));
        assertFalse(Files.exists(disk.root.resolve("空目录")));
        assertTrue(Files.isDirectory(disk.root.resolve("新名称")));
        assertFalse(manager.relocateDirectory("空目录", "过时操作", identity));
    }

    @Test
    public void movesEntireDirectoryIncludingHiddenAndUnsupportedFiles() throws Exception {
        Disk disk = new Disk(temp.getRoot().toPath());
        VaultFileManagement manager = new VaultFileManagement(disk);
        Files.createDirectories(disk.root.resolve("笔记/子目录"));
        Files.createDirectory(disk.root.resolve("归档"));
        Files.write(disk.root.resolve("笔记/.配置"), bytes("隐藏内容"));
        Files.write(disk.root.resolve("笔记/子目录/数据.bin"), new byte[] {0, (byte) 0xff});
        String identity = manager.directoryIdentity("笔记");

        assertTrue(manager.relocateDirectory("笔记", "归档/笔记", identity));
        assertEquals(identity, manager.directoryIdentity("归档/笔记"));
        assertArrayEquals(bytes("隐藏内容"), Files.readAllBytes(disk.root.resolve("归档/笔记/.配置")));
        assertArrayEquals(new byte[] {0, (byte) 0xff}, Files.readAllBytes(disk.root.resolve("归档/笔记/子目录/数据.bin")));
        assertFalse(Files.exists(disk.root.resolve("笔记")));
    }

    @Test
    public void directoryConflictsLeaveExistingTargetsAndReplacementSourceUntouched() throws Exception {
        Disk disk = new Disk(temp.getRoot().toPath());
        VaultFileManagement manager = new VaultFileManagement(disk);
        Path source = Files.createDirectory(disk.root.resolve("Source"));
        Path original = disk.root.resolve("其原名");
        Path existing = Files.createDirectory(disk.root.resolve("目标"));
        String oldIdentity = manager.directoryIdentity("Source");

        assertFalse(manager.relocateDirectory("Source", "目标", oldIdentity));
        assertFalse(manager.relocateDirectory("Source", "source", oldIdentity));
        Files.move(source, original);
        Files.createDirectory(source);
        Files.write(source.resolve("替换.md"), bytes("替换内容"));
        assertFalse(manager.relocateDirectory("Source", "新名称", oldIdentity));
        assertTrue(Files.isDirectory(existing));
        assertArrayEquals(bytes("替换内容"), Files.readAllBytes(source.resolve("替换.md")));
        assertFalse(Files.exists(disk.root.resolve("新名称")));
    }

    @Test
    public void rejectsMovingDirectoryIntoItsOwnSubtreeOrOutsideVisiblePaths() throws Exception {
        Disk disk = new Disk(temp.getRoot().toPath());
        VaultFileManagement manager = new VaultFileManagement(disk);
        Files.createDirectories(disk.root.resolve("原目录/子目录"));
        Files.createDirectory(disk.root.resolve("归档"));
        String identity = manager.directoryIdentity("原目录");

        assertThrows(IllegalArgumentException.class, () -> manager.directoryIdentity(""));
        assertThrows(IllegalArgumentException.class, () -> manager.relocateDirectory("原目录", "../原目录", identity));
        assertThrows(IllegalArgumentException.class, () -> manager.relocateDirectory("原目录", ".隐藏", identity));
        assertThrows(IllegalArgumentException.class, () -> manager.relocateDirectory("原目录", "原目录/原目录", identity));
        assertThrows(IllegalArgumentException.class, () -> manager.relocateDirectory("原目录", "原目录/子目录/原目录", identity));
        assertThrows(IllegalArgumentException.class, () -> manager.relocateDirectory("原目录", "归档/新名称", identity));
        assertTrue(Files.isDirectory(disk.root.resolve("原目录/子目录")));
    }

    @Test
    public void rejectsSuccessWhenProviderReturnsDirectoryAtAnotherPath() throws Exception {
        Disk disk = new Disk(temp.getRoot().toPath());
        VaultFileManagement manager = new VaultFileManagement(disk);
        Files.createDirectory(disk.root.resolve("原目录"));
        disk.renameAs = "其他名称";
        String identity = manager.directoryIdentity("原目录");

        assertThrows(IOException.class, () -> manager.relocateDirectory("原目录", "目标", identity));
        assertFalse(Files.exists(disk.root.resolve("目标")));
        assertTrue(Files.isDirectory(disk.root.resolve("其他名称")));
    }

    @Test
    public void returnsAReplacementDirectoryMovedByTheProviderWhenTheOriginalNameIsFree() throws Exception {
        Disk disk = new Disk(temp.getRoot().toPath());
        VaultFileManagement manager = new VaultFileManagement(disk);
        Files.createDirectory(disk.root.resolve("原目录"));
        Files.write(disk.root.resolve("原目录/原件.txt"), bytes("原件"));
        disk.replaceBeforeDirectoryRename = Files.createDirectory(disk.root.resolve("替代目录"));
        Files.write(disk.replaceBeforeDirectoryRename.resolve("替代.txt"), bytes("替代"));
        String identity = manager.directoryIdentity("原目录");

        assertThrows(IOException.class, () -> manager.relocateDirectory("原目录", "目标", identity));
        assertArrayEquals(bytes("替代"), Files.readAllBytes(disk.root.resolve("原目录/替代.txt")));
        assertArrayEquals(bytes("原件"), Files.readAllBytes(disk.root.resolve("原件移出/原件.txt")));
        assertFalse(Files.exists(disk.root.resolve("目标")));
    }

    @Test
    public void leavesBothDirectoriesWhenTheOriginalNameWasReoccupied() throws Exception {
        Disk disk = new Disk(temp.getRoot().toPath());
        VaultFileManagement manager = new VaultFileManagement(disk);
        Files.createDirectory(disk.root.resolve("原目录"));
        disk.replaceBeforeDirectoryRename = Files.createDirectory(disk.root.resolve("替代目录"));
        Files.write(disk.replaceBeforeDirectoryRename.resolve("替代.txt"), bytes("替代"));
        disk.reoccupyAfterDirectoryRename = true;
        String identity = manager.directoryIdentity("原目录");

        assertThrows(IOException.class, () -> manager.relocateDirectory("原目录", "目标", identity));
        assertArrayEquals(bytes("后来创建"), Files.readAllBytes(disk.root.resolve("原目录/新建.txt")));
        assertArrayEquals(bytes("替代"), Files.readAllBytes(disk.root.resolve("目标/替代.txt")));
    }

    private static byte[] bytes(String text) {
        return text.getBytes(StandardCharsets.UTF_8);
    }

    static final class Disk implements VaultTrash.Access {
        final Path root;
        Path replaceAfterRevision;
        Path replaceBeforeDirectoryRename;
        boolean reoccupyAfterDirectoryRename;
        boolean corruptTrashOrigin;
        String renameAs;
        int renames;
        int moves;

        Disk(Path root) {
            this.root = root;
        }

        @Override
        public Entry parent(String[] parts) throws IOException {
            Path parent = root;
            for (int index = 0; index < parts.length - 1; index++) parent = parent.resolve(parts[index]);
            if (!Files.isDirectory(parent)) throw new FileNotFoundException();
            return entry(parent);
        }

        @Override
        public Entry root() throws IOException {
            return entry(root);
        }

        @Override
        public Entry child(Entry parent, String name) throws IOException {
            return visibleChildren(parent).stream().filter((entry) -> entry.name().equals(name)).findFirst().orElse(null);
        }

        @Override
        public List<Entry> visibleChildren(Entry directory) throws IOException {
            return internalChildren(directory);
        }

        @Override
        public List<Entry> internalChildren(Entry directory) throws IOException {
            List<Entry> entries = new ArrayList<>();
            try (var paths = Files.newDirectoryStream(Path.of(directory.id()))) {
                for (Path path : paths) entries.add(entry(path));
            }
            return entries;
        }

        @Override
        public VaultTrash.Origin readTrashOrigin(Entry entry) throws IOException {
            List<String> lines = Files.readAllLines(Path.of(entry.id()), StandardCharsets.UTF_8);
            return lines.size() == 2 ? new VaultTrash.Origin(lines.get(0), Long.parseLong(lines.get(1))) : null;
        }

        @Override
        public void writeTrashOrigin(Entry bucket, VaultTrash.Origin origin) throws IOException {
            Files.write(Path.of(bucket.id()).resolve("origin.json"),
                bytes(corruptTrashOrigin ? "损坏" : origin.originalPath() + "\n" + origin.deletedAt()));
        }

        @Override
        public Entry createDirectory(Entry parent, String name) throws IOException {
            return entry(Files.createDirectory(Path.of(parent.id()).resolve(name)));
        }

        @Override
        public Entry rename(Entry parent, Entry source, String name) throws IOException {
            renames++;
            return entry(Files.move(Path.of(source.id()), Path.of(parent.id()).resolve(name)));
        }

        @Override
        public Entry move(Entry parent, Entry source, Entry destination) throws IOException {
            moves++;
            return entry(Files.move(Path.of(source.id()), Path.of(destination.id()).resolve(source.name())));
        }

        @Override
        public FileStamp stamp(Entry file) throws IOException {
            BasicFileAttributes attributes = Files.readAttributes(Path.of(file.id()), BasicFileAttributes.class);
            return new FileStamp(attributes.fileKey().toString(), attributes.size(), attributes.lastModifiedTime().toString(), "");
        }

        @Override
        public String revision(Entry file, FileStamp expected) throws IOException {
            Path path = Path.of(file.id());
            if (!expected.equals(stamp(file))) throw new IOException("文件已更改");
            String revision = VaultText.revision(Files.readAllBytes(path));
            if (replaceAfterRevision != null) Files.move(replaceAfterRevision, path, StandardCopyOption.REPLACE_EXISTING);
            return revision;
        }

        @Override
        public String directoryIdentity(Entry directory) throws IOException {
            return stamp(directory).identity();
        }

        @Override
        public Entry renameDirectory(Entry parent, Entry source, String name) throws IOException {
            Path original = Path.of(source.id());
            boolean replaced = replaceBeforeDirectoryRename != null;
            if (replaced) {
                Files.move(original, root.resolve("原件移出"));
                Files.move(replaceBeforeDirectoryRename, original);
                replaceBeforeDirectoryRename = null;
            }
            Entry renamed = rename(parent, source, renameAs == null ? name : renameAs);
            if (replaced && reoccupyAfterDirectoryRename) {
                Files.createDirectory(original);
                Files.write(original.resolve("新建.txt"), bytes("后来创建"));
            }
            return renamed;
        }

        @Override
        public Entry moveDirectory(Entry parent, Entry source, Entry destination) throws IOException {
            return move(parent, source, destination);
        }

        private Entry entry(Path path) throws IOException {
            BasicFileAttributes attributes = Files.readAttributes(path, BasicFileAttributes.class, LinkOption.NOFOLLOW_LINKS);
            String mime = attributes.isDirectory() ? "vnd.android.document/directory" : attributes.isRegularFile() ? "application/octet-stream" : null;
            return new Entry(path.toString(), path.getFileName().toString(), mime, 0, attributes.lastModifiedTime().toMillis(), attributes.size());
        }
    }
}
