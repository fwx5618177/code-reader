package com.codereader.mobile;

import java.io.IOException;

final class VaultSyncException extends IOException {
    final String code;

    private VaultSyncException(String code, String message) {
        super(message);
        this.code = code;
    }

    static VaultSyncException changed() {
        return new VaultSyncException("SYNC_CHANGED", "文件或文件夹授权已变化，请重新同步。");
    }

    static VaultSyncException occupied() {
        return new VaultSyncException("SYNC_OCCUPIED", "目标中已存在同名内容，无法安全写入。");
    }

    static VaultSyncException missing() {
        return new VaultSyncException("SYNC_MISSING", "同步文件已移动或被删除。");
    }
}
