package com.codereader.mobile;

import java.util.Locale;

final class VaultPath {
    private VaultPath() {}

    static String[] visibleParts(String value) {
        String[] parts = relativeParts(value);
        for (String part : parts) {
            if (!validSegment(part)) throw unsafePath();
        }
        return parts;
    }

    static String[] relativeParts(String value) {
        if (windowsAbsolute(value)) throw unsafePath();
        String[] parts = value.split("/", -1);
        for (String part : parts) {
            if (part.isEmpty() || part.startsWith(".") || part.indexOf('\\') >= 0 || part.indexOf(0) >= 0) throw unsafePath();
        }
        return parts;
    }

    private static boolean windowsAbsolute(String value) {
        if (value.length() < 3 || value.charAt(1) != ':' || value.charAt(2) != '/') return false;
        char first = value.charAt(0);
        return (first >= 'a' && first <= 'z') || (first >= 'A' && first <= 'Z');
    }

    private static IllegalArgumentException unsafePath() {
        return new IllegalArgumentException("请选择知识库中的可见相对路径。");
    }

    static boolean validSegment(String value) {
        if (value.isEmpty() || value.equals(".") || value.equals("..")) return false;
        for (int index = 0; index < value.length(); index++) {
            char character = value.charAt(index);
            if (character < 32 || character == 127 || character == '/' || character == '\\' || character == ':') {
                return false;
            }
        }
        return true;
    }

    static String extension(String name) {
        int dot = name.lastIndexOf('.');
        return dot < 1 ? "" : name.substring(dot + 1).toLowerCase(Locale.ROOT);
    }

    static String attachmentExtension(String name) {
        String extension = extension(name);
        return switch (extension) {
            case "png", "jpg", "jpeg", "gif", "webp", "bmp", "svg", "avif",
                 "mp4", "m4v", "mov", "webm", "mkv", "ogv",
                 "mp3", "m4a", "aac", "wav", "ogg", "oga", "opus", "flac", "mpeg", "mpga", "pdf", "epub" -> extension;
            default -> "";
        };
    }

    static String transcriptionMimeType(String extension) {
        return switch (extension) {
            case "m4a" -> "audio/mp4";
            case "mp3", "mpga" -> "audio/mpeg";
            case "mpeg" -> "video/mpeg";
            case "wav" -> "audio/wav";
            case "ogg" -> "audio/ogg";
            case "flac" -> "audio/flac";
            case "webm" -> "video/webm";
            case "mp4" -> "video/mp4";
            default -> null;
        };
    }
}
