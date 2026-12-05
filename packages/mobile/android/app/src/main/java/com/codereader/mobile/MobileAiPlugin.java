package com.codereader.mobile;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.IOException;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONObject;

@CapacitorPlugin(name = "MobileAi")
public final class MobileAiPlugin extends Plugin {
    private static final ExecutorService CONFIG_IO = Executors.newSingleThreadExecutor();
    private static final ExecutorService REQUESTS = Executors.newFixedThreadPool(MobileAiTransport.MAX_ACTIVE);
    private final Map<String, ActiveRequest> active = new HashMap<>();
    private boolean destroyed;

    private record TranscriptionConsent(String baseUrl, String model) {
        boolean matches(MobileAiConfig config) {
            return baseUrl.equals(config.baseUrl()) && model.equals(config.transcriptionModel());
        }
    }

    private record ActiveRequest(MobileAiTransport.Operation operation, TranscriptionConsent consent) {}

    @FunctionalInterface
    private interface ConfigAction {
        void run(MobileAiStore store) throws MobileAiFailure;
    }

    @FunctionalInterface
    private interface RequestAction {
        String run() throws MobileAiFailure;
    }

    @PluginMethod
    public void getConfig(PluginCall call) {
        withStore(call, store -> call.resolve(publicConfig(store.read())));
    }

    @PluginMethod
    public void saveConfig(PluginCall call) {
        withStore(call, store -> {
            String baseUrl = string(call, "baseUrl");
            String model = string(call, "model");
            String key = call.getData().has("apiKey") ? string(call, "apiKey") : null;
            String transcriptionModel = call.getData().has("transcriptionModel") ? string(call, "transcriptionModel") : null;
            MobileAiConfig config = store.save(baseUrl, model, key, transcriptionModel);
            synchronized (active) {
                active.values().forEach(request -> {
                    if (request.consent != null && !request.consent.matches(config)) request.operation.cancel(MobileAiConfig.changed());
                });
            }
            call.resolve(publicConfig(config));
        });
    }

    @PluginMethod
    public void clearConfig(PluginCall call) {
        withStore(call, store -> {
            store.clear();
            synchronized (active) {
                active.values().forEach(request -> request.operation.cancel());
            }
            call.resolve();
        });
    }

    @PluginMethod
    public void complete(PluginCall call) {
        try {
            String id = MobileAiTransport.requestId(call.getData().opt("requestId"));
            List<MobileAiTransport.Message> messages = MobileAiTransport.messages(call.getData().opt("messages"));
            var operation = reserve(id, null);
            CONFIG_IO.execute(() -> readThenRequest(call, id, operation, messages));
        } catch (MobileAiFailure error) {
            reject(call, error);
        }
    }

    @PluginMethod
    public void transcribe(PluginCall call) {
        try {
            String id = MobileAiTransport.requestId(call.getData().opt("requestId"));
            String token = string(call, "attachmentToken");
            String baseUrl = string(call, "baseUrl");
            String model = string(call, "transcriptionModel");
            if (!VaultShareRules.validId(token) || baseUrl.isEmpty() || baseUrl.length() > 2048 || model.isEmpty() || model.length() > 256) {
                throw new IllegalArgumentException();
            }
            var consent = new TranscriptionConsent(baseUrl, model);
            var operation = reserve(id, consent);
            CONFIG_IO.execute(() -> requestAttachment(call, id, operation, token, consent));
        } catch (IllegalArgumentException error) {
            call.reject("转录请求参数无效。", "AI_INVALID_REQUEST");
        } catch (MobileAiFailure error) {
            reject(call, error);
        }
    }

    @PluginMethod
    public void cancel(PluginCall call) {
        try {
            String id = MobileAiTransport.requestId(call.getData().opt("requestId"));
            synchronized (active) {
                var request = active.get(id);
                if (request != null) request.operation.cancel();
            }
            call.resolve();
        } catch (MobileAiFailure error) {
            reject(call, error);
        }
    }

    @Override
    protected void handleOnDestroy() {
        synchronized (active) {
            destroyed = true;
            active.values().forEach(request -> request.operation.cancel());
        }
    }

    private MobileAiTransport.Operation reserve(String id, TranscriptionConsent consent) throws MobileAiFailure {
        synchronized (active) {
            if (destroyed) throw new MobileAiFailure("AI_CANCELLED", "请求已取消。");
            if (active.containsKey(id) || active.size() >= MobileAiTransport.MAX_ACTIVE) {
                throw new MobileAiFailure("AI_BUSY", "已有模型请求正在进行，请稍后重试。");
            }
            var operation = new MobileAiTransport.Operation();
            active.put(id, new ActiveRequest(operation, consent));
            return operation;
        }
    }

    private void readThenRequest(PluginCall call, String id, MobileAiTransport.Operation operation, List<MobileAiTransport.Message> messages) {
        try {
            operation.check();
            MobileAiConfig config = store().read();
            operation.check();
            if (config == null) throw new MobileAiFailure("AI_NOT_CONFIGURED", "请先配置模型服务。");
            REQUESTS.execute(() -> perform(call, id, operation, () -> MobileAiTransport.complete(config, messages, operation)));
        } catch (MobileAiFailure error) {
            release(id, operation);
            reject(call, error);
        } catch (RuntimeException error) {
            release(id, operation);
            call.reject("无法读取模型配置。", "AI_KEYCHAIN");
        }
    }

    private MobileAiConfig transcriptionConfig(TranscriptionConsent consent, MobileAiTransport.Operation operation) throws MobileAiFailure {
        operation.check();
        MobileAiConfig config = store().read();
        operation.check();
        if (config == null) throw new MobileAiFailure("AI_NOT_CONFIGURED", "请先配置音频转录模型。");
        config.requireTranscription(consent.baseUrl, consent.model);
        return config;
    }

    private void requestAttachment(PluginCall call, String id, MobileAiTransport.Operation operation, String token, TranscriptionConsent consent) {
        try {
            transcriptionConfig(consent, operation);
            var plugin = getBridge().getPlugin("MobileVault");
            if (plugin == null || !(plugin.getInstance() instanceof MobileVaultPlugin vault)) throw MobileAiTransport.attachmentInvalid();
            vault.openTranscriptionAttachment(token, () -> !operation.isAborted()).whenComplete((file, error) ->
                CONFIG_IO.execute(() -> dispatchTranscription(call, id, operation, consent, file)));
        } catch (MobileAiFailure error) {
            release(id, operation);
            reject(call, error);
        } catch (RuntimeException error) {
            release(id, operation);
            call.reject("无法准备音频转录。", "AI_KEYCHAIN");
        }
    }

    private void dispatchTranscription(PluginCall call, String id, MobileAiTransport.Operation operation, TranscriptionConsent consent,
                                       VaultAttachmentCache.TranscriptionFile file) {
        try {
            operation.check();
            if (file == null) throw MobileAiTransport.attachmentInvalid();
            // 读取 SAF 授权与文件描述符期间，设置可能已被更新。发送前重新确认配置。
            MobileAiConfig config = transcriptionConfig(consent, operation);
            REQUESTS.execute(() -> {
                try {
                    perform(call, id, operation, () -> MobileAiTransport.transcribe(config, consent.baseUrl, consent.model, file, operation));
                } finally {
                    closeAttachment(file);
                }
            });
        } catch (MobileAiFailure error) {
            closeAttachment(file);
            release(id, operation);
            reject(call, error);
        } catch (RuntimeException error) {
            closeAttachment(file);
            release(id, operation);
            call.reject("无法准备音频转录。", "AI_KEYCHAIN");
        }
    }

    private static void closeAttachment(VaultAttachmentCache.TranscriptionFile file) {
        if (file == null) return;
        try { file.close(); } catch (IOException ignored) {}
    }

    private void perform(PluginCall call, String id, MobileAiTransport.Operation operation, RequestAction action) {
        try {
            String text = action.run();
            release(id, operation);
            call.resolve(new JSObject().put("text", text));
        } catch (MobileAiFailure error) {
            release(id, operation);
            reject(call, error);
        } catch (RuntimeException error) {
            release(id, operation);
            call.reject("暂时无法完成模型请求。", "AI_NETWORK");
        }
    }

    private void release(String id, MobileAiTransport.Operation operation) {
        synchronized (active) {
            ActiveRequest current = active.get(id);
            if (current != null && current.operation == operation) active.remove(id);
        }
    }

    private void withStore(PluginCall call, ConfigAction action) {
        CONFIG_IO.execute(() -> {
            try {
                action.run(store());
            } catch (MobileAiFailure error) {
                reject(call, error);
            } catch (IllegalArgumentException error) {
                call.reject("请检查模型名称和服务地址。API 密钥需要使用 HTTPS。", "AI_INVALID_CONFIG");
            } catch (RuntimeException error) {
                call.reject("无法更新模型配置。", "AI_KEYCHAIN");
            }
        });
    }

    private MobileAiStore store() {
        return new MobileAiStore(getContext().getApplicationContext());
    }

    private static JSObject publicConfig(MobileAiConfig config) {
        return new JSObject().put("config", config == null ? JSONObject.NULL : new JSObject()
            .put("baseUrl", config.baseUrl()).put("model", config.model()).put("hasApiKey", config.hasApiKey())
            .put("transcriptionModel", config.transcriptionModel()));
    }

    private static String string(PluginCall call, String field) {
        if (call.getData().opt(field) instanceof String value) return value;
        throw new IllegalArgumentException();
    }

    private static void reject(PluginCall call, MobileAiFailure failure) {
        call.reject(failure.getMessage(), failure.code);
    }
}
