package com.codereader.mobile;

import android.content.Context;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.AtomicFile;
import java.io.File;
import java.io.FileNotFoundException;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.Key;
import java.security.KeyStore;
import java.util.Arrays;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import org.json.JSONException;
import org.json.JSONObject;

final class MobileAiStore {
    private static final String SCOPE = "code-reader-mobile-ai-v1";
    private static final String PROVIDER = "AndroidKeyStore";
    private static final String CIPHER = "AES/GCM/NoPadding";
    private static final int VERSION = 1;
    private static final int IV_BYTES = 12;
    private static final int TAG_BITS = 128;
    private static final int MAX_RECORD = 32 * 1024;
    private final String alias;
    private final byte[] associatedData;
    private final AtomicFile file;

    MobileAiStore(Context context) {
        this(context, SCOPE);
    }

    MobileAiStore(Context context, String alias) {
        this.alias = alias;
        associatedData = alias.getBytes(StandardCharsets.UTF_8);
        file = new AtomicFile(new File(context.getNoBackupFilesDir(), alias + ".bin"));
    }

    MobileAiConfig read() throws MobileAiFailure {
        byte[] plaintext = null;
        try {
            byte[] record = readRecord();
            if (record == null) return null;
            SecretKey key = secret(false);
            if (key == null) throw new GeneralSecurityException();
            Cipher cipher = Cipher.getInstance(CIPHER);
            cipher.init(Cipher.DECRYPT_MODE, key, new GCMParameterSpec(TAG_BITS, record, 1, IV_BYTES));
            cipher.updateAAD(associatedData);
            int start = 1 + IV_BYTES;
            plaintext = cipher.doFinal(record, start, record.length - start);
            JSONObject payload = new JSONObject(VaultText.decode(plaintext));
            return MobileAiConfig.save(null, payload.getString("baseUrl"), payload.getString("model"),
                payload.has("apiKey") ? payload.getString("apiKey") : "",
                payload.has("transcriptionModel") ? payload.getString("transcriptionModel") : null);
        } catch (GeneralSecurityException | IOException | JSONException | IllegalArgumentException error) {
            throw failure("无法读取已保存的模型配置。");
        } finally {
            if (plaintext != null) Arrays.fill(plaintext, (byte) 0);
        }
    }

    MobileAiConfig save(String baseUrl, String model, String keyInput) throws MobileAiFailure {
        return save(baseUrl, model, keyInput, null);
    }

    MobileAiConfig save(String baseUrl, String model, String keyInput, String transcriptionModel) throws MobileAiFailure {
        MobileAiConfig previous = keyInput == null ? read() : null;
        MobileAiConfig config = MobileAiConfig.save(previous, baseUrl, model, keyInput, transcriptionModel);
        byte[] plaintext = null;
        try {
            JSONObject payload = new JSONObject().put("baseUrl", config.baseUrl())
                .put("model", config.model()).put("apiKey", config.apiKey()).put("transcriptionModel", config.transcriptionModel());
            plaintext = VaultText.encode(payload.toString());
            Cipher cipher = Cipher.getInstance(CIPHER);
            cipher.init(Cipher.ENCRYPT_MODE, secret(true));
            cipher.updateAAD(associatedData);
            byte[] iv = cipher.getIV();
            if (iv.length != IV_BYTES) throw new GeneralSecurityException();
            byte[] encrypted = cipher.doFinal(plaintext);

            // 暂存文件只接收密文，替换失败时恢复上一份配置。
            FileOutputStream output = file.startWrite();
            try {
                output.write(VERSION);
                output.write(iv);
                output.write(encrypted);
                output.getFD().sync();
                file.finishWrite(output);
            } catch (IOException | RuntimeException error) {
                file.failWrite(output);
                throw error;
            }
            if (!config.equals(read())) throw new IOException();
            return config;
        } catch (GeneralSecurityException | IOException | JSONException error) {
            throw failure("无法保存模型配置。");
        } finally {
            if (plaintext != null) Arrays.fill(plaintext, (byte) 0);
        }
    }

    void clear() throws MobileAiFailure {
        try {
            KeyStore keys = keyStore();
            if (keys.containsAlias(alias)) keys.deleteEntry(alias);
            file.delete();
            File base = file.getBaseFile();
            if (base.exists() || new File(base + ".bak").exists() || new File(base + ".new").exists()) throw new IOException();
        } catch (GeneralSecurityException | IOException error) {
            throw failure("无法清除已保存的模型配置。");
        }
    }

    private byte[] readRecord() throws IOException {
        try (var input = file.openRead()) {
            byte[] buffer = new byte[MAX_RECORD + 1];
            int size = 0;
            while (size < buffer.length) {
                int count = input.read(buffer, size, buffer.length - size);
                if (count < 0) break;
                size += count;
            }
            if (size > MAX_RECORD || size < 1 + IV_BYTES + TAG_BITS / 8 || buffer[0] != VERSION) throw new IOException();
            return Arrays.copyOf(buffer, size);
        } catch (FileNotFoundException error) {
            if (file.getBaseFile().exists()) throw error;
            return null;
        }
    }

    private SecretKey secret(boolean create) throws GeneralSecurityException, IOException {
        Key key = keyStore().getKey(alias, null);
        if (key instanceof SecretKey secret) return secret;
        if (key != null) throw new GeneralSecurityException();
        if (!create) return null;
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, PROVIDER);
        generator.init(new KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
            .setKeySize(256)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setRandomizedEncryptionRequired(true)
            .build());
        return generator.generateKey();
    }

    private static KeyStore keyStore() throws GeneralSecurityException, IOException {
        KeyStore keys = KeyStore.getInstance(PROVIDER);
        keys.load(null);
        return keys;
    }

    private static MobileAiFailure failure(String message) {
        return new MobileAiFailure("AI_KEYCHAIN", message);
    }
}
