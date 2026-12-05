package com.codereader.mobile;

import java.net.URI;
import java.net.URISyntaxException;
import java.util.Locale;

record MobileAiConfig(String baseUrl, String model, String apiKey, String transcriptionModel) {
    private static final String COMPLETIONS = "/chat/completions";

    static MobileAiConfig save(MobileAiConfig previous, String baseUrl, String model, String keyInput) {
        return save(previous, baseUrl, model, keyInput, null);
    }

    static MobileAiConfig save(MobileAiConfig previous, String baseUrl, String model, String keyInput, String transcriptionInput) {
        String endpoint = normalizeBaseUrl(baseUrl);
        if (model == null) throw invalid();
        String modelName = optionalModel(model);
        String transcription = optionalModel(transcriptionInput);
        if (modelName == null && transcription == null) throw invalid();
        String key = keyInput == null ? null : normalizeKey(keyInput);
        if (keyInput == null && previous != null && endpoint.equals(previous.baseUrl)) key = previous.apiKey;
        if (key != null && isLoopbackHttp(endpoint)) throw invalid();
        return new MobileAiConfig(endpoint, modelName == null ? "" : modelName, key, transcription);
    }

    static String normalizeBaseUrl(String input) {
        String value = plainField(input, 2048);
        try {
            URI uri = new URI(value);
            String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.ROOT);
            String host = uri.getHost();
            if (host == null || uri.getRawUserInfo() != null || uri.getRawQuery() != null || uri.getRawFragment() != null
                || uri.getRawAuthority().endsWith(":")) throw invalid();

            host = host.toLowerCase(Locale.ROOT);
            if (host.indexOf(':') >= 0 && !host.startsWith("[")) host = "[" + host + "]";
            if (!"https".equals(scheme) && !("http".equals(scheme) && loopback(host))) throw invalid();

            int port = uri.getPort();
            if (port == 0 || port > 65535) throw invalid();
            if ((port == 443 && "https".equals(scheme)) || (port == 80 && "http".equals(scheme))) port = -1;

            String path = uri.getRawPath();
            for (String segment : path.toLowerCase(Locale.ROOT).split("/")) {
                String dots = segment.replace("%2e", ".");
                if (".".equals(dots) || "..".equals(dots) || segment.contains("%2f") || segment.contains("%5c")) throw invalid();
            }
            path = path.replaceFirst("/+$", "");
            if (path.endsWith(COMPLETIONS)) path = path.substring(0, path.length() - COMPLETIONS.length()).replaceFirst("/+$", "");
            if (path.isEmpty()) path = "/v1";

            String normalized = new URI(scheme + "://" + host + (port < 0 ? "" : ":" + port) + path).toASCIIString();
            if (normalized.length() > 2048) throw invalid();
            return normalized;
        } catch (URISyntaxException error) {
            throw invalid();
        }
    }

    static boolean isLoopbackHttp(String normalized) {
        return normalized.startsWith("http://");
    }

    String completionUrl() {
        return baseUrl + COMPLETIONS;
    }

    String transcriptionUrl() {
        return baseUrl + "/audio/transcriptions";
    }

    void requireTranscription(String expectedBaseUrl, String expectedModel) throws MobileAiFailure {
        if (transcriptionModel == null) throw new MobileAiFailure("AI_NOT_CONFIGURED", "请先配置音频转录模型。");
        if (!baseUrl.equals(expectedBaseUrl) || !transcriptionModel.equals(expectedModel)) throw changed();
    }

    static MobileAiFailure changed() {
        return new MobileAiFailure("AI_CONFIG_CHANGED", "转录配置已更改，请重新确认发送目标。");
    }

    boolean hasApiKey() {
        return apiKey != null;
    }

    private static boolean loopback(String host) {
        return "localhost".equals(host) || "127.0.0.1".equals(host) || "[::1]".equals(host);
    }

    private static String plainField(String value, int limit) {
        if (value == null || value.length() > limit) throw invalid();
        String text = value.trim();
        if (text.isEmpty() || text.chars().anyMatch(Character::isISOControl)) throw invalid();
        return text;
    }

    private static String optionalModel(String value) {
        if (value == null) return null;
        if (value.length() > 256) throw invalid();
        return value.trim().isEmpty() ? null : plainField(value, 256);
    }

    private static String normalizeKey(String value) {
        if (value.length() > 4096) throw invalid();
        String key = value.trim();
        if (key.chars().anyMatch(character -> character < 0x21 || character > 0x7e)) throw invalid();
        return key.isEmpty() ? null : key;
    }

    private static IllegalArgumentException invalid() {
        return new IllegalArgumentException("请检查模型名称和服务地址。API 密钥需要使用 HTTPS。");
    }

    @Override
    public String toString() {
        return "MobileAiConfig";
    }
}
