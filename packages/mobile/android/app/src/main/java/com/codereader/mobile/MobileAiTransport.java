package com.codereader.mobile;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InterruptedIOException;
import java.net.Proxy;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import okhttp3.Authenticator;
import okhttp3.Call;
import okhttp3.CookieJar;
import okhttp3.MediaType;
import okhttp3.MultipartBody;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okio.BufferedSink;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

final class MobileAiTransport {
    static final int MAX_ACTIVE = 4;
    private static final int MAX_REQUEST = 64 * 1024;
    private static final int MAX_RESPONSE = 1024 * 1024;
    private static final int MAX_MESSAGES = 32;
    private static final MediaType JSON = MediaType.get("application/json; charset=utf-8");
    // 专用客户端隔离 WebView 的全局 CookieHandler 和其他原生网络状态。
    private static final OkHttpClient HTTPS = new OkHttpClient.Builder()
        .cookieJar(CookieJar.NO_COOKIES)
        .authenticator(Authenticator.NONE)
        .proxyAuthenticator(Authenticator.NONE)
        .followRedirects(false)
        .followSslRedirects(false)
        .retryOnConnectionFailure(false)
        .connectTimeout(8, TimeUnit.SECONDS)
        .readTimeout(30, TimeUnit.SECONDS)
        .writeTimeout(20, TimeUnit.SECONDS)
        .callTimeout(45, TimeUnit.SECONDS)
        .build();
    private static final OkHttpClient LOOPBACK = HTTPS.newBuilder().proxy(Proxy.NO_PROXY).build();
    private static final OkHttpClient TRANSCRIPTION_HTTPS = HTTPS.newBuilder()
        .readTimeout(3, TimeUnit.MINUTES).writeTimeout(3, TimeUnit.MINUTES).callTimeout(15, TimeUnit.MINUTES).build();
    private static final OkHttpClient TRANSCRIPTION_LOOPBACK = TRANSCRIPTION_HTTPS.newBuilder().proxy(Proxy.NO_PROXY).build();

    record Message(String role, String content) {}

    @FunctionalInterface
    private interface ResponseText {
        String read(InputStream input, Operation operation) throws IOException;
    }

    static final class Operation {
        private final AtomicReference<MobileAiFailure> aborted = new AtomicReference<>();
        private final AtomicReference<Call> active = new AtomicReference<>();

        void cancel() {
            cancel(new MobileAiFailure("AI_CANCELLED", "请求已取消。"));
        }

        void cancel(MobileAiFailure reason) {
            if (!aborted.compareAndSet(null, reason)) return;
            Call call = active.get();
            if (call != null) call.cancel();
        }

        boolean isAborted() {
            return aborted.get() != null;
        }

        void check() throws MobileAiFailure {
            MobileAiFailure failure = aborted.get();
            if (failure != null) throw failure;
        }
    }

    private MobileAiTransport() {}

    static String requestId(Object input) throws MobileAiFailure {
        if (input instanceof String id && id.length() == 36) {
            try {
                String canonical = UUID.fromString(id).toString();
                if (canonical.equalsIgnoreCase(id)) return canonical;
            } catch (IllegalArgumentException ignored) {
                // 统一由客户端校验错误处理。
            }
        }
        throw invalidRequest();
    }

    static List<Message> messages(Object input) throws MobileAiFailure {
        if (!(input instanceof JSONArray array) || array.length() < 1 || array.length() > MAX_MESSAGES) throw invalidRequest();
        List<Message> messages = new ArrayList<>(array.length());
        long size = 0;
        for (int index = 0; index < array.length(); index++) {
            if (!(array.opt(index) instanceof JSONObject entry)
                || !(entry.opt("role") instanceof String role) || !("system".equals(role) || "user".equals(role))
                || !(entry.opt("content") instanceof String text)) throw invalidRequest();
            size += text.length();
            if (size > MAX_REQUEST) throw requestTooLarge();
            messages.add(new Message(role, text));
        }
        return messages;
    }

    static String complete(MobileAiConfig config, List<Message> messages, Operation operation) throws MobileAiFailure {
        operation.check();
        if (config.model().isEmpty()) throw new MobileAiFailure("AI_NOT_CONFIGURED", "请先配置对话模型。");
        byte[] body = requestBody(config, messages);
        try {
            return execute(config, config.completionUrl(), RequestBody.create(body, JSON), false, operation, MobileAiTransport::completionText);
        } finally {
            Arrays.fill(body, (byte) 0);
        }
    }

    static String transcribe(MobileAiConfig config, String expectedBaseUrl, String expectedModel,
                             VaultAttachmentCache.TranscriptionFile file, Operation operation) throws MobileAiFailure {
        operation.check();
        config.requireTranscription(expectedBaseUrl, expectedModel);
        MediaType type = MediaType.get(file.mimeType());
        RequestBody audio = new RequestBody() {
            @Override public MediaType contentType() { return type; }
            @Override public long contentLength() { return file.size(); }

            @Override
            public void writeTo(BufferedSink sink) throws IOException {
                byte[] buffer = new byte[64 * 1024];
                long remaining = file.size();
                try {
                    while (remaining > 0) {
                        operation.check();
                        int count = file.input().read(buffer, 0, (int) Math.min(remaining, buffer.length));
                        if (count == -1) throw attachmentInvalid();
                        sink.write(buffer, 0, count);
                        remaining -= count;
                    }
                    operation.check();
                } finally {
                    Arrays.fill(buffer, (byte) 0);
                }
            }
        };
        MultipartBody multipart = new MultipartBody.Builder().setType(MultipartBody.FORM)
            .addFormDataPart("model", config.transcriptionModel())
            .addFormDataPart("file", "audio." + file.extension(), audio)
            .build();
        // 描述符只读一遍，禁止底层针对重试响应自动重发上传。
        RequestBody body = new RequestBody() {
            @Override public MediaType contentType() { return multipart.contentType(); }
            @Override public long contentLength() throws IOException { return multipart.contentLength(); }
            @Override public boolean isOneShot() { return true; }
            @Override public void writeTo(BufferedSink sink) throws IOException { multipart.writeTo(sink); }
        };
        return execute(config, config.transcriptionUrl(), body, true, operation, MobileAiTransport::transcriptionText);
    }

    private static String execute(MobileAiConfig config, String url, RequestBody body, boolean transcription,
                                  Operation operation, ResponseText decoder) throws MobileAiFailure {
        try {
            boolean local = MobileAiConfig.isLoopbackHttp(config.baseUrl());
            Request.Builder request = new Request.Builder().url(url).header("Accept", "application/json").post(body);
            if (!local && config.hasApiKey()) request.header("Authorization", "Bearer " + config.apiKey());
            OkHttpClient client = transcription ? (local ? TRANSCRIPTION_LOOPBACK : TRANSCRIPTION_HTTPS) : (local ? LOOPBACK : HTTPS);
            Call call = client.newCall(request.build());
            operation.active.set(call);
            operation.check();
            try (var response = call.execute()) {
                if (!response.isSuccessful()) throw providerError(response.code());
                var payload = response.body();
                if (payload == null) throw incompatibleResponse();
                if (payload.contentLength() > MAX_RESPONSE) throw responseTooLarge();
                String text = decoder.read(payload.byteStream(), operation);
                operation.check();
                return text;
            }
        } catch (MobileAiFailure error) {
            operation.check();
            throw error;
        } catch (InterruptedIOException error) {
            operation.check();
            throw timeout();
        } catch (IOException | RuntimeException error) {
            operation.check();
            throw new MobileAiFailure("AI_NETWORK", "无法连接模型服务，请检查地址和网络后重试。");
        } finally {
            operation.active.set(null);
        }
    }

    private static byte[] requestBody(MobileAiConfig config, List<Message> messages) throws MobileAiFailure {
        byte[] body;
        try {
            JSONArray entries = new JSONArray();
            for (Message message : messages) {
                entries.put(new JSONObject().put("role", message.role()).put("content", message.content()));
            }
            body = VaultText.encode(new JSONObject().put("model", config.model()).put("messages", entries)
                .put("stream", false).toString());
        } catch (IOException | JSONException error) {
            throw invalidRequest();
        }
        if (body.length > MAX_REQUEST) throw requestTooLarge();
        return body;
    }

    private static JSONObject responseJson(InputStream input, Operation operation) throws IOException {
        byte[] buffer = new byte[16 * 1024];
        ByteArrayOutputStream content = new ByteArrayOutputStream();
        for (int count; (count = input.read(buffer)) != -1;) {
            operation.check();
            if (count > MAX_RESPONSE - content.size()) throw responseTooLarge();
            content.write(buffer, 0, count);
        }
        try {
            return new JSONObject(VaultText.decode(content.toByteArray()));
        } catch (IOException | JSONException error) {
            throw incompatibleResponse();
        }
    }

    private static String completionText(InputStream input, Operation operation) throws IOException {
        JSONObject json = responseJson(input, operation);
        try {
            JSONArray choices = json.getJSONArray("choices");
            Object value = choices.getJSONObject(0).getJSONObject("message").opt("content");
            if (value instanceof String text && !text.trim().isEmpty()) return text;
        } catch (JSONException error) {
            // 模型输出可能含服务内部信息，只返回固定的错误信息。
        }
        throw incompatibleResponse();
    }

    private static String transcriptionText(InputStream input, Operation operation) throws IOException {
        Object value = responseJson(input, operation).opt("text");
        if (value instanceof String text && !text.trim().isEmpty()) return text;
        throw incompatibleResponse();
    }

    static MobileAiFailure attachmentInvalid() {
        return new MobileAiFailure("AI_ATTACHMENT_INVALID", "音频附件无法读取，请重新打开后重试。");
    }

    private static MobileAiFailure invalidRequest() {
        return new MobileAiFailure("AI_INVALID_REQUEST", "请求内容无效。");
    }

    private static MobileAiFailure requestTooLarge() {
        return new MobileAiFailure("AI_TOO_LARGE", "要发送的内容过大，请缩小范围后重试。");
    }

    private static MobileAiFailure responseTooLarge() {
        return new MobileAiFailure("AI_TOO_LARGE", "模型回复过大。");
    }

    private static MobileAiFailure incompatibleResponse() {
        return new MobileAiFailure("AI_INCOMPATIBLE_RESPONSE", "模型服务没有返回可读取的文本回复。");
    }

    private static MobileAiFailure timeout() {
        return new MobileAiFailure("AI_TIMEOUT", "模型服务响应超时，请重试。");
    }

    private static MobileAiFailure providerError(int status) {
        String message = switch (status) {
            case 401, 403 -> "模型服务拒绝访问，请检查模型和 API 密钥。";
            case 429 -> "模型服务正在限流，请稍后重试。";
            default -> status >= 300 && status < 400
                ? "模型服务返回了重定向，请检查服务地址。"
                : "模型服务暂时无法完成请求。";
        };
        return new MobileAiFailure("AI_PROVIDER", message);
    }
}
