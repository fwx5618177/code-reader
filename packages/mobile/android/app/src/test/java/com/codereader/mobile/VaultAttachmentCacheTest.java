package com.codereader.mobile;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.nio.file.Files;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

public class VaultAttachmentCacheTest {
    @Rule
    public TemporaryFolder temp = new TemporaryFolder();

    @Test
    public void validatesAttachmentAndTextPathsSeparately() {
        assertArrayEquals(new String[] {"素材", "封面.SVG"}, VaultPath.visibleParts("素材/封面.SVG"));
        assertEquals("svg", VaultPath.attachmentExtension("封面.SVG"));
        assertEquals("epub", VaultPath.attachmentExtension("book.epub"));
        assertEquals("", VaultPath.attachmentExtension("book.epub.exe"));
        assertEquals("", VaultPath.attachmentExtension("photo.png/../letter.md"));
        assertThrows(IllegalArgumentException.class, () -> VaultPath.visibleParts("notes/../cover.svg"));
        assertThrows(IllegalArgumentException.class, () -> VaultPath.visibleParts("notes/.private/cover.svg"));
        assertThrows(IllegalArgumentException.class, () -> VaultText.path("cover.svg"));
    }

    @Test
    public void readsExactByteRangesOnlyUntilRelease() throws Exception {
        VaultAttachmentCache cache = new VaultAttachmentCache(temp.getRoot());
        byte[] bytes = {1, 2, 3, 4, 5};
        VaultAttachmentCache.Lease first = cache.prepare("folder", "a.pdf", 1L, () -> new ByteArrayInputStream(bytes));
        VaultAttachmentCache.Lease second = cache.prepare("folder", "a.pdf", 1L, () -> new ByteArrayInputStream(bytes));

        assertEquals(5, first.size());
        assertTrue(first.file().getName().endsWith(".pdf"));
        assertArrayEquals(new byte[] {3, 4}, cache.read("folder", first.token(), 2, 2));
        assertArrayEquals(new byte[0], cache.read("folder", first.token(), 5, 0));
        assertThrows(IllegalArgumentException.class, () -> cache.read("folder", first.token(), -1, 0));
        assertThrows(IllegalArgumentException.class, () -> cache.read("folder", first.token(), 1, 5));
        assertThrows(IllegalArgumentException.class, () -> cache.read("folder", first.token(), 1L << 32, 1));
        assertThrows(IllegalArgumentException.class, () -> cache.read("folder", first.token(), Long.MAX_VALUE, 1));
        assertThrows(IllegalArgumentException.class, () -> cache.read("folder", first.token(), 0, 256 * 1024 + 1));
        assertThrows(IOException.class, () -> cache.read("other", first.token(), 2, 2));

        cache.release(first.token());
        cache.release(first.token());
        assertFalse(first.file().exists());
        assertThrows(IOException.class, () -> cache.read("folder", first.token(), 2, 2));
        assertArrayEquals(bytes, cache.read("folder", second.token(), 0, 5));
        VaultAttachmentCache.Lease reopened = cache.prepare("folder", "a.pdf", 1L, () -> new ByteArrayInputStream(bytes));
        assertNotEquals(first.file(), reopened.file());
    }

    @Test
    public void removesPartialCopyAfterSourceReadFails() throws Exception {
        VaultAttachmentCache cache = new VaultAttachmentCache(temp.getRoot());
        assertThrows(IOException.class, () -> cache.prepare("folder", "a.pdf", 1L, () -> new InputStream() {
            private boolean first = true;

            @Override
            public int read() throws IOException {
                if (!first) throw new IOException("源文件读取失败。");
                first = false;
                return 42;
            }
        }));
        try (var paths = Files.walk(temp.getRoot().toPath())) {
            assertEquals(0, paths.filter(Files::isRegularFile).count());
        }
    }

    @Test
    public void clearsAbandonedCopiesAndRevokesOnlyDepartingFolder() throws Exception {
        VaultAttachmentCache previous = new VaultAttachmentCache(temp.getRoot());
        byte[] bytes = {8, 9};
        File orphan = previous.prepare("old", "book.epub", 1L, () -> new ByteArrayInputStream(bytes)).file();
        assertTrue(orphan.exists());
        VaultAttachmentCache cache = new VaultAttachmentCache(temp.getRoot());
        assertFalse(orphan.exists());
        VaultAttachmentCache.Lease departing = cache.prepare("departing", "book.epub", 1L, () -> new ByteArrayInputStream(bytes));
        VaultAttachmentCache.Lease remaining = cache.prepare("remaining", "book.epub", 1L, () -> new ByteArrayInputStream(bytes));

        cache.revokeFolder("departing");
        assertFalse(departing.file().exists());
        assertThrows(IOException.class, () -> cache.read("departing", departing.token(), 0, 2));
        assertArrayEquals(bytes, Files.readAllBytes(remaining.file().toPath()));
    }

    @Test
    public void opensTranscriptionOnlyForTheCurrentGrantAndKeepsOpenedBytesAlive() throws Exception {
        VaultAttachmentCache cache = new VaultAttachmentCache(temp.getRoot());
        byte[] expected = {7, 17, 2, 8, 9};
        var audio = cache.prepare("folder", "原录音.MPGA", 42L, () -> new ByteArrayInputStream(expected));
        var image = cache.prepare("folder", "photo.png", 42L, () -> new ByteArrayInputStream(expected));
        assertThrows(IOException.class, () -> cache.openTranscription("folder", 43L, audio.token()));
        assertThrows(IOException.class, () -> cache.openTranscription("other", 42L, audio.token()));
        assertThrows(IOException.class, () -> cache.openTranscription("folder", 42L, image.token()));
        assertThrows(IOException.class, () -> cache.openTranscription("folder", 42L, audio.file().getAbsolutePath()));
        try (var pinned = cache.openTranscription("folder", 42L, audio.token())) {
            assertEquals("mpga", pinned.extension());
            cache.revokeFolder("folder");
            assertFalse(audio.file().exists());
            assertArrayEquals(expected, pinned.input().readAllBytes());
        }
        assertThrows(IOException.class, () -> cache.openTranscription("folder", 42L, audio.token()));
    }
}
