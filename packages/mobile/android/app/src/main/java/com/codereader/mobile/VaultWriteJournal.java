package com.codereader.mobile;

import android.content.Context;
import android.net.Uri;
import android.util.AtomicFile;
import java.io.File;
import java.io.FileNotFoundException;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.UUID;
import org.json.JSONException;
import org.json.JSONObject;

final class VaultWriteJournal {
    record Pending(String path, String token, String original, String revision, boolean publishing) {
        Pending(String path, String original, String revision) {
            this(path, UUID.randomUUID().toString(), original, revision, false);
        }

        Pending readyToPublish() {
            return new Pending(path, token, original, revision, true);
        }

        String stage() {
            return ".code-reader-" + token + ".tmp";
        }

        String backup() {
            return ".code-reader-" + token + ".backup";
        }
    }

    private final AtomicFile file;

    VaultWriteJournal(Context context, Uri tree) {
        String key = VaultText.revision(tree.toString().getBytes(StandardCharsets.UTF_8));
        file = new AtomicFile(new File(context.getNoBackupFilesDir(), "vault-" + key + ".json"));
    }

    Pending read() throws IOException {
        try {
            JSONObject data = new JSONObject(VaultText.decode(file.readFully()));
            String token = UUID.fromString(data.getString("token")).toString();
            return new Pending(data.getString("path"), token, data.isNull("original") ? null : data.getString("original"),
                data.getString("revision"), data.getBoolean("publishing"));
        } catch (FileNotFoundException error) {
            if (file.getBaseFile().exists()) throw error;
            return null;
        } catch (JSONException | IllegalArgumentException error) {
            throw new IOException("无法读取本地写入恢复记录。", error);
        }
    }

    void save(Pending pending) throws IOException {
        byte[] bytes;
        try {
            bytes = VaultText.encode(new JSONObject()
                .put("path", pending.path)
                .put("token", pending.token)
                .put("original", pending.original == null ? JSONObject.NULL : pending.original)
                .put("revision", pending.revision)
                .put("publishing", pending.publishing)
                .toString());
        } catch (JSONException error) {
            throw new IOException("无法记录本地写入恢复信息。", error);
        }

        FileOutputStream output = file.startWrite();
        try {
            output.write(bytes);
            output.getFD().sync();
            file.finishWrite(output);
        } catch (IOException error) {
            file.failWrite(output);
            throw error;
        }
        if (!pending.equals(read())) throw new IOException("无法保存本地写入恢复记录。");
    }

    void clear() {
        file.delete();
    }
}
