package com.codereader.mobile;

import android.content.Context;
import android.media.AudioManager;
import android.media.AudioRecordingConfiguration;
import android.media.MediaMetadataRetriever;
import android.media.MediaRecorder;
import android.os.Build;
import android.os.Handler;
import java.io.File;
import java.io.IOException;
import java.util.List;
import java.util.function.BooleanSupplier;

final class VaultAndroidRecorder implements VaultRecording.Input {
    private final Context context;
    private final Handler handler;
    private MediaRecorder recorder;
    private AudioManager.AudioRecordingCallback recordingCallback;

    VaultAndroidRecorder(Context context, Handler handler) {
        this.context = context;
        this.handler = handler;
    }

    @Override
    @SuppressWarnings("deprecation")
    public void start(File target, long maximumBytes, BooleanSupplier foreground, Runnable interruption) throws IOException {
        MediaRecorder nativeRecorder = Build.VERSION.SDK_INT >= Build.VERSION_CODES.S ? new MediaRecorder(context) : new MediaRecorder();
        recorder = nativeRecorder;
        try {
            nativeRecorder.setAudioSource(MediaRecorder.AudioSource.MIC);
            nativeRecorder.setOutputFormat(MediaRecorder.OutputFormat.MPEG_4);
            nativeRecorder.setAudioEncoder(MediaRecorder.AudioEncoder.AAC);
            nativeRecorder.setAudioChannels(1);
            nativeRecorder.setAudioEncodingBitRate(64_000);
            nativeRecorder.setMaxFileSize(maximumBytes);
            nativeRecorder.setOutputFile(target.getAbsolutePath());
            nativeRecorder.setOnErrorListener((source, code, extra) -> interruption.run());
            nativeRecorder.setOnInfoListener((source, code, extra) -> {
                if (code == MediaRecorder.MEDIA_RECORDER_INFO_MAX_FILESIZE_APPROACHING ||
                    code == MediaRecorder.MEDIA_RECORDER_INFO_MAX_FILESIZE_REACHED) interruption.run();
            });
            nativeRecorder.prepare();
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                recordingCallback = new AudioManager.AudioRecordingCallback() {
                    @Override
                    public void onRecordingConfigChanged(List<AudioRecordingConfiguration> configurations) {
                        if (recorder != nativeRecorder) return;
                        var active = nativeRecorder.getActiveRecordingConfiguration();
                        if (active != null && active.isClientSilenced()) interruption.run();
                    }
                };
                nativeRecorder.registerAudioRecordingCallback(handler::post, recordingCallback);
            }
            if (!foreground.getAsBoolean()) throw VaultRecording.inactive();
            nativeRecorder.start();
        } catch (RuntimeException | IOException error) {
            release(nativeRecorder);
            throw error;
        }
    }

    @Override
    public boolean stop() {
        MediaRecorder current = recorder;
        if (current == null) return false;
        try {
            current.stop();
            return true;
        } catch (RuntimeException error) {
            // 系统可能已停止设备，或还没有采集到有效的音频帧。由上层验证实际输出。
            return false;
        } finally {
            release(current);
        }
    }

    private void release(MediaRecorder device) {
        recorder = null;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q && recordingCallback != null) {
            try { device.unregisterAudioRecordingCallback(recordingCallback); } catch (RuntimeException ignored) {}
            recordingCallback = null;
        }
        try { device.release(); } catch (RuntimeException ignored) {}
    }

    static VaultRecording.AudioInfo inspect(File path) {
        if (!path.isFile() || path.length() == 0) return new VaultRecording.AudioInfo(false, null);
        MediaMetadataRetriever retriever = new MediaMetadataRetriever();
        try {
            retriever.setDataSource(path.getAbsolutePath());
            boolean audio = "yes".equals(retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_HAS_AUDIO));
            String duration = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION);
            Long milliseconds = duration == null ? null : Long.valueOf(duration);
            return new VaultRecording.AudioInfo(audio, milliseconds != null && milliseconds >= 0 ? milliseconds : null);
        } catch (RuntimeException error) {
            return new VaultRecording.AudioInfo(false, null);
        } finally {
            try { retriever.release(); } catch (IOException | RuntimeException ignored) {}
        }
    }
}
