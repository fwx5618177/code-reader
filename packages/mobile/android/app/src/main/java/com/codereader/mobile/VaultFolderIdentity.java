package com.codereader.mobile;

import java.util.HashMap;
import java.util.Map;
import java.util.UUID;
import java.util.function.Function;

final class VaultFolderIdentity {
    static final String TREE = "tree";
    static final String FOLDER_ID = "folderId";

    record Update(String id, Map<String, String> values) {}

    private VaultFolderIdentity() {}

    static Update select(String uri, Function<String, String> read) {
        Map<String, String> values = new HashMap<>();
        String previousTree = read.apply(TREE);
        String previousId = read.apply(FOLDER_ID);
        if (previousTree != null && previousId != null && read.apply(key(previousTree)) == null) {
            // 首次切换时一起迁移旧配置的活动目录和已有同步身份。
            values.put(key(previousTree), previousId);
        }

        String key = key(uri);
        String id = values.getOrDefault(key, read.apply(key));
        if (id == null) id = UUID.randomUUID().toString();
        values.put(key, id);
        values.put(TREE, uri);
        values.put(FOLDER_ID, id);
        return new Update(id, values);
    }

    private static String key(String uri) {
        return "vault-id:" + uri;
    }
}
