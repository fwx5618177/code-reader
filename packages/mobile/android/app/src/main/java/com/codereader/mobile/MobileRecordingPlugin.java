package com.codereader.mobile;

import android.Manifest;
import android.content.Context;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.Looper;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.io.File;
import java.io.IOException;
import java.util.HashSet;
import java.util.Set;
import java.util.concurrent.atomic.AtomicBoolean;
import org.json.JSONObject;

@CapacitorPlugin(name = "MobileRecording", permissions = {
    @Permission(alias = "microphone", strings = { Manifest.permission.RECORD_AUDIO }),
})
public class MobileRecordingPlugin extends Plugin {
    private static RecorderProcess process;
    private final Object owner = new Object();
    private final Handler main = new Handler(Looper.getMainLooper());
    private final AtomicBoolean starting = new AtomicBoolean();
    private RecorderProcess worker;
    private volatile boolean foreground;
    private volatile boolean destroyed;

    @Override
    public void load() {
        worker = process(getContext());
        worker.handler.post(() -> worker.listeners.add(this));
    }

    @PluginMethod
    public void start(PluginCall call) {
        if (!starting.compareAndSet(false, true)) {
            call.reject("正在请求录音。", "RECORDING_BUSY");
            return;
        }
        worker.handler.post(() -> {
            try {
                if (!active()) throw VaultRecording.inactive();
                if (worker.engine().status() != null) throw new VaultRecording.Failure("RECORDING_BUSY", "请先保存当前录音。");
                main.post(() -> requestMicrophone(call));
            } catch (IOException | RuntimeException error) {
                failStart(call, error);
            }
        });
    }

    private void requestMicrophone(PluginCall call) {
        if (!active()) {
            failStart(call, VaultRecording.inactive());
        } else if (getPermissionState("microphone") == PermissionState.GRANTED) {
            startGranted(call);
        } else {
            try {
                requestPermissionForAlias("microphone", call, "microphoneGranted");
            } catch (RuntimeException error) {
                failStart(call, error);
            }
        }
    }

    @PermissionCallback
    private void microphoneGranted(PluginCall call) {
        if (getPermissionState("microphone") != PermissionState.GRANTED) {
            starting.set(false);
            call.reject("录音需要麦克风权限。", "RECORDING_PERMISSION_DENIED");
            return;
        }
        // 授权回调可能早于 Activity 恢复，把启动安排到该生命周期事务之后。
        main.post(() -> startGranted(call));
    }

    private void startGranted(PluginCall call) {
        worker.handler.post(() -> {
            try {
                call.resolve(recording(worker.engine().start(owner, this::active)));
            } catch (IOException | RuntimeException error) {
                reject(call, error, "RECORDING_START_FAILED", "无法开始录音，请检查麦克风和可用存储空间。");
            } finally {
                starting.set(false);
            }
        });
    }

    private void failStart(PluginCall call, Exception error) {
        starting.set(false);
        reject(call, error, "RECORDING_START_FAILED", "无法开始录音，请检查麦克风和可用存储空间。");
    }

    @PluginMethod
    public void status(PluginCall call) {
        worker.handler.post(() -> {
            try {
                call.resolve(recording(worker.engine().status()));
            } catch (IOException | RuntimeException error) {
                reject(call, error, "RECORDING_STATUS_FAILED", "无法读取录音状态。");
            }
        });
    }

    @PluginMethod
    public void stop(PluginCall call) {
        String id = call.getString("id");
        if (!VaultShareRules.validId(id)) {
            call.reject("录音标识无效。", "RECORDING_MISSING");
            return;
        }
        worker.handler.post(() -> {
            try {
                call.resolve(new JSObject().put("captureId", worker.engine().stop(id)));
            } catch (IOException | RuntimeException error) {
                reject(call, error, "RECORDING_SAVE_FAILED", "暂时无法保存录音，请稍后重试。");
            }
        });
    }

    @Override
    protected void handleOnResume() {
        foreground = true;
    }

    @Override
    protected void handleOnPause() {
        foreground = false;
        worker.handler.postAtFrontOfQueue(() -> worker.pause(owner));
    }

    @Override
    protected void handleOnDestroy() {
        foreground = false;
        destroyed = true;
        worker.handler.postAtFrontOfQueue(() -> {
            worker.listeners.remove(this);
            worker.pause(owner);
        });
    }

    private boolean active() {
        return foreground && !destroyed;
    }

    private static JSObject recording(VaultRecordingDrafts.Capture state) {
        return new JSObject().put("recording", state == null ? JSONObject.NULL : new JSObject().put("id", state.id())
            .put("startedAt", state.startedAt()).put("phase", state.phase() == VaultRecordingDrafts.Phase.RECORDING ? "recording" : "pending"));
    }

    private static void reject(PluginCall call, Exception error, String code, String message) {
        if (error instanceof VaultRecording.Failure failure) call.reject(failure.getMessage(), failure.code);
        else call.reject(message, code);
    }

    private void emit(boolean saved) {
        if (destroyed) return;
        getBridge().execute(() -> {
            if (destroyed) return;
            notifyListeners("recordingChanged", new JSObject());
            if (saved) {
                var plugin = getBridge().getPlugin("MobileVault");
                if (plugin != null && plugin.getInstance() instanceof MobileVaultPlugin vault) vault.shareInboxChanged();
            }
        });
    }

    private static synchronized RecorderProcess process(Context context) {
        if (process == null) process = new RecorderProcess(context.getApplicationContext());
        return process;
    }

    /** 单个进程内的设备和磁盘事务按同一线程排队，Activity 重建不会产生第二个录音源。 */
    private static final class RecorderProcess {
        final Handler handler;
        final Set<MobileRecordingPlugin> listeners = new HashSet<>();
        private final Context context;
        private VaultRecording engine;

        RecorderProcess(Context context) {
            this.context = context;
            var thread = new HandlerThread("CodeReaderRecording");
            thread.start();
            handler = new Handler(thread.getLooper());
        }

        VaultRecording engine() throws IOException {
            if (engine == null) engine = new VaultRecording(new VaultRecordingDrafts(new File(context.getNoBackupFilesDir(), "recording-drafts")),
                VaultShareInbox.get(context), () -> new VaultAndroidRecorder(context, handler), VaultAndroidRecorder::inspect,
                saved -> listeners.forEach(listener -> listener.emit(saved)));
            return engine;
        }

        void pause(Object owner) {
            if (engine != null) engine.pause(owner);
        }
    }
}
