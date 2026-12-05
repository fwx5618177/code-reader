package com.codereader.mobile;

import android.util.JsonReader;
import android.util.JsonToken;
import android.util.JsonWriter;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.StringReader;
import java.io.StringWriter;

final class VaultTrashMetadata {
    private static final int MAX_BYTES = 32 * 1024;

    private VaultTrashMetadata() {}

    static byte[] write(VaultTrash.Origin origin) throws IOException {
        StringWriter text = new StringWriter();
        try (JsonWriter writer = new JsonWriter(text)) {
            writer.beginObject();
            writer.name("originalPath").value(origin.originalPath());
            writer.name("deletedAt").value(origin.deletedAt());
            writer.endObject();
        }
        byte[] encoded = VaultText.encode(text.toString());
        if (encoded.length > MAX_BYTES) throw new IOException("原路径过长，无法保存回收站记录。");
        return encoded;
    }

    static VaultTrash.Origin read(InputStream stream) throws IOException {
        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        byte[] buffer = new byte[4096];
        int read;
        while ((read = stream.read(buffer)) != -1) {
            if (bytes.size() + read > MAX_BYTES) return null;
            bytes.write(buffer, 0, read);
        }

        try (JsonReader reader = new JsonReader(new StringReader(VaultText.decode(bytes.toByteArray())))) {
            reader.beginObject();
            String path = null;
            Long deletedAt = null;
            while (reader.hasNext()) {
                String key = reader.nextName();
                if ("originalPath".equals(key) && path == null && reader.peek() == JsonToken.STRING) {
                    path = reader.nextString();
                } else if ("deletedAt".equals(key) && deletedAt == null && reader.peek() == JsonToken.NUMBER) {
                    deletedAt = Long.valueOf(reader.nextString());
                } else {
                    return null;
                }
            }
            reader.endObject();
            return path != null && deletedAt != null && reader.peek() == JsonToken.END_DOCUMENT
                ? new VaultTrash.Origin(path, deletedAt) : null;
        } catch (IOException | IllegalStateException | NumberFormatException error) {
            return null;
        }
    }
}
