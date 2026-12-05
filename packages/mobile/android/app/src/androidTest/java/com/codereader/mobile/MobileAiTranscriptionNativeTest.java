package com.codereader.mobile;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;
import static org.junit.Assume.assumeTrue;

import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import java.io.BufferedInputStream;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.EOFException;
import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import org.junit.Test;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public class MobileAiTranscriptionNativeTest {
    @Test
    public void sendsOriginalAudioInMultipartToTheConsentedDestination() throws Exception {
        byte[] audio = new byte[128 * 1024 + 17];
        for (int i = 0; i < audio.length; i++) audio[i] = (byte) (i * 31);
        try (var fixture = new Fixture(audio); var server = new Loopback(200, "{\"text\":\"  合成转录\\n下一行  \"}", false)) {
            var config = config(server);
            try (var source = fixture.open()) {
                fixture.cache.release(fixture.lease.token());
                assertEquals("  合成转录\n下一行  ", MobileAiTransport.transcribe(config, config.baseUrl(), "speech-fixture", source,
                    new MobileAiTransport.Operation()));
            }
            Recorded request = server.request.get(3, TimeUnit.SECONDS);
            assertEquals("POST /compatible/v2/audio/transcriptions HTTP/1.1", request.start);
            assertFalse(request.headers.containsKey("authorization"));
            String type = request.headers.get("content-type");
            assertNotNull(type);
            assertTrue(type.startsWith("multipart/form-data; boundary="));
            String boundary = type.substring(type.indexOf("boundary=") + "boundary=".length());
            String body = new String(request.body, StandardCharsets.ISO_8859_1);
            int modelHeader = body.indexOf("name=\"model\"");
            assertTrue(modelHeader >= 0);
            int modelStart = body.indexOf("\r\n\r\n", modelHeader) + 4;
            assertEquals("speech-fixture", body.substring(modelStart, body.indexOf("\r\n--" + boundary, modelStart)));
            int fileHeader = body.indexOf("name=\"file\"; filename=\"audio.m4a\"");
            assertTrue(fileHeader > modelHeader);
            int audioStart = body.indexOf("\r\n\r\n", fileHeader) + 4;
            int audioEnd = body.indexOf("\r\n--" + boundary + "--", audioStart);
            assertTrue(body.substring(fileHeader, audioStart).contains("Content-Type: audio/mp4"));
            assertArrayEquals(audio, Arrays.copyOfRange(request.body, audioStart, audioEnd));
            assertFalse(body.contains("private-recording-title"));
        }
    }

    @Test
    public void rejectsDifferentConsentBeforeContactingEitherLoopbackDestination() throws Exception {
        try (var fixture = new Fixture(new byte[] {1, 2, 3}); var configured = new Loopback(200, "{\"text\":\"unused\"}", false);
             var untrusted = new Loopback(200, "{\"text\":\"unused\"}", false); var source = fixture.open()) {
            var config = config(configured);
            assertEquals("AI_CONFIG_CHANGED", assertThrows(MobileAiFailure.class, () -> MobileAiTransport.transcribe(config,
                config(untrusted).baseUrl(), "speech-fixture", source, new MobileAiTransport.Operation())).code);
            assertEquals("AI_CONFIG_CHANGED", assertThrows(MobileAiFailure.class, () -> MobileAiTransport.transcribe(config,
                config.baseUrl(), "other-model", source, new MobileAiTransport.Operation())).code);
            assertFalse(configured.request.isDone());
            assertFalse(untrusted.request.isDone());
        }
    }

    @Test
    public void audioOnlyConfigDoesNotSendToChatAndTranscribesRealSyntheticSpeechWhenAvailable() throws Exception {
        String port = InstrumentationRegistry.getArguments().getString("whisperPort");
        assumeTrue("此测试需要宿主的本地转录服务和合成音频。", port != null);
        var context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        File sample = new File(context.getCacheDir(), "transcription-whisper-fixture.m4a");
        assertTrue(sample.isFile());
        try (var fixture = new Fixture(() -> new FileInputStream(sample)); var source = fixture.open()) {
            var config = MobileAiConfig.save(null, "http://127.0.0.1:" + port + "/v1", "", null, "local-whisper");
            assertEquals("AI_NOT_CONFIGURED", assertThrows(MobileAiFailure.class, () -> MobileAiTransport.complete(config,
                List.of(new MobileAiTransport.Message("user", "synthetic-chat")), new MobileAiTransport.Operation())).code);
            String text = MobileAiTransport.transcribe(config, config.baseUrl(), config.transcriptionModel(), source,
                new MobileAiTransport.Operation()).replaceAll("\\s+", " ").toLowerCase(Locale.ROOT);
            assertTrue(text.contains("the blue notebook is on the table"));
            assertTrue(text.contains("please save the original recording"));
        }
    }

    @Test
    public void cancellationInterruptsTheRealAwaitedTranscriptionResponse() throws Exception {
        try (var fixture = new Fixture(new byte[] {10, 20, 30}); var server = new Loopback(200, "{\"text\":\"unused\"}", true);
             var source = fixture.open()) {
            var config = config(server);
            var operation = new MobileAiTransport.Operation();
            var background = Executors.newSingleThreadExecutor();
            try {
                var pending = background.submit(() -> MobileAiTransport.transcribe(config, config.baseUrl(), "speech-fixture", source, operation));
                server.request.get(5, TimeUnit.SECONDS);
                operation.cancel();
                var failure = assertThrows(ExecutionException.class, () -> pending.get(5, TimeUnit.SECONDS));
                assertEquals("AI_CANCELLED", ((MobileAiFailure) failure.getCause()).code);
            } finally {
                operation.cancel();
                background.shutdownNow();
            }
        }
    }

    @Test
    public void redirectsAndRawProviderErrorsNeverReachTheCaller() throws Exception {
        try (var fixture = new Fixture(new byte[] {1, 2}); var server = new Loopback(307, "synthetic-provider-private-error", false);
             var source = fixture.open()) {
            var config = config(server);
            var failure = assertThrows(MobileAiFailure.class, () -> MobileAiTransport.transcribe(config, config.baseUrl(), "speech-fixture", source,
                new MobileAiTransport.Operation()));
            assertEquals("AI_PROVIDER", failure.code);
            assertFalse(failure.getMessage().contains("synthetic-provider-private-error"));
        }
    }

    private static MobileAiConfig config(Loopback server) {
        return MobileAiConfig.save(null, "http://127.0.0.1:" + server.port() + "/compatible/v2", "unused-chat", null, "speech-fixture");
    }

    private static final class Fixture implements AutoCloseable {
        final File root;
        final VaultAttachmentCache cache;
        final VaultAttachmentCache.Lease lease;

        Fixture(byte[] bytes) throws Exception {
            this(() -> new ByteArrayInputStream(bytes));
        }

        Fixture(VaultAttachmentCache.Source input) throws Exception {
            var context = InstrumentationRegistry.getInstrumentation().getTargetContext();
            root = new File(context.getCacheDir(), "transcription-test-" + UUID.randomUUID());
            assertTrue(root.mkdir());
            cache = new VaultAttachmentCache(root);
            lease = cache.prepare("test-vault", "private-recording-title.m4a", 123L, input);
        }

        VaultAttachmentCache.TranscriptionFile open() throws IOException {
            return cache.openTranscription("test-vault", 123L, lease.token());
        }

        @Override public void close() throws IOException {
            cache.release(lease.token());
            assertTrue(new File(root, "vault-attachments").delete());
            assertTrue(root.delete());
        }
    }

    private record Recorded(String start, Map<String, String> headers, byte[] body) {}

    private static final class Loopback implements AutoCloseable {
        final ServerSocket listener;
        final CompletableFuture<Recorded> request = new CompletableFuture<>();
        final CountDownLatch release = new CountDownLatch(1);
        final Thread thread;

        Loopback(int status, String response, boolean waitForRelease) throws IOException {
            listener = new ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"));
            thread = new Thread(() -> serve(status, response, waitForRelease), "transcription-test-loopback");
            thread.start();
        }

        int port() { return listener.getLocalPort(); }

        private void serve(int status, String response, boolean waitForRelease) {
            try (var socket = listener.accept()) {
                socket.setSoTimeout(6000);
                var input = new BufferedInputStream(socket.getInputStream());
                String start = line(input);
                Map<String, String> headers = new LinkedHashMap<>();
                for (String line; !(line = line(input)).isEmpty();) {
                    int colon = line.indexOf(':');
                    headers.put(line.substring(0, colon).toLowerCase(Locale.ROOT), line.substring(colon + 1).trim());
                }
                int size = Integer.parseInt(headers.get("content-length"));
                if (size < 0 || size > 1024 * 1024) throw new IOException("测试请求超出预期大小。");
                byte[] body = new byte[size];
                int offset = 0;
                while (offset < size) {
                    int count = input.read(body, offset, size - offset);
                    if (count < 0) throw new EOFException();
                    offset += count;
                }
                request.complete(new Recorded(start, headers, body));
                if (waitForRelease) release.await(8, TimeUnit.SECONDS);
                byte[] reply = response.getBytes(StandardCharsets.UTF_8);
                String location = status == 307 ? "Location: /untrusted-redirect\r\n" : "";
                var output = socket.getOutputStream();
                output.write(("HTTP/1.1 " + status + " Fixture\r\nContent-Type: application/json\r\nContent-Length: " + reply.length
                    + "\r\n" + location + "Connection: close\r\n\r\n").getBytes(StandardCharsets.US_ASCII));
                output.write(reply);
                output.flush();
            } catch (Exception error) {
                request.completeExceptionally(error);
            }
        }

        @Override public void close() throws Exception {
            release.countDown();
            listener.close();
            thread.join(8000);
            assertFalse(thread.isAlive());
        }

        private static String line(InputStream input) throws IOException {
            ByteArrayOutputStream buffer = new ByteArrayOutputStream();
            for (int value; (value = input.read()) != -1;) {
                if (value == '\n') return buffer.toString(StandardCharsets.US_ASCII.name());
                if (value != '\r') buffer.write(value);
                if (buffer.size() > 8192) throw new IOException("HTTP 测试请求头过长。");
            }
            throw new EOFException();
        }
    }
}
