package com.codereader.mobile;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;
import static org.junit.Assume.assumeTrue;

import android.content.ClipData;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.provider.DocumentsContract;
import androidx.test.core.app.ActivityScenario;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.FileNotFoundException;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import org.junit.Test;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public class VaultShareInboxTest {
    @Test
    public void acceptsOnlyFlaggedUriCarriersAndPreservesMultipleTexts() {
        Uri attachment = Uri.parse("content://share.qa/clip");
        Uri rawExtra = Uri.parse("content://share.qa/raw-extra");
        Uri data = Uri.parse("content://share.qa/data");
        ClipData clip = ClipData.newRawUri("共享", attachment);
        clip.addItem(new ClipData.Item("第一段\r\n"));
        clip.addItem(new ClipData.Item("剪贴板正文"));
        Intent intent = new Intent(Intent.ACTION_SEND_MULTIPLE)
            .setDataAndType(data, "text/plain")
            .putCharSequenceArrayListExtra(Intent.EXTRA_TEXT,
                new ArrayList<>(List.of("第一段\r\n", "第二段", "https://example.org/source")))
            .putParcelableArrayListExtra(Intent.EXTRA_STREAM, new ArrayList<>(List.of(attachment, rawExtra)));
        intent.setClipData(clip);

        var ungranted = VaultAndroidShare.parse(intent);
        assertTrue(ungranted.files().isEmpty());
        assertTrue(ungranted.rejectedAttachment());

        var granted = VaultAndroidShare.parse(intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION));
        assertEquals(List.of(attachment, data), granted.files());
        assertTrue(granted.rejectedAttachment());
        assertEquals("https://example.org/source", granted.url());
        assertEquals("第一段\r\n\n\n第二段\n\n剪贴板正文", granted.text());
    }

    @Test
    public void durableInboxIgnoresMalformedItemsAndCleansAbandonedDrafts() throws Exception {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        File root = new File(context.getCacheDir(), "ShareQA-" + UUID.randomUUID());
        VaultShareInbox inbox = new VaultShareInbox(root);
        var share = new VaultAndroidShare.Incoming("共享标题", "正文\r\n", "https://example.org", "text/plain", List.of(), false);
        assertEquals(VaultShareInbox.Intake.SAVED, inbox.ingest(context, share));
        String originalId = inbox.list().get(0).id();
        File partial = new File(root, ".incoming-" + UUID.randomUUID());
        File malformed = new File(root, UUID.randomUUID().toString());
        assertTrue(partial.mkdir());
        assertTrue(malformed.mkdir());
        File malformedRecord = new File(malformed, "item.json");
        try (var output = new FileOutputStream(malformedRecord)) {
            output.write("{incomplete".getBytes(StandardCharsets.UTF_8));
        }
        try {
            VaultShareInbox restarted = new VaultShareInbox(root);
            assertFalse(partial.exists());
            assertEquals(1, restarted.list().size());
            var item = restarted.list().get(0);
            assertEquals(originalId, item.id());
            assertEquals("正文\r\n", item.text());
            assertEquals("https://example.org", item.url());
            assertTrue(item.createdAt() > 0);
            restarted.remove(originalId);
            restarted.remove(originalId);
            assertTrue(new VaultShareInbox(root).list().isEmpty());
        } finally {
            inbox.remove(originalId);
            assertTrue(malformedRecord.delete());
            assertTrue(malformed.delete());
            assertTrue(root.delete());
        }
    }

    @Test
    public void receivesColdAndWarmTextWithoutReplayingOnRecreation() throws Exception {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        String title = "ShareQA-" + UUID.randomUUID();
        VaultShareInbox inbox = VaultShareInbox.get(context);
        Intent cold = new Intent(Intent.ACTION_SEND).setClass(context, MainActivity.class).setType("text/plain")
            .putExtra(Intent.EXTRA_SUBJECT, title).putExtra(Intent.EXTRA_TEXT, "https://example.org/cold");
        try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(cold)) {
            assertEquals("https://example.org/cold", awaitShares(inbox, title, 1).get(0).url());
            scenario.recreate();
            Intent warm = new Intent(Intent.ACTION_SEND).setClass(context, MainActivity.class).setType("text/plain")
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK).putExtra(Intent.EXTRA_SUBJECT, title)
                .putExtra(Intent.EXTRA_TEXT, "通过已有 Activity 接收");
            context.startActivity(warm);
            var records = awaitShares(inbox, title, 2);
            assertEquals(1, records.stream().filter(item -> "https://example.org/cold".equals(item.url())).count());
            assertEquals(1, records.stream().filter(item -> "通过已有 Activity 接收".equals(item.text())).count());
        } finally {
            for (var item : inbox.list()) if (title.equals(item.title())) inbox.remove(item.id());
        }
    }

    @Test
    public void streamsArbitraryExtensionThroughRealSafAndKeepsDifferentExistingBytes() throws Exception {
        String qa = InstrumentationRegistry.getArguments().getString("qaTree");
        assumeTrue("本用例需要预先授权 QA 文件夹。", qa != null);
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        Uri selected = Uri.parse(qa);
        var resolver = context.getContentResolver();
        VaultDocumentTree tree = new VaultDocumentTree(resolver, selected);
        var root = tree.root();
        var fixture = tree.createDirectory(root, "ShareQA-" + UUID.randomUUID());
        byte[] bytes = new byte[600 * 1024 + 11];
        for (int index = 0; index < bytes.length; index++) bytes[index] = (byte) (index * 17);
        File source = File.createTempFile("ShareQA-", ".bin", context.getCacheDir());
        try {
            try (var output = new FileOutputStream(source)) {
                output.write(bytes);
            }
            var itemFile = new VaultShareInbox.SharedFile(UUID.randomUUID().toString(), "合同.docx",
                source.length(), "application/octet-stream", VaultText.revision(bytes));
            var payload = new VaultShareInbox.Source(source, itemFile);
            var journal = new VaultWriteJournal(context, selected);
            String path = fixture.name() + "/合同.docx";
            VaultShareImport.copy(tree, journal, path, payload, () -> {});
            var first = tree.child(fixture, "合同.docx");
            assertNotNull(first);
            var saved = tree.stamp(first);
            VaultShareImport.copy(tree, journal, path, payload, () -> {});
            assertEquals(saved, tree.stamp(tree.child(fixture, "合同.docx")));
            assertEquals(VaultText.revision(bytes), tree.revision(first));

            byte[] existing = {9, 8, 7};
            tree.write(first, new ByteArrayInputStream(existing));
            assertThrows(VaultSyncException.class, () -> VaultShareImport.copy(tree, journal, path, payload, () -> {}));
            assertArrayEquals(existing, tree.read(first));
            assertThrows(FileNotFoundException.class,
                () -> VaultShareImport.copy(tree, journal, fixture.name() + "/不存在/合同.docx", payload, () -> {}));
        } finally {
            assertTrue(source.delete());
            assertTrue(DocumentsContract.deleteDocument(resolver, DocumentsContract.buildDocumentUriUsingTree(selected, fixture.id())));
        }
    }

    private static List<VaultShareInbox.Item> awaitShares(VaultShareInbox inbox, String title, int expected) throws Exception {
        for (int attempt = 0; attempt < 100; attempt++) {
            List<VaultShareInbox.Item> records = new ArrayList<>();
            for (var item : inbox.list()) if (title.equals(item.title())) records.add(item);
            if (records.size() >= expected) {
                assertEquals(expected, records.size());
                return records;
            }
            Thread.sleep(50);
        }
        throw new AssertionError("分享未进入收件箱");
    }
}
