package com.codereader.mobile;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;
import static org.junit.Assume.assumeTrue;

import android.security.NetworkSecurityPolicy;
import androidx.test.core.app.ActivityScenario;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import java.io.File;
import java.io.FileOutputStream;
import java.net.CookieHandler;
import java.net.HttpURLConnection;
import java.net.Proxy;
import java.net.URI;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public class MobileAiNativeTest {
    @Test
    public void persistsOnlyCiphertextAndRetainsKeysByEndpoint() throws Exception {
        var context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        String scope = "code-reader-mobile-ai-test-" + UUID.randomUUID();
        var store = new MobileAiStore(context, scope);
        File ciphertext = new File(context.getNoBackupFilesDir(), scope + ".bin");
        try {
            assertNull(store.read());
            var initial = store.save("https://models.example/v1", "model-合成", "synthetic-mobile-ai-key", "synthetic-transcription-model");
            assertEquals(initial, new MobileAiStore(context, scope).read());
            assertEquals("synthetic-transcription-model", store.read().transcriptionModel());
            String disk = new String(java.nio.file.Files.readAllBytes(ciphertext.toPath()), StandardCharsets.ISO_8859_1);
            assertFalse(disk.contains("synthetic-mobile-ai-key"));
            assertFalse(disk.contains("models.example"));
            assertFalse(disk.contains("synthetic-transcription-model"));

            assertTrue(store.save("HTTPS://MODELS.EXAMPLE/v1/", "another", null).hasApiKey());
            assertNull(store.read().transcriptionModel());
            assertFalse(store.save("https://models.example/v2", "another", null).hasApiKey());
            assertTrue(store.save("https://models.example/v2", "another", "new-synthetic-key").hasApiKey());
            assertFalse(store.save("https://models.example/v2", "another", "").hasApiKey());
            try (FileOutputStream damaged = new FileOutputStream(ciphertext)) {
                damaged.write(new byte[75]);
            }
            assertEquals("AI_KEYCHAIN", assertThrows(MobileAiFailure.class, store::read).code);
            store.clear();
            store.clear();
            assertNull(new MobileAiStore(context, scope).read());
            assertFalse(ciphertext.exists());
        } finally {
            store.clear();
        }
    }

    @Test
    public void registersSeparateBridgeAndLimitsAndroidCleartext() {
        try (var activity = ActivityScenario.launch(MainActivity.class)) {
            activity.onActivity(instance -> {
                assertNotNull(instance.getBridge().getPlugin("MobileAi"));
                assertNotNull(instance.getBridge().getPlugin("MobileVault"));
            });
        }
        var policy = NetworkSecurityPolicy.getInstance();
        assertTrue(policy.isCleartextTrafficPermitted("localhost"));
        assertTrue(policy.isCleartextTrafficPermitted("127.0.0.1"));
        assertTrue(policy.isCleartextTrafficPermitted("[::1]"));
        assertFalse(policy.isCleartextTrafficPermitted("example.org"));
        assertFalse(policy.isCleartextTrafficPermitted("child.localhost"));
    }

    @Test
    public void enforcesMessageSchemaAndUtf8RequestLimit() throws Exception {
        var valid = config("http://localhost/v1", "qa");
        var invalid = new JSONArray().put(new JSONObject().put("role", "assistant").put("content", "no"));
        assertEquals("AI_INVALID_REQUEST",
            assertThrows(MobileAiFailure.class, () -> MobileAiTransport.messages(invalid)).code);
        var big = new JSONArray().put(new JSONObject().put("role", "user").put("content", "文".repeat(24_000)));
        assertEquals("AI_TOO_LARGE", assertThrows(MobileAiFailure.class, () -> {
            var messages = MobileAiTransport.messages(big);
            MobileAiTransport.complete(valid, messages, new MobileAiTransport.Operation());
        }).code);
    }

    @Test
    public void reversesLoopbackAndChecksCompatProtocolAndBounds() throws Exception {
        String address = reversedAddress();
        var messages = messages();
        assertEquals("合成问答成功", MobileAiTransport.complete(config(address, "echo"), messages, new MobileAiTransport.Operation()));
        assertEquals("合成问答成功", MobileAiTransport.complete(
            config(address.replace("127.0.0.1", "localhost"), "echo"), messages, new MobileAiTransport.Operation()));
        assertEquals("合成问答成功", MobileAiTransport.complete(
            config(address.replace("127.0.0.1", "[::1]"), "echo"), messages, new MobileAiTransport.Operation()));
        assertEquals("AI_PROVIDER",
            assertThrows(MobileAiFailure.class, () -> MobileAiTransport.complete(config(address, "redirect"), messages, new MobileAiTransport.Operation())).code);
        assertEquals("AI_TOO_LARGE",
            assertThrows(MobileAiFailure.class, () -> MobileAiTransport.complete(config(address, "large"), messages, new MobileAiTransport.Operation())).code);
        var malformed = assertThrows(MobileAiFailure.class, () -> MobileAiTransport.complete(
            config(address, "malformed"), messages, new MobileAiTransport.Operation()));
        assertEquals("AI_INCOMPATIBLE_RESPONSE", malformed.code);
        assertFalse(malformed.getMessage().contains("synthetic-raw-error"));
    }

    @Test
    public void neverReadsOrWritesAmbientWebViewCookies() throws Exception {
        String address = reversedAddress();
        var previous = CookieHandler.getDefault();
        var accesses = new AtomicInteger();
        CookieHandler.setDefault(new CookieHandler() {
            @Override
            public Map<String, List<String>> get(URI uri, Map<String, List<String>> headers) {
                accesses.incrementAndGet();
                return Map.of("Cookie", List.of("unrelated=synthetic-webview-cookie"));
            }

            @Override
            public void put(URI uri, Map<String, List<String>> headers) {
                accesses.incrementAndGet();
            }
        });
        try {
            assertEquals("合成问答成功", MobileAiTransport.complete(config(address, "echo"), messages(), new MobileAiTransport.Operation()));
            assertEquals(0, accesses.get());
        } finally {
            CookieHandler.setDefault(previous);
        }
    }

    @Test
    public void cancelsAnAlreadyBlockingNetworkRead() throws Exception {
        String address = reversedAddress();
        var operation = new MobileAiTransport.Operation();
        var worker = Executors.newSingleThreadExecutor();
        try {
            var pending = worker.submit(() -> MobileAiTransport.complete(config(address, "cancel"), messages(), operation));
            boolean entered = false;
            for (int attempt = 0; attempt < 80 && !entered; attempt++) {
                var connection = (HttpURLConnection) new URL(address + "/cancel-seen").openConnection(Proxy.NO_PROXY);
                connection.setConnectTimeout(1000);
                connection.setReadTimeout(1000);
                try {
                    entered = connection.getResponseCode() == 200;
                } finally {
                    connection.disconnect();
                }
                if (!entered) Thread.sleep(50);
            }
            assertTrue("HTTP 请求已进入测试服务器。", entered);
            operation.cancel();
            var failed = assertThrows(ExecutionException.class, () -> pending.get(2, TimeUnit.SECONDS));
            assertEquals("AI_CANCELLED", ((MobileAiFailure) failed.getCause()).code);
        } finally {
            operation.cancel();
            worker.shutdownNow();
        }
    }

    private static String reversedAddress() {
        String port = InstrumentationRegistry.getArguments().getString("aiPort");
        assumeTrue("本用例需要 adb reverse 测试服务器。", port != null);
        return "http://127.0.0.1:" + port;
    }

    private static MobileAiConfig config(String address, String model) {
        return MobileAiConfig.save(null, address, model, null);
    }

    private static java.util.List<MobileAiTransport.Message> messages() throws Exception {
        return MobileAiTransport.messages(new JSONArray()
            .put(new JSONObject().put("role", "system").put("content", "合成 QA"))
            .put(new JSONObject().put("role", "user").put("content", "Markdown 文本")));
    }
}
