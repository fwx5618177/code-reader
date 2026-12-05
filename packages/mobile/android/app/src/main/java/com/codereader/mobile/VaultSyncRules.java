package com.codereader.mobile;

import java.nio.charset.CharacterCodingException;
import java.util.Locale;
import java.util.Objects;
import java.util.regex.Pattern;

final class VaultSyncRules {
    static final int MAX_CHUNK = 256 * 1024;
    private static final Pattern MARKER = Pattern.compile(
        "devices/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/missing-blobs/[0-9a-f]{64}");

    private VaultSyncRules() {}

    record Expected(boolean supplied, String stamp) {
        void requireVaultCas(String role) {
            if ("vault".equals(role) && !supplied) throw new IllegalArgumentException("更新知识库文件需要提供版本。");
        }

        void check(String current) throws VaultSyncException {
            if (!supplied || Objects.equals(stamp, current)) return;
            if (stamp == null) throw VaultSyncException.occupied();
            throw VaultSyncException.changed();
        }
    }

    static String[] parts(String path, boolean allowRoot) throws VaultSyncException {
        if (allowRoot && path.isEmpty()) return new String[0];
        String[] parts = VaultPath.relativeParts(path);
        // 先验证整条相对路径，再将 Android 无法保留的文件名报告为同步冲突。
        for (String part : parts) {
            if (!VaultPath.validSegment(part)) throw VaultSyncException.occupied();
            try {
                VaultText.validateWritableName(part);
            } catch (CharacterCodingException | IllegalArgumentException error) {
                throw VaultSyncException.occupied();
            }
        }
        return parts;
    }

    static void requireExchangeMarker(String path) {
        if (!MARKER.matcher(path).matches()) throw new IllegalArgumentException("只能删除同步交换目录中的附件请求标记。");
    }

    static boolean overlaps(String first, String second) {
        String a = first.toLowerCase(Locale.ROOT);
        String b = second.toLowerCase(Locale.ROOT);
        return a.equals(b) || a.startsWith(b + "/") || b.startsWith(a + "/");
    }
}
