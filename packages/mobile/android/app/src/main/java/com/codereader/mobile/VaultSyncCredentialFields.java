package com.codereader.mobile;

import java.net.URI;
import java.net.URISyntaxException;
import java.nio.charset.CharacterCodingException;
import java.util.Arrays;
import java.util.Locale;
import java.util.regex.Pattern;

final class VaultSyncCredentialFields {
    static final String PROFILE_SCOPE = "account-profile";
    private static final Pattern REMOTE = Pattern.compile("[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}");
    private static final Pattern VAULT = Pattern.compile("[A-Za-z0-9_-]{1,128}");
    private static final Pattern TOKEN = Pattern.compile("[!-~]{32,4096}");
    private static final int MAX_ENDPOINT = 2048;
    private static final int MAX_PASSPHRASE = 16 * 1024;
    private VaultSyncCredentialFields() {}

    record Scope(String folderId, String transport) {
        Scope {
            if (folderId == null || !VAULT.matcher(folderId).matches()
                || !("folder".equals(transport) || "relay".equals(transport)
                    || ("preferences".equals(transport) && PROFILE_SCOPE.equals(folderId)))) {
                throw new IllegalArgumentException("同步凭据范围无效。");
            }
        }

        boolean relay() {
            return !"folder".equals(transport);
        }
    }

    record Binding(Scope scope, String remoteId, String endpoint) {
        Binding {
            if (remoteId == null || !REMOTE.matcher(remoteId).matches()) throw new IllegalArgumentException("同步目标身份无效。");
            if (scope.relay()) validateEndpoint(endpoint);
            else if (endpoint != null) throw new IllegalArgumentException("目录同步不使用中转服务地址。");
        }
    }

    static final class Credentials {
        private final String passphrase;
        private final String token;

        private Credentials(String passphrase, String token) {
            this.passphrase = passphrase;
            this.token = token;
        }

        String passphrase() {
            return passphrase;
        }

        String token() {
            return token;
        }
    }

    static Credentials credentials(Scope scope, String passphrase, String token) {
        if (passphrase == null || passphrase.isEmpty() || passphrase.length() > MAX_PASSPHRASE) {
            throw new IllegalArgumentException("同步口令长度无效。");
        }
        try {
            byte[] encoded = VaultText.encode(passphrase);
            int length = encoded.length;
            Arrays.fill(encoded, (byte) 0);
            if (length > MAX_PASSPHRASE) throw new IllegalArgumentException("同步口令长度无效。");
        } catch (CharacterCodingException error) {
            throw new IllegalArgumentException("同步口令编码无效。");
        }
        if (scope.relay() ? token == null || !TOKEN.matcher(token).matches() : token != null) {
            throw new IllegalArgumentException("同步访问令牌无效。");
        }
        return new Credentials(passphrase, token);
    }

    private static void validateEndpoint(String value) {
        if (value == null || value.isEmpty() || value.length() > MAX_ENDPOINT || value.endsWith("/")
            || value.chars().anyMatch(character -> character <= 32 || character >= 127)) throw invalidEndpoint();
        try {
            URI uri = new URI(value);
            String scheme = uri.getScheme();
            String host = uri.getHost();
            int port = uri.getPort();
            boolean https = "https".equals(scheme);
            if (host == null || !host.equals(host.toLowerCase(Locale.ROOT)) || (!https && !("http".equals(scheme) && loopback(host)))
                || uri.getRawUserInfo() != null || uri.getRawQuery() != null || uri.getRawFragment() != null
                || port > 65535 || port == (https ? 443 : 80)
                || !uri.getRawAuthority().equals(host + (port == -1 ? "" : ":" + port))) throw invalidEndpoint();
            for (String segment : uri.getRawPath().split("/", -1)) {
                String dots = segment.toLowerCase(Locale.ROOT).replace("%2e", ".");
                if (dots.equals(".") || dots.equals("..")) throw invalidEndpoint();
            }
        } catch (URISyntaxException error) {
            throw invalidEndpoint();
        }
    }

    private static IllegalArgumentException invalidEndpoint() {
        return new IllegalArgumentException("中转服务地址无效或未规范化。");
    }

    private static boolean loopback(String host) {
        return "localhost".equals(host) || "127.0.0.1".equals(host) || "[::1]".equals(host);
    }
}
