package com.codereader.mobile;

import android.content.ClipData;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;

final class VaultAndroidShare {
    record Incoming(String title, String text, String url, String mimeType, List<Uri> files, boolean rejectedAttachment) {}

    private VaultAndroidShare() {}

    static boolean supports(Intent intent) {
        return intent != null && (Intent.ACTION_SEND.equals(intent.getAction()) || Intent.ACTION_SEND_MULTIPLE.equals(intent.getAction()));
    }

    @SuppressWarnings("deprecation")
    static Incoming parse(Intent intent) {
        String title = nonBlank(intent.getCharSequenceExtra(Intent.EXTRA_SUBJECT));
        if (title == null) title = nonBlank(intent.getCharSequenceExtra(Intent.EXTRA_TITLE));
        Bundle extras = intent.getExtras();
        Set<String> texts = new LinkedHashSet<>();
        if (extras != null) addTexts(texts, extras.get(Intent.EXTRA_TEXT));

        Set<Uri> carriers = new LinkedHashSet<>();
        ClipData clip = intent.getClipData();
        if (clip != null) {
            for (int i = 0; i < clip.getItemCount(); i++) {
                ClipData.Item item = clip.getItemAt(i);
                if (item.getUri() != null) carriers.add(item.getUri());
                addText(texts, item.getText());
            }
        }
        if (intent.getData() != null) carriers.add(intent.getData());

        boolean mayRead = (intent.getFlags() & Intent.FLAG_GRANT_READ_URI_PERMISSION) != 0;
        Set<Uri> attachments = new LinkedHashSet<>();
        boolean rejectedAttachment = false;
        for (Uri uri : carriers) {
            if (VaultShareRules.webUrl(uri.toString()) != null) texts.add(uri.toString());
            else if (mayRead && "content".equals(uri.getScheme()) && uri.getAuthority() != null) attachments.add(uri);
            else rejectedAttachment = true;
        }
        // Android 在发送前将旧 EXTRA_STREAM 迁移至 ClipData。仅用原始参数发现缺少授权的附件。
        Object streams = extras == null ? null : extras.get(Intent.EXTRA_STREAM);
        if (streams instanceof Uri uri) rejectedAttachment |= !carriers.contains(uri);
        else if (streams instanceof List<?> list) {
            for (Object stream : list) {
                if (stream instanceof Uri uri && !carriers.contains(uri)) rejectedAttachment = true;
            }
        }

        String url = null;
        for (String text : texts) {
            url = VaultShareRules.webUrl(text);
            if (url != null) break;
        }
        if (url != null) texts.remove(url);
        String text = texts.isEmpty() ? null : String.join("\n\n", texts);
        return new Incoming(title, text, url, intent.getType(), List.copyOf(attachments), rejectedAttachment);
    }

    private static void addTexts(Set<String> texts, Object value) {
        if (value instanceof CharSequence text) addText(texts, text);
        else if (value instanceof CharSequence[] array) {
            for (CharSequence text : array) addText(texts, text);
        } else if (value instanceof List<?> list) {
            for (Object element : list) {
                if (element instanceof CharSequence text) addText(texts, text);
            }
        }
    }

    private static void addText(Set<String> texts, CharSequence text) {
        String value = nonBlank(text);
        if (value != null) texts.add(value);
    }

    private static String nonBlank(CharSequence value) {
        if (value == null) return null;
        String string = value.toString();
        return string.trim().isEmpty() ? null : string;
    }
}
