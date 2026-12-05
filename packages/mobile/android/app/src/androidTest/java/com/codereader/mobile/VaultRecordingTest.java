package com.codereader.mobile;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.assertThrows;
import static org.junit.Assume.assumeTrue;

import android.Manifest;
import android.content.pm.PackageManager;
import androidx.test.core.app.ActivityScenario;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import androidx.lifecycle.Lifecycle;
import com.getcapacitor.JSObject;
import com.getcapacitor.PluginCall;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.util.Arrays;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.Test;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public class VaultRecordingTest {
    @Test
    public void publishesOriginalBytesOnceAndKeepsTheSourceOnFailure() throws Exception {
        var context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        File root = new File(context.getCacheDir(), "RecordingQA-" + UUID.randomUUID());
        assertTrue(root.mkdir());
        File inboxPath = new File(root, "inbox");
        var inbox = new VaultShareInbox(inboxPath);
        File source = new File(root, "original.m4a").getCanonicalFile();
        byte[] audio = new byte[512 * 1024 + 37];
        for (int index = 0; index < audio.length; index++) audio[index] = (byte) (index * 29);
        try (var output = new FileOutputStream(source)) { output.write(audio); }
        String id = UUID.randomUUID().toString();
        long createdAt = 1_815_134_123_456L;
        File blocked = new File(inboxPath, id);
        assertTrue(blocked.createNewFile());
        try {
            assertThrows(IOException.class, () -> inbox.publishRecording(id, createdAt, 2345L, source));
            assertTrue(inbox.list().isEmpty());
            try (var input = new FileInputStream(source)) { assertArrayEquals(audio, input.readAllBytes()); }
            assertTrue(blocked.delete());
            assertEquals(id, inbox.publishRecording(id, createdAt, 2345L, source));
            var restarted = new VaultShareInbox(inboxPath);
            assertEquals(id, restarted.publishRecording(id, createdAt, 2345L, source));
            var items = restarted.list();
            assertEquals(1, items.size());
            var item = items.get(0);
            assertEquals(id, item.id());
            assertEquals(createdAt, item.createdAt());
            assertEquals("recording", item.origin());
            assertEquals(Long.valueOf(2345), item.durationMs());
            var file = item.files().get(0);
            assertEquals("audio/mp4", file.mimeType());
            assertTrue(file.name().endsWith(".m4a"));
            assertEquals(VaultText.revision(audio), file.revision());
            try (var input = new FileInputStream(restarted.source(id, file.id()).payload())) {
                assertArrayEquals(audio, input.readAllBytes());
            }
            restarted.remove(id);
            var afterRemoval = new VaultShareInbox(inboxPath);
            assertEquals(id, afterRemoval.publishRecording(id, createdAt, 2345L, source));
            assertTrue(afterRemoval.list().isEmpty());
            assertTrue(source.exists());
        } finally {
            delete(root);
        }
    }

    @Test
    public void registersRecordingBridgeAndDeclaresRuntimeMicrophonePermission() throws Exception {
        var context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        var description = context.getPackageManager().getPackageInfo(context.getPackageName(), PackageManager.GET_PERMISSIONS);
        assertTrue(Arrays.asList(description.requestedPermissions).contains(Manifest.permission.RECORD_AUDIO));
        try (var activity = ActivityScenario.launch(MainActivity.class)) {
            activity.onActivity(instance -> {
                var plugin = instance.getBridge().getPlugin("MobileRecording");
                assertNotNull(plugin);
                assertEquals(MobileRecordingPlugin.class, plugin.getPluginClass());
            });
        }
    }

    @Test
    public void recoversStoppedDraftAndRetriesSameIdWithoutRecapturing() throws Exception {
        var context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        File root = new File(context.getCacheDir(), "RecordingQA-" + UUID.randomUUID());
        assertTrue(root.mkdir());
        File inboxPath = new File(root, "inbox");
        File drafts = new File(root, "drafts");
        byte[] original = {17, 31, 9, 22};
        List<Boolean> events = new ArrayList<>();
        VaultRecording.Factory fixture = () -> new VaultRecording.Input() {
            @Override
            public void start(File path, long maximumBytes, java.util.function.BooleanSupplier foreground, Runnable interruption) throws IOException {
                assertTrue(maximumBytes > original.length);
                assertTrue(foreground.getAsBoolean());
                try (var output = new FileOutputStream(path)) { output.write(original); }
            }

            @Override
            public boolean stop() { return true; }
        };
        VaultRecording.Probe probe = path -> new VaultRecording.AudioInfo(path.length() == original.length, 123L);
        try {
            var inbox = new VaultShareInbox(inboxPath);
            var engine = new VaultRecording(new VaultRecordingDrafts(drafts), inbox, fixture, probe, events::add);
            assertEquals("RECORDING_INACTIVE", assertThrows(VaultRecording.Failure.class,
                () -> engine.start(new Object(), () -> false)).code);
            var owner = new Object();
            var state = engine.start(owner, () -> true);
            assertEquals(VaultRecordingDrafts.Phase.RECORDING, state.phase());
            engine.pause(new Object());
            assertEquals(VaultRecordingDrafts.Phase.RECORDING, engine.status().phase());
            File occupied = new File(inboxPath, state.id());
            assertTrue(occupied.createNewFile());
            assertThrows(IOException.class, () -> engine.stop(state.id()));
            assertEquals(VaultRecordingDrafts.Phase.PENDING, engine.status().phase());
            var raw = new VaultRecordingDrafts(drafts).source(state.id());
            try (var input = new FileInputStream(raw)) { assertArrayEquals(original, input.readAllBytes()); }
            assertTrue(occupied.delete());
            var failingReceipt = new VaultRecordingDrafts(drafts) {
                @Override
                void write(Capture capture) throws IOException {
                    if (capture.phase() == Phase.SAVED) throw new IOException("测试：草稿收据无法写入");
                    super.write(capture);
                }
            };
            var restarted = new VaultRecording(failingReceipt, new VaultShareInbox(inboxPath), fixture, probe, events::add);
            assertEquals(VaultRecordingDrafts.Phase.PENDING, restarted.status().phase());
            assertEquals(state.id(), restarted.stop(state.id()));
            assertNull(restarted.status());
            assertFalse(raw.exists());
            assertEquals(state.id(), restarted.stop(state.id()));
            var afterReceiptFailure = new VaultRecording(new VaultRecordingDrafts(drafts), inbox, fixture, probe, events::add);
            assertNull(afterReceiptFailure.status());
            assertEquals(state.id(), afterReceiptFailure.stop(state.id()));
            assertEquals(List.of(false, false, false, true), events);
            assertEquals(1, inbox.list().size());
        } finally {
            delete(root);
        }
    }

    @Test
    public void capturesPlatformAacAndPublishesOnActivityPause() throws Exception {
        assumeTrue("此用例仅在关闭宿主音频的专用模拟器运行。",
            "true".equals(InstrumentationRegistry.getArguments().getString("isolatedAudio")));
        var context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        boolean prompt = "true".equals(InstrumentationRegistry.getArguments().getString("promptAudio"));
        assertEquals(prompt ? PackageManager.PERMISSION_DENIED : PackageManager.PERMISSION_GRANTED,
            context.checkSelfPermission(Manifest.permission.RECORD_AUDIO));
        var inbox = VaultShareInbox.get(context);
        String id = null;
        var bridge = new AtomicReference<MobileRecordingPlugin>();
        try (var activity = ActivityScenario.launch(MainActivity.class)) {
            activity.onActivity(instance -> bridge.set((MobileRecordingPlugin) instance.getBridge().getPlugin("MobileRecording").getInstance()));
            var start = new ResponseCall("start", new JSObject());
            bridge.get().start(start);
            var recorded = start.result.get(15, TimeUnit.SECONDS).getJSONObject("recording");
            id = recorded.getString("id");
            assertEquals("recording", recorded.getString("phase"));
            Thread.sleep(1300);
            activity.moveToState(Lifecycle.State.STARTED);
            VaultShareInbox.Item saved = null;
            for (int retry = 0; retry < 120 && saved == null; retry++) {
                for (var item : inbox.list()) if (id.equals(item.id())) saved = item;
                if (saved == null) Thread.sleep(50);
            }
            assertNotNull("Activity 暂停后录音应进入原有收件箱。", saved);
            assertEquals("recording", saved.origin());
            assertEquals(recorded.getLong("startedAt"), saved.createdAt());
            var audio = saved.files().get(0);
            assertTrue(audio.size() > 0);
            var info = VaultAndroidRecorder.inspect(inbox.source(id, audio.id()).payload());
            assertTrue(info.hasAudio());
            assertNotNull(info.durationMs());
            assertTrue(info.durationMs() > 0);
            assertEquals(info.durationMs(), saved.durationMs());
            var status = new ResponseCall("status", new JSObject());
            bridge.get().status(status);
            assertTrue(status.result.get(15, TimeUnit.SECONDS).isNull("recording"));
            var stop = new ResponseCall("stop", new JSObject().put("id", id));
            bridge.get().stop(stop);
            assertEquals(id, stop.result.get(15, TimeUnit.SECONDS).getString("captureId"));
        } finally {
            if (id != null) inbox.remove(id);
        }
    }

    private static final class ResponseCall extends PluginCall {
        final CompletableFuture<JSObject> result = new CompletableFuture<>();

        ResponseCall(String method, JSObject params) {
            super(null, "MobileRecording", "recording-test-" + method, method, params);
        }

        @Override
        public void resolve(JSObject data) { result.complete(data); }

        @Override
        public void reject(String message, String code, Exception cause, JSObject data) {
            result.completeExceptionally(new AssertionError(code + " " + message, cause));
        }
    }

    private static void delete(File file) {
        File[] children = file.listFiles();
        if (children != null) for (File child : children) delete(child);
        if (file.exists()) assertTrue(file.delete());
        assertFalse(file.exists());
    }
}
