package com.codereader.mobile;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertThrows;

import java.io.File;
import java.io.IOException;
import java.io.RandomAccessFile;
import java.nio.file.Files;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

public class VaultSyncSessionsTest {
    @Rule
    public TemporaryFolder temp = new TemporaryFolder();

    private final VaultSyncSessions.Binding binding = new VaultSyncSessions.Binding("vault", 10, "exchange", 20);
    private final VaultSyncSessions.Address address = new VaultSyncSessions.Address(binding, "vault", "notes/new.md");

    @Test
    public void requiresCasForVaultAndDetectsOccupiedOrChangedTargets() throws Exception {
        VaultSyncRules.Expected absent = new VaultSyncRules.Expected(true, null);
        VaultSyncRules.Expected matching = new VaultSyncRules.Expected(true, "version-1");
        VaultSyncRules.Expected unconditional = new VaultSyncRules.Expected(false, null);
        assertThrows(IllegalArgumentException.class, () -> unconditional.requireVaultCas("vault"));
        unconditional.requireVaultCas("exchange");
        absent.check(null);
        matching.check("version-1");
        assertEquals("SYNC_OCCUPIED", assertThrows(VaultSyncException.class, () -> absent.check("version-1")).code);
        assertEquals("SYNC_CHANGED", assertThrows(VaultSyncException.class, () -> matching.check("version-2")).code);
        assertEquals("SYNC_CHANGED", assertThrows(VaultSyncException.class, () -> matching.check(null)).code);
    }

    @Test
    public void readsAndWritesBoundedChunksIncludingHeaderOverwrite() throws Exception {
        VaultSyncSessions sessions = new VaultSyncSessions(temp.getRoot());
        VaultSyncSessions.Session write = sessions.openWrite(address, new VaultSyncRules.Expected(true, null));
        sessions.write(write, 0, new byte[] {1, 2, 3, 4});
        sessions.write(write, 4, new byte[] {5, 6});
        sessions.write(write, 2, new byte[] {9, 8});
        assertArrayEquals(new byte[] {1, 2, 9, 8, 5, 6}, Files.readAllBytes(write.file().toPath()));
        assertThrows(IllegalArgumentException.class, () -> sessions.write(write, 1L << 32, new byte[1]));
        assertThrows(IllegalArgumentException.class, () -> sessions.write(write, 0, new byte[262145]));
        assertThrows(IllegalArgumentException.class, () -> sessions.write(write, -1, new byte[1]));

        VaultSyncSessions.Session read = sessions.openRead(address, file -> {
            Files.write(file.toPath(), new byte[] {20, 21, 22, 23});
            return 4;
        });
        assertArrayEquals(new byte[] {21, 22}, sessions.read(read, 1, 2));
        assertThrows(IllegalArgumentException.class, () -> sessions.read(read, 3, 2));
        assertThrows(IllegalArgumentException.class, () -> sessions.read(read, 1L << 32, 1));
    }

    @Test
    public void clearsUnfinishedFilesAndRejectsChangedGrants() throws Exception {
        VaultSyncSessions sessions = new VaultSyncSessions(temp.getRoot());
        VaultSyncSessions.Session write = sessions.openWrite(address, new VaultSyncRules.Expected(true, null));
        VaultSyncSessions.Binding changed = new VaultSyncSessions.Binding("vault", 10, "exchange", 21);
        assertThrows(VaultSyncException.class, () -> sessions.require(write.token(), changed, true));
        assertFalse(write.file().exists());
        sessions.release(write.token());

        VaultSyncSessions.Session interrupted = sessions.openWrite(address, new VaultSyncRules.Expected(true, null));
        new VaultSyncSessions(temp.getRoot());
        assertFalse(interrupted.file().exists());
        assertThrows(IOException.class, () -> sessions.openRead(address, file -> {
            Files.write(file.toPath(), new byte[] {20});
            throw new IOException("读取中断");
        }));
        try (var paths = Files.walk(temp.getRoot().toPath())) {
            assertEquals(0, paths.filter(Files::isRegularFile).count());
        }
    }

    @Test
    public void readsLargeOffsetsWithoutTruncatingToAnInt() throws Exception {
        VaultSyncSessions sessions = new VaultSyncSessions(temp.getRoot());
        long offset = (1L << 32) + 7;
        VaultSyncSessions.Session read = sessions.openRead(address, file -> {
            try (RandomAccessFile sparse = new RandomAccessFile(file, "rw")) {
                sparse.seek(offset);
                sparse.write(new byte[] {3, 8});
            }
            return offset + 2;
        });
        assertArrayEquals(new byte[] {3, 8}, sessions.read(read, offset, 2));
        sessions.release(read.token());
    }

    @Test
    public void exchangeCanOnlyDeleteMissingBlobMarkersFromVisibleRoots() throws Exception {
        VaultSyncRules.requireExchangeMarker("devices/5a94950b-6dab-4cf7-b4b1-547c790728b7/missing-blobs/" + "a".repeat(64));
        assertThrows(IllegalArgumentException.class, () -> VaultSyncRules.requireExchangeMarker("devices/one/device.json"));
        assertThrows(IllegalArgumentException.class, () -> VaultSyncRules.parts("notes/.trash/a.md", false));
        assertThrows(IllegalArgumentException.class, () -> VaultSyncRules.parts("../notes", true));
        assertEquals(0, VaultSyncRules.parts("", true).length);
        assertEquals(true, VaultSyncRules.overlaps("primary:Library", "primary:library/assets"));
        assertEquals(true, VaultSyncRules.overlaps("primary:Library/Sync", "primary:Library"));
        assertEquals(false, VaultSyncRules.overlaps("primary:Library", "primary:Library Sync"));
    }

    @Test
    public void skipsPlatformNameConflictsWithoutAcceptingUnsafePaths() throws Exception {
        for (String path : new String[] {"Author: Title.md", "notes/a?.md", "folder*/a.md", "长".repeat(90) + ".md"}) {
            assertEquals(path, "SYNC_OCCUPIED", assertThrows(VaultSyncException.class, () -> VaultSyncRules.parts(path, false)).code);
        }
        for (String path : new String[] {"/a.md", "C:/a.md", "a\\b.md", "notes//a.md",
            "Author: Title/../a.md", "a?.md/.hidden/b.md", "notes/a" + (char) 0 + ".md"}) {
            assertThrows(path, IllegalArgumentException.class, () -> VaultSyncRules.parts(path, false));
        }
        assertArrayEquals(new String[] {"%2e%2e", "a.md"}, VaultSyncRules.parts("%2e%2e/a.md", false));
    }
}
