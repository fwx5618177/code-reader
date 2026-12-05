package com.codereader.mobile;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.RandomAccessFile;
import java.util.HashMap;
import java.util.Iterator;
import java.util.Map;
import java.util.UUID;

// 由 MobileVault 的串行 I/O 线程独占；每次准备生成一个独立副本。
final class VaultAttachmentCache {
    private static final int MAX_CHUNK_LENGTH = 256 * 1024;
    private final File directory;
    private final Map<String, Lease> leases = new HashMap<>();

    record Lease(String token, String folderId, long grantTime, File file, long size) {}

    record TranscriptionFile(String extension, String mimeType, long size, FileInputStream input) implements AutoCloseable {
        @Override public void close() throws IOException { input.close(); }
    }

    @FunctionalInterface
    interface Source {
        InputStream open() throws IOException;
    }

    VaultAttachmentCache(File cacheDir) throws IOException {
        directory = new File(cacheDir.getCanonicalFile(), "vault-attachments");
        ensureDirectory();
        File[] abandoned = directory.listFiles();
        if (abandoned == null) throw new IOException("无法读取附件缓存。");
        for (File file : abandoned) removeFile(file);
    }

    Lease prepare(String folderId, String name, long grantTime, Source source) throws IOException {
        String extension = VaultPath.attachmentExtension(name);
        if (extension.isEmpty()) throw new IllegalArgumentException("此附件类型暂不支持。");
        ensureDirectory();

        String token = UUID.randomUUID().toString();
        File file = new File(directory, token + "." + extension);
        if (!file.createNewFile()) throw new IOException("无法创建独立的附件副本。");
        long size = 0;
        try (InputStream input = source.open(); FileOutputStream output = new FileOutputStream(file)) {
            byte[] buffer = new byte[64 * 1024];
            int count;
            while ((count = input.read(buffer)) != -1) {
                output.write(buffer, 0, count);
                size += count;
            }
        } catch (IOException | RuntimeException error) {
            try {
                removeFile(file);
            } catch (IOException cleanupError) {
                error.addSuppressed(cleanupError);
            }
            throw error;
        }

        Lease lease = new Lease(token, folderId, grantTime, file, size);
        leases.put(token, lease);
        return lease;
    }

    TranscriptionFile openTranscription(String folderId, long grantTime, String token) throws IOException {
        Lease lease = leases.get(token);
        if (lease == null || !folderId.equals(lease.folderId()) || grantTime != lease.grantTime()) {
            throw new IOException("附件授权已失效。");
        }
        String extension = VaultPath.extension(lease.file().getName());
        String mimeType = VaultPath.transcriptionMimeType(extension);
        if (mimeType == null || lease.size() <= 0 || !lease.file().isFile() || !lease.file().equals(lease.file().getCanonicalFile())) {
            throw new IOException("无法读取音频附件。");
        }
        // 授权在知识库 I/O 队列上验证。之后即使预览释放或切库删除路径，已打开的描述符仍指向原始字节。
        FileInputStream input = new FileInputStream(lease.file());
        try {
            if (input.getChannel().size() != lease.size()) throw new IOException("附件内容已变化。");
            return new TranscriptionFile(extension, mimeType, lease.size(), input);
        } catch (IOException | RuntimeException error) {
            input.close();
            throw error;
        }
    }

    byte[] read(String folderId, String token, long offset, long length) throws IOException {
        Lease lease = leases.get(token);
        if (lease == null || !folderId.equals(lease.folderId())) throw new IOException("附件预览已失效，请重新打开。");
        if (offset < 0 || length < 0 || length > MAX_CHUNK_LENGTH || offset > lease.size() || length > lease.size() - offset) {
            throw new IllegalArgumentException("附件读取范围无效。");
        }

        byte[] bytes = new byte[(int) length];
        try (RandomAccessFile file = new RandomAccessFile(lease.file(), "r")) {
            file.seek(offset);
            file.readFully(bytes);
        }
        return bytes;
    }

    void release(String token) throws IOException {
        Lease lease = leases.remove(token);
        if (lease != null) removeFile(lease.file());
    }

    void revokeFolder(String folderId) throws IOException {
        Iterator<Lease> iterator = leases.values().iterator();
        IOException failure = null;
        while (iterator.hasNext()) {
            Lease lease = iterator.next();
            if (!folderId.equals(lease.folderId())) continue;
            iterator.remove();
            try {
                removeFile(lease.file());
            } catch (IOException error) {
                if (failure == null) failure = error;
                else failure.addSuppressed(error);
            }
        }
        if (failure != null) throw failure;
    }

    private void ensureDirectory() throws IOException {
        if (!directory.equals(directory.getCanonicalFile())
            || (!directory.isDirectory() && !directory.mkdir())) {
            throw new IOException("无法打开附件缓存目录。");
        }
    }

    private static void removeFile(File file) throws IOException {
        if (!file.delete() && file.exists()) throw new IOException("无法清理附件缓存。");
    }
}
