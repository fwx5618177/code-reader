package com.codereader.mobile;

import java.io.IOException;
import java.net.URI;
import java.net.URISyntaxException;
import java.util.regex.Pattern;

final class VaultShareRules {
    private static final Pattern ID = Pattern.compile("[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}");

    private VaultShareRules() {}

    static boolean validId(String value) {
        return value != null && ID.matcher(value).matches();
    }

    static void requireId(String value) {
        if (!validId(value)) throw new IllegalArgumentException("分享项目标识无效。");
    }

    static String[] destination(String path) throws IOException {
        String[] parts = VaultPath.visibleParts(path);
        for (String part : parts) VaultText.validateWritableName(part);
        return parts;
    }

    static String fileName(String value) {
        if (value == null) return "共享附件";
        String base = value.substring(Math.max(value.lastIndexOf('/'), value.lastIndexOf('\\')) + 1).trim();
        StringBuilder safe = new StringBuilder(base.length());
        base.codePoints().forEach(code -> safe.appendCodePoint(unsafeNameCharacter(code) ? '_' : code));
        String name = safe.toString();
        int first = 0;
        while (first < name.length() && name.charAt(first) == '.') first++;
        int last = name.length();
        while (last > first && (name.charAt(last - 1) == '.' || name.charAt(last - 1) == ' ')) last--;
        if (last == first) return "共享附件";
        name = name.substring(first, last);
        int extension = name.lastIndexOf('.');
        String suffix = extension > 0 ? fit(name.substring(extension), 48) : "";
        if (fit(name, 255).equals(name)) return name;
        return fit(extension > 0 ? name.substring(0, extension) : name, 255 - utf8Length(suffix)) + suffix;
    }

    static String webUrl(String value) {
        if (value == null) return null;
        String candidate = value.trim();
        try {
            URI uri = new URI(candidate);
            return ("http".equalsIgnoreCase(uri.getScheme()) || "https".equalsIgnoreCase(uri.getScheme()))
                && uri.getHost() != null && uri.getRawUserInfo() == null ? candidate : null;
        } catch (URISyntaxException error) {
            return null;
        }
    }

    private static boolean unsafeNameCharacter(int code) {
        return code < 32 || code == 127 || (code >= 0xd800 && code <= 0xdfff) || ":<>\"?*|".indexOf(code) >= 0;
    }

    private static String fit(String value, int limit) {
        int used = 0;
        int index = 0;
        while (index < value.length()) {
            int code = value.codePointAt(index);
            int bytes = width(code);
            if (bytes > limit - used) break;
            used += bytes;
            index += Character.charCount(code);
        }
        return value.substring(0, index);
    }

    private static int utf8Length(String text) {
        return text.codePoints().map(VaultShareRules::width).sum();
    }

    private static int width(int code) {
        if (code < 0x80) return 1;
        if (code < 0x800) return 2;
        return code <= 0xffff ? 3 : 4;
    }
}
