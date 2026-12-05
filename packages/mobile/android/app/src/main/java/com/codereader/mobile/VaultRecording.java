package com.codereader.mobile;

import java.io.File;
import java.io.IOException;
import java.util.UUID;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;

/** 串行使用。停止设备后先保存可恢复状态，再发布收件箱副本。 */
final class VaultRecording {
    interface Input {
        void start(File target, long maximumBytes, BooleanSupplier foreground, Runnable interruption) throws IOException;
        boolean stop();
    }

    interface Factory { Input create(); }
    interface Probe { AudioInfo inspect(File path); }
    record AudioInfo(boolean hasAudio, Long durationMs) {}

    static final class Failure extends IOException {
        final String code;
        Failure(String code, String message) {
            super(message);
            this.code = code;
        }
    }

    private final VaultRecordingDrafts drafts;
    private final VaultShareInbox inbox;
    private final Factory factory;
    private final Probe probe;
    private final Consumer<Boolean> changed;
    private VaultRecordingDrafts.Capture current;
    private Input input;
    private Object owner;
    private boolean loaded;

    VaultRecording(VaultRecordingDrafts drafts, VaultShareInbox inbox, Factory factory, Probe probe, Consumer<Boolean> changed) {
        this.drafts = drafts;
        this.inbox = inbox;
        this.factory = factory;
        this.probe = probe;
        this.changed = changed;
    }

    VaultRecordingDrafts.Capture start(Object owner, BooleanSupplier foreground) throws IOException {
        restore();
        if (current != null) throw new Failure("RECORDING_BUSY", "请先保存当前录音。");
        if (!foreground.getAsBoolean()) throw inactive();
        long budget = drafts.recordingBudget();
        var state = new VaultRecordingDrafts.Capture(UUID.randomUUID().toString(), System.currentTimeMillis(),
            VaultRecordingDrafts.Phase.RECORDING, null);
        var device = factory.create();
        drafts.write(state);
        try {
            device.start(drafts.source(state.id()), budget, foreground, () -> interrupt(state.id()));
        } catch (IOException | RuntimeException error) {
            device.stop();
            var interrupted = state.withPhase(VaultRecordingDrafts.Phase.INTERRUPTED, null);
            try {
                drafts.write(interrupted);
                drafts.cleanSaved(interrupted);
            } catch (IOException saveError) {
                loaded = false;
            }
            throw error;
        }
        this.owner = owner;
        this.input = device;
        this.current = state;
        changed.accept(false);
        return state;
    }

    VaultRecordingDrafts.Capture status() throws IOException {
        restore();
        return current;
    }

    String stop(String id) throws IOException {
        VaultShareRules.requireId(id);
        restore();
        if (current == null || !current.id().equals(id)) {
            if (inbox.hasRecording(id)) return id;
            throw new Failure("RECORDING_MISSING", "录音不存在或已失效。");
        }
        if (input != null) finishCapture();
        return publish();
    }

    void pause(Object owner) {
        if (this.owner == owner && input != null) interrupt(current.id());
    }

    private void interrupt(String id) {
        if (input == null || !current.id().equals(id)) return;
        try {
            stop(id);
        } catch (IOException | RuntimeException error) {
            android.util.Log.w("MobileRecording", "录音停止后未能立即保存。");
        }
    }

    private void restore() throws IOException {
        if (loaded) return;
        var state = drafts.read();
        if (state != null) {
            File source = drafts.source(state.id());
            if (state.phase() == VaultRecordingDrafts.Phase.SAVED || inbox.hasRecording(state.id())) {
                if (state.phase() != VaultRecordingDrafts.Phase.SAVED) {
                    inbox.publishRecording(state.id(), state.startedAt(), state.durationMs(), source);
                }
                acknowledge(state);
            } else if (state.phase() == VaultRecordingDrafts.Phase.PENDING && source.isFile() && source.length() > 0) {
                current = state;
            } else if (state.phase() == VaultRecordingDrafts.Phase.RECORDING) {
                AudioInfo audio = probe.inspect(source);
                if (audio.hasAudio()) {
                    var pending = state.withPhase(VaultRecordingDrafts.Phase.PENDING, audio.durationMs());
                    drafts.write(pending);
                    current = pending;
                } else {
                    // 被系统杀死时容器可能尚未封装完成。保留其原始字节并允许开始新录音。
                    var interrupted = state.withPhase(VaultRecordingDrafts.Phase.INTERRUPTED, null);
                    drafts.write(interrupted);
                    drafts.cleanSaved(interrupted);
                }
            }
        }
        loaded = true;
        if (current != null) changed.accept(false);
    }

    private void finishCapture() throws IOException {
        var device = input;
        input = null;
        owner = null;
        boolean finalized = device.stop();
        var state = current;
        File source = drafts.source(state.id());
        AudioInfo audio = probe.inspect(source);
        if (source.length() <= 0 || (!finalized && !audio.hasAudio())) {
            current = null;
            try {
                var interrupted = state.withPhase(VaultRecordingDrafts.Phase.INTERRUPTED, null);
                drafts.write(interrupted);
                drafts.cleanSaved(interrupted);
            } finally {
                changed.accept(false);
            }
            throw new Failure("RECORDING_INCOMPLETE", "没有可播放的录音，无法加入收件箱。");
        }
        current = state.withPhase(VaultRecordingDrafts.Phase.PENDING, audio.durationMs());
        changed.accept(false);
    }

    private String publish() throws IOException {
        var state = current;
        if (!inbox.hasRecording(state.id())) {
            drafts.syncSource(state.id());
            drafts.write(state);
        }
        String id = inbox.publishRecording(state.id(), state.startedAt(), state.durationMs(), drafts.source(state.id()));
        current = null;
        acknowledge(state);
        changed.accept(true);
        return id;
    }

    private void acknowledge(VaultRecordingDrafts.Capture state) {
        var saved = state.withPhase(VaultRecordingDrafts.Phase.SAVED, state.durationMs());
        try {
            if (state.phase() != VaultRecordingDrafts.Phase.SAVED) drafts.write(saved);
        } catch (IOException | RuntimeException error) {
            // 收件箱已持久发布。重启后仍可通过收件项目或消费标记识别此录音。
            android.util.Log.w("MobileRecording", "录音已保存，暂时无法更新草稿状态。");
        }
        try {
            drafts.cleanSaved(saved);
        } catch (RuntimeException error) {
            android.util.Log.w("MobileRecording", "录音已保存，暂时无法清理草稿文件。");
        }
    }

    static Failure inactive() {
        return new Failure("RECORDING_INACTIVE", "请在应用前台开始录音。");
    }
}
