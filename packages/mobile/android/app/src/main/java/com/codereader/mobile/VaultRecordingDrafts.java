package com.codereader.mobile;

import android.util.AtomicFile;
import java.io.File;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.io.RandomAccessFile;
import org.json.JSONException;
import org.json.JSONObject;

class VaultRecordingDrafts {
    enum Phase { RECORDING, PENDING, SAVED, INTERRUPTED }

    record Capture(String id, long startedAt, Phase phase, Long durationMs) {
        Capture withPhase(Phase next, Long duration) {
            return new Capture(id, startedAt, next, duration);
        }
    }

    private static final int MAX_JOURNAL = 4096;
    private static final long FINALIZATION_RESERVE = 1024 * 1024;
    private final File root;
    private final AtomicFile journal;

    VaultRecordingDrafts(File directory) throws IOException {
        root = directory.getCanonicalFile();
        if (!root.mkdir() && !root.isDirectory()) throw new IOException("无法准备原始录音目录。");
        journal = new AtomicFile(new File(root, "capture.json"));
    }

    File source(String id) {
        VaultShareRules.requireId(id);
        return new File(root, id + ".m4a");
    }

    long recordingBudget() throws IOException {
        // 保存使用同一私有卷上的原文件和收件箱副本，留一半空间作副本，另保留封装和记录所需空间。
        long bytes = root.getUsableSpace() / 2 - FINALIZATION_RESERVE;
        if (bytes <= FINALIZATION_RESERVE) throw new IOException("本机空间不足，无法安全保存录音。");
        return bytes;
    }

    Capture read() throws IOException {
        try (var input = journal.openRead()) {
            byte[] buffer = new byte[MAX_JOURNAL];
            int size = 0;
            int count;
            while (size < buffer.length && (count = input.read(buffer, size, buffer.length - size)) != -1) size += count;
            if (size == buffer.length) throw new IOException("录音状态记录过长。");
            JSONObject data = new JSONObject(VaultText.decode(java.util.Arrays.copyOf(buffer, size)));
            String id = data.getString("id");
            long startedAt = data.getLong("startedAt");
            long duration = data.optLong("durationMs", -1);
            if (!VaultShareRules.validId(id) || startedAt <= 0) throw new IOException("录音状态记录无效。");
            return new Capture(id, startedAt, Phase.valueOf(data.getString("phase")), duration < 0 ? null : duration);
        } catch (FileNotFoundException missing) {
            if (journal.getBaseFile().exists()) throw missing;
            return null;
        } catch (JSONException | IllegalArgumentException error) {
            throw new IOException("无法读取录音状态。", error);
        }
    }

    void syncSource(String id) throws IOException {
        File source = source(id);
        if (!source.isFile() || !source.getCanonicalFile().equals(source)) throw new IOException("原始录音无法读取。");
        try (var audio = new RandomAccessFile(source, "rw")) { audio.getFD().sync(); }
    }

    void write(Capture state) throws IOException {
        byte[] bytes;
        try {
            bytes = VaultText.encode(new JSONObject().put("id", state.id()).put("startedAt", state.startedAt())
                .put("phase", state.phase().name()).put("durationMs", state.durationMs()).toString());
        } catch (JSONException error) {
            throw new IOException("无法记录录音状态。", error);
        }
        var stream = journal.startWrite();
        try {
            stream.write(bytes);
            stream.getFD().sync();
            journal.finishWrite(stream);
        } catch (IOException | RuntimeException error) {
            journal.failWrite(stream);
            throw error;
        }
        if (!state.equals(read())) throw new IOException("无法确认录音状态已保存。");
    }

    void cleanSaved(Capture state) {
        File source = source(state.id());
        // 仅清理已交付收件箱的源文件，或者从未写入任何字节的占位文件。
        if (state.phase() == Phase.SAVED || source.length() == 0) source.delete();
    }
}
