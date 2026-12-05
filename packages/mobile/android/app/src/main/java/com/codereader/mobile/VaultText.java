package com.codereader.mobile;

import java.nio.ByteBuffer;
import java.nio.CharBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;

final class VaultText {
    private VaultText() {}

    static String[] path(String value) {
        String[] parts = VaultPath.visibleParts(value);
        if (!supportedName(parts[parts.length - 1])) {
            throw new IllegalArgumentException("此文档类型暂不支持。");
        }
        return parts;
    }

    static boolean supportedName(String value) {
        return switch (VaultPath.extension(value)) {
            case "md", "markdown", "mdown", "mkd", "txt", "text", "tex", "latex", "ltx", "canvas", "base" -> true;
            default -> false;
        };
    }

    static void validateWritableName(String value) throws CharacterCodingException {
        if (encode(value).length > 255 || value.chars().anyMatch(character -> "\"*<>?|".indexOf(character) >= 0)) {
            throw new IllegalArgumentException("文件名包含设备存储不支持的字符，或文件名过长。");
        }
    }

    static String decode(byte[] bytes) throws CharacterCodingException {
        return StandardCharsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(bytes)).toString();
    }

    static byte[] encode(String text) throws CharacterCodingException {
        ByteBuffer encoded = StandardCharsets.UTF_8.newEncoder().encode(CharBuffer.wrap(text));
        byte[] bytes = new byte[encoded.remaining()];
        encoded.get(bytes);
        return bytes;
    }

    static String revision(byte[] bytes) {
        return hex(digest().digest(bytes));
    }

    static MessageDigest digest() {
        try {
            return MessageDigest.getInstance("SHA-256");
        } catch (NoSuchAlgorithmException error) {
            throw new IllegalStateException(error);
        }
    }

    static String hex(byte[] digest) {
        StringBuilder hex = new StringBuilder(digest.length * 2);
        for (byte value : digest) {
            hex.append(Character.forDigit((value & 0xf0) >>> 4, 16));
            hex.append(Character.forDigit(value & 0x0f, 16));
        }
        return hex.toString();
    }
}
