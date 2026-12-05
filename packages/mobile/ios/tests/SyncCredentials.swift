import Foundation
import Security

@main
enum SyncCredentialsTests {
    private static let firstRemote = "01000000-0000-4000-8000-000000000001"
    private static let secondRemote = "01000000-0000-4000-8000-000000000002"
    private static let endpoint = "https://relay.example.test/%E7%9F%A5%E8%AF%86%E5%BA%93"

    static func main() throws {
        let keychain = TestKeychain()
        let store = MobileVaultSyncCredentials(keychain: keychain.backend)
        let folder = MobileVaultSyncCredentials.Scope(folderId: "vault-a", transport: .folder)
        let relay = MobileVaultSyncCredentials.Scope(folderId: "vault-a", transport: .relay)
        let other = MobileVaultSyncCredentials.Scope(folderId: "vault-b", transport: .folder)
        let preferences = MobileVaultSyncCredentials.Scope(folderId: MobileVaultSyncCredentials.profileScope, transport: .preferences)
        let folderTarget = try MobileVaultSyncCredentials.Target(scope: folder, remoteId: firstRemote, endpoint: nil)
        let relayTarget = try MobileVaultSyncCredentials.Target(scope: relay, remoteId: firstRemote, endpoint: endpoint)
        let otherTarget = try MobileVaultSyncCredentials.Target(scope: other, remoteId: firstRemote, endpoint: nil)
        let preferenceTarget = try MobileVaultSyncCredentials.Target(scope: preferences, remoteId: firstRemote, endpoint: endpoint)
        let folderCredentials = MobileVaultSyncCredentials.Credentials(passphrase: " 保留空格 ", token: nil)
        let relayCredentials = MobileVaultSyncCredentials.Credentials(passphrase: "测试口令", token: String(repeating: "a", count: 32))
        let profileCredentials = MobileVaultSyncCredentials.Credentials(passphrase: "偏好独立口令", token: String(repeating: "p", count: 32))

        try require(try store.read(folderTarget) == nil, "未设置的条目应为空")
        try store.save(folderCredentials, for: folderTarget)
        try store.save(relayCredentials, for: relayTarget)
        try store.save(.init(passphrase: "另一个库", token: nil), for: otherTarget)
        try store.save(profileCredentials, for: preferenceTarget)
        let reopened = MobileVaultSyncCredentials(keychain: keychain.backend)
        try require(try reopened.read(folderTarget) == folderCredentials, "重开后共享目录的口令应保留原字节")
        try require(try reopened.read(relayTarget) == relayCredentials, "同库独立网络凭据无法恢复")
        try require(try reopened.read(otherTarget)?.passphrase == "另一个库", "不同知识库凭据串用")
        try require(try reopened.read(preferenceTarget) == profileCredentials, "重开后账号偏好凭据无法独立恢复")
        try store.clear(preferences)
        try require(try reopened.read(preferenceTarget) == nil && reopened.read(relayTarget) == relayCredentials,
                    "清除账号偏好凭据影响了知识库网络凭据")

        let changedID = try MobileVaultSyncCredentials.Target(scope: relay, remoteId: secondRemote, endpoint: endpoint)
        let changedEndpoint = try MobileVaultSyncCredentials.Target(scope: relay, remoteId: firstRemote,
                                                                   endpoint: endpoint.replacingOccurrences(of: "%E7", with: "%e7"))
        try require(try store.read(changedID) == nil, "旧远端凭据被误用于新远端")
        try require(try store.read(changedEndpoint) == nil, "地址绑定没有按原始字节比较")
        try store.save(relayCredentials, for: changedID)
        try require(try store.read(relayTarget) == nil && store.read(changedID) == relayCredentials,
                    "同一作用域更新后遗留了旧绑定")
        try store.clear(folder)
        try store.clear(folder)
        try require(try store.read(folderTarget) == nil && store.read(changedID) == relayCredentials &&
                    store.read(otherTarget) != nil, "清除误删其他传输方式或知识库")

        for invalid in ["", "01000000000040008000000000000001", "a1000000-0000-4000-8000-00000000000B"] {
            try rejects { _ = try MobileVaultSyncCredentials.Target(scope: folder, remoteId: invalid, endpoint: nil) }
        }
        for invalid in ["", "https://relay.example.test/", "https://user:secret@relay.example.test",
                        "https://relay.example.test?credential=secret", "http://relay.example.test"] {
            try rejects { _ = try MobileVaultSyncCredentials.Target(scope: relay, remoteId: firstRemote, endpoint: invalid) }
        }
        _ = try MobileVaultSyncCredentials.Target(scope: relay, remoteId: firstRemote, endpoint: "http://[::1]:8877")
        try rejects { _ = try MobileVaultSyncCredentials.Target(scope: folder, remoteId: firstRemote, endpoint: endpoint) }
        for invalid in [nil, String(repeating: "a", count: 31), String(repeating: "a", count: 4_097),
                        String(repeating: "a", count: 32) + "\r", String(repeating: "你", count: 32)] {
            try rejects { try store.save(.init(passphrase: "synthetic", token: invalid), for: relayTarget) }
        }
        for invalid in ["", String(repeating: "🧭", count: 1_025)] {
            try rejects { try store.save(.init(passphrase: invalid, token: nil), for: folderTarget) }
        }
        try rejects { try store.save(relayCredentials, for: folderTarget) }

        keychain.failUpdates = true
        try rejects { try store.save(.init(passphrase: "替换失败", token: relayCredentials.token), for: changedID) }
        keychain.failUpdates = false
        try require(try store.read(changedID) == relayCredentials, "更新失败清除了原凭据")
        keychain.simulateDuplicate = true
        try store.save(folderCredentials, for: folderTarget)
        try require(try store.read(folderTarget) == folderCredentials, "首次添加竞争后没有执行原子更新")
        try require(keychain.protectedQueries && keychain.protectedWrites, "钥匙串请求缺少设备独享属性")
        print("PASS iOS sync credentials scope, validation and atomic Keychain writes")
    }

    private final class TestKeychain {
        typealias Attributes = MobileVaultSyncCredentials.Keychain.Attributes
        var entries: [String: Data] = [:]
        var failUpdates = false
        var simulateDuplicate = false
        var protectedQueries = true
        var protectedWrites = true

        lazy var backend = MobileVaultSyncCredentials.Keychain(
            read: { query in
                let account = self.key(query)
                self.protectedQueries = self.protectedQueries && query[kSecReturnData as String] as? Bool == true
                if let value = self.entries[account] { return (errSecSuccess, value) }
                return (errSecItemNotFound, nil)
            },
            add: { attributes in
                let account = self.key(attributes)
                self.checkProtection(attributes)
                if self.simulateDuplicate {
                    self.simulateDuplicate = false
                    self.entries[account] = Data("并发写入".utf8)
                    return errSecDuplicateItem
                }
                if self.entries[account] != nil { return errSecDuplicateItem }
                self.entries[account] = attributes[kSecValueData as String] as? Data
                return errSecSuccess
            },
            update: { query, attributes in
                let account = self.key(query)
                self.checkProtection(attributes)
                if self.failUpdates { return errSecInteractionNotAllowed }
                if self.entries[account] == nil { return errSecItemNotFound }
                self.entries[account] = attributes[kSecValueData as String] as? Data
                return errSecSuccess
            },
            remove: { query in
                self.entries.removeValue(forKey: self.key(query)) == nil ? errSecItemNotFound : errSecSuccess
            }
        )

        private func key(_ query: Attributes) -> String {
            protectedQueries = protectedQueries && query[kSecClass as String] as? String == kSecClassGenericPassword as String &&
                query[kSecAttrSynchronizable as String] as? Bool == false
            let service = query[kSecAttrService as String] as? String ?? ""
            let account = query[kSecAttrAccount as String] as? String ?? ""
            protectedQueries = protectedQueries && !service.isEmpty && !account.isEmpty
            return service + "/" + account
        }

        private func checkProtection(_ value: Attributes) {
            protectedWrites = protectedWrites && value[kSecAttrAccessible as String] as? String == kSecAttrAccessibleWhenUnlockedThisDeviceOnly as String
        }
    }

    private struct Failure: LocalizedError {
        var errorDescription: String?
        init(_ message: String) { errorDescription = message }
    }

    private static func require(_ condition: @autoclosure () throws -> Bool, _ message: String) throws {
        guard try condition() else { throw Failure(message) }
    }

    private static func rejects(_ run: () throws -> Void) throws {
        do { try run() } catch is MobileVaultSyncCredentials.Failure { return }
        throw Failure("未拒绝不合法的凭据或钥匙串写入")
    }
}
