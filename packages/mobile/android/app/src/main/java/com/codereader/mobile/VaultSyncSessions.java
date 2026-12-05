package com.codereader.mobile;

import java.io.File;
import java.io.IOException;
import java.io.RandomAccessFile;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.Map;
import java.util.UUID;

// 传输令牌只在同一进程的同步 I/O 队列使用，暂存文件位于应用私有缓存。
final class VaultSyncSessions {
    record Binding(String vault, long vaultGrant, String exchange, long exchangeGrant) {}

    record Address(Binding binding, String role, String path) {}

    record Session(String token, Address address, File file, long size, VaultSyncRules.Expected expected) {
        boolean writable() {
            return expected != null;
        }
    }

    @FunctionalInterface
    interface Reader {
        long copy(File file) throws IOException;
    }

    private final File directory;
    private final Map<String, Session> sessions = new HashMap<>();

    VaultSyncSessions(File cacheDir) throws IOException {
        directory = new File(cacheDir.getCanonicalFile(), "vault-sync-transfer");
        ensureDirectory();
        File[] abandoned = directory.listFiles();
        if (abandoned == null) throw new IOException("无法清理同步暂存目录。");
        for (File file : abandoned) removeFile(file);
    }

    Session openRead(Address address, Reader reader) throws IOException {
        String token = UUID.randomUUID().toString();
        File file = allocate(token);
        try {
            long size = reader.copy(file);
            if (size < 0 || file.length() != size) throw new IOException("同步副本长度校验失败。");
            Session session = new Session(token, address, file, size, null);
            sessions.put(token, session);
            return session;
        } catch (IOException | RuntimeException error) {
            try {
                removeFile(file);
            } catch (IOException cleanupError) {
                error.addSuppressed(cleanupError);
            }
            throw error;
        }
    }

    Session openWrite(Address address, VaultSyncRules.Expected expected) throws IOException {
        String token = UUID.randomUUID().toString();
        Session session = new Session(token, address, allocate(token), 0, expected);
        sessions.put(token, session);
        return session;
    }

    Session require(String token, Binding current, boolean writable) throws IOException {
        Session session = sessions.get(token);
        if (session == null) throw VaultSyncException.changed();
        if (!session.address().binding().equals(current)) {
            VaultSyncException error = VaultSyncException.changed();
            try {
                release(token);
            } catch (IOException cleanupError) {
                error.addSuppressed(cleanupError);
            }
            throw error;
        }
        if (session.writable() != writable) throw new IllegalArgumentException("同步令牌的读写类型无效。");
        return session;
    }

    byte[] read(Session session, long offset, long length) throws IOException {
        if (offset < 0 || length < 0 || length > VaultSyncRules.MAX_CHUNK
            || offset > session.size() || length > session.size() - offset) {
            throw new IllegalArgumentException("同步读取范围无效。");
        }
        byte[] bytes = new byte[(int) length];
        try (RandomAccessFile file = new RandomAccessFile(session.file(), "r")) {
            file.seek(offset);
            file.readFully(bytes);
        }
        return bytes;
    }

    void write(Session session, long offset, byte[] bytes) throws IOException {
        if (offset < 0 || bytes.length > VaultSyncRules.MAX_CHUNK || offset > Long.MAX_VALUE - bytes.length) {
            throw new IllegalArgumentException("同步写入范围无效。");
        }
        try (RandomAccessFile file = new RandomAccessFile(session.file(), "rw")) {
            // 允许回填加密头，拒绝跨过文件末尾留下未写入的区域。
            if (offset > file.length()) throw new IllegalArgumentException("同步写入范围无效。");
            file.seek(offset);
            file.write(bytes);
        }
    }

    void release(String token) throws IOException {
        Session session = sessions.remove(token);
        if (session != null) removeFile(session.file());
    }

    void retain(Binding current) throws IOException {
        IOException failure = null;
        for (Session session : new ArrayList<>(sessions.values())) {
            if (session.address().binding().equals(current)) continue;
            try {
                release(session.token());
            } catch (IOException error) {
                if (failure == null) failure = error;
                else failure.addSuppressed(error);
            }
        }
        if (failure != null) throw failure;
    }

    private File allocate(String token) throws IOException {
        ensureDirectory();
        File file = new File(directory, token + ".part");
        if (!file.createNewFile()) throw new IOException("无法创建独立的同步暂存文件。");
        return file;
    }

    private void ensureDirectory() throws IOException {
        if (!directory.equals(directory.getCanonicalFile())
            || (!directory.isDirectory() && !directory.mkdir())) {
            throw new IOException("无法打开同步暂存目录。");
        }
    }

    private static void removeFile(File file) throws IOException {
        if (!file.delete() && file.exists()) throw new IOException("无法删除同步暂存文件。");
    }
}
