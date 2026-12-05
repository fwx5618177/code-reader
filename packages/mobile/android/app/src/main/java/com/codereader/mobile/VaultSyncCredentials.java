package com.codereader.mobile;

import android.content.Context;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.AtomicFile;
import com.codereader.mobile.VaultSyncCredentialFields.Binding;
import com.codereader.mobile.VaultSyncCredentialFields.Credentials;
import com.codereader.mobile.VaultSyncCredentialFields.Scope;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.DataInputStream;
import java.io.DataOutputStream;
import java.io.File;
import java.io.FileNotFoundException;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.Key;
import java.security.KeyStore;
import java.util.Arrays;
import java.util.Objects;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

final class VaultSyncCredentials {
    private static final String PROVIDER = "AndroidKeyStore";
    private static final String CIPHER = "AES/GCM/NoPadding";
    private static final String PREFIX = "code-reader-sync-credentials-v1-";
    private static final int FORMAT = 1;
    private static final int IV_LENGTH = 12;
    private static final int TAG_BITS = 128;
    private static final int MAX_RECORD = 64 * 1024;
    private final File directory;

    VaultSyncCredentials(Context context) {
        directory = context.getNoBackupFilesDir();
    }

    Credentials read(Binding binding) throws IOException {
        AtomicFile file = file(binding.scope());
        byte[] plaintext = null;
        try {
            byte[] record = readRecord(file);
            if (record == null) return null;
            SecretKey secret = secret(binding.scope(), false);
            if (secret == null) return null;
            Cipher cipher = Cipher.getInstance(CIPHER);
            cipher.init(Cipher.DECRYPT_MODE, secret, new GCMParameterSpec(TAG_BITS, record, 1, IV_LENGTH));
            cipher.updateAAD(associatedData(binding.scope()));
            int start = 1 + IV_LENGTH;
            plaintext = cipher.doFinal(record, start, record.length - start);
            try (DataInputStream payload = new DataInputStream(new ByteArrayInputStream(plaintext))) {
                String remoteId = payload.readUTF();
                String endpoint = binding.scope().relay() ? payload.readUTF() : null;
                if (!binding.remoteId().equals(remoteId) || !Objects.equals(binding.endpoint(), endpoint)) return null;
                String passphrase = payload.readUTF();
                String token = binding.scope().relay() ? payload.readUTF() : null;
                if (payload.read() != -1) throw new IOException();
                return VaultSyncCredentialFields.credentials(binding.scope(), passphrase, token);
            }
        } catch (GeneralSecurityException | IOException | IllegalArgumentException error) {
            throw new IOException("无法读取已保存的同步凭据。");
        } finally {
            if (plaintext != null) Arrays.fill(plaintext, (byte) 0);
        }
    }

    void save(Binding binding, Credentials credentials) throws IOException {
        byte[] plaintext = null;
        try {
            plaintext = payload(binding, credentials);
            Cipher cipher = Cipher.getInstance(CIPHER);
            cipher.init(Cipher.ENCRYPT_MODE, secret(binding.scope(), true));
            cipher.updateAAD(associatedData(binding.scope()));
            byte[] iv = cipher.getIV();
            if (iv.length != IV_LENGTH) throw new GeneralSecurityException();
            byte[] ciphertext = cipher.doFinal(plaintext);
            AtomicFile file = file(binding.scope());
            FileOutputStream output = file.startWrite();
            try {
                output.write(FORMAT);
                output.write(iv);
                output.write(ciphertext);
                output.getFD().sync();
                file.finishWrite(output);
            } catch (IOException | RuntimeException error) {
                file.failWrite(output);
                throw error;
            }
            Credentials saved = read(binding);
            if (saved == null || !saved.passphrase().equals(credentials.passphrase()) || !Objects.equals(saved.token(), credentials.token())) {
                throw new IOException();
            }
        } catch (GeneralSecurityException | IOException error) {
            throw new IOException("无法保存同步凭据。");
        } finally {
            if (plaintext != null) Arrays.fill(plaintext, (byte) 0);
        }
    }

    void clear(Scope scope) throws IOException {
        try {
            KeyStore keys = keyStore();
            if (keys.containsAlias(alias(scope))) keys.deleteEntry(alias(scope));
            AtomicFile file = file(scope);
            file.delete();
            String base = file.getBaseFile().getPath();
            if (file.getBaseFile().exists() || new File(base + ".new").exists() || new File(base + ".bak").exists()) {
                throw new IOException();
            }
        } catch (GeneralSecurityException | IOException error) {
            throw new IOException("无法清除已保存的同步凭据。");
        }
    }

    private static KeyStore keyStore() throws GeneralSecurityException, IOException {
        KeyStore keys = KeyStore.getInstance(PROVIDER);
        keys.load(null);
        return keys;
    }

    private static SecretKey secret(Scope scope, boolean create) throws GeneralSecurityException, IOException {
        String alias = alias(scope);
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

    private static byte[] associatedData(Scope scope) {
        // 密文及密钥只属于当前知识库的一个同步方式，远端身份和地址位于认证加密载荷内。
        return (PREFIX + scope.folderId() + "\0" + scope.transport()).getBytes(StandardCharsets.UTF_8);
    }

    private static String alias(Scope scope) {
        return PREFIX + VaultText.revision(associatedData(scope));
    }

    private AtomicFile file(Scope scope) {
        return new AtomicFile(new File(directory, alias(scope) + ".bin"));
    }

    private static byte[] readRecord(AtomicFile file) throws IOException {
        try (var input = file.openRead()) {
            byte[] buffer = new byte[MAX_RECORD + 1];
            int size = 0;
            while (size < buffer.length) {
                int next = input.read(buffer, size, buffer.length - size);
                if (next == -1) break;
                size += next;
            }
            if (size > MAX_RECORD || size < 1 + IV_LENGTH + TAG_BITS / 8 || buffer[0] != FORMAT) throw new IOException();
            return Arrays.copyOf(buffer, size);
        } catch (FileNotFoundException error) {
            if (file.getBaseFile().exists()) throw error;
            return null;
        }
    }

    private static byte[] payload(Binding binding, Credentials credentials) throws IOException {
        ByteArrayOutputStream buffer = new ByteArrayOutputStream();
        try (DataOutputStream output = new DataOutputStream(buffer)) {
            output.writeUTF(binding.remoteId());
            if (binding.scope().relay()) output.writeUTF(binding.endpoint());
            output.writeUTF(credentials.passphrase());
            if (binding.scope().relay()) output.writeUTF(credentials.token());
        }
        return buffer.toByteArray();
    }
}
