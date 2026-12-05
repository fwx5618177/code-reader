import Foundation
import Security

struct MobileVaultSyncCredentials {
    enum Failure: LocalizedError {
        case invalid
        case unavailable

        var errorDescription: String? {
            switch self {
            case .invalid: return "同步凭据或连接参数无效。"
            case .unavailable: return "无法访问设备上的安全凭据存储。"
            }
        }
    }

    enum Transport: String {
        case folder, relay, preferences
    }

    static let profileScope = "account-profile"

    struct Scope {
        let folderId: String
        let transport: Transport
    }

    struct Target {
        let scope: Scope
        let remoteId: String
        let endpoint: String?

        init(scope: Scope, remoteId: String, endpoint: String?) throws {
            guard let uuid = UUID(uuidString: remoteId), uuid.uuidString.lowercased() == remoteId else {
                throw Failure.invalid
            }
            switch scope.transport {
            case .folder:
                guard endpoint == nil else { throw Failure.invalid }
            case .relay, .preferences:
                guard let endpoint, Self.isValidEndpoint(endpoint) else { throw Failure.invalid }
            }
            self.scope = scope
            self.remoteId = remoteId
            self.endpoint = endpoint
        }

        private static func isValidEndpoint(_ endpoint: String) -> Bool {
            // 前端规范化 URL。原生验证地址形状并按原始字节绑定，不在此重写地址。
            let bytes = endpoint.utf8
            guard (1...4_096).contains(bytes.count), bytes.last != 47, !bytes.contains(92),
                  bytes.allSatisfy({ (33...126).contains($0) }),
                  let address = URLComponents(string: endpoint), let host = address.host, !host.isEmpty,
                  address.user == nil, address.password == nil, address.query == nil, address.fragment == nil else { return false }
            return address.scheme == "https" || (address.scheme == "http" &&
                ["localhost", "127.0.0.1", "[::1]", "::1"].contains(host))
        }
    }

    struct Credentials: Codable, Equatable {
        let passphrase: String
        let token: String?

        fileprivate func isValid(for transport: Transport) -> Bool {
            guard (1...4_096).contains(passphrase.utf8.count) else { return false }
            if transport == .folder { return token == nil }
            guard let token else { return false }
            let bytes = token.utf8
            return (32...4_096).contains(bytes.count) && bytes.allSatisfy { (33...126).contains($0) }
        }
    }

    private struct Record: Codable {
        let remoteId: String
        let endpoint: String?
        let credentials: Credentials

        func matches(_ target: Target) -> Bool {
            guard remoteId == target.remoteId else { return false }
            switch (endpoint, target.endpoint) {
            case (nil, nil): return true
            case let (stored?, requested?): return stored.utf8.elementsEqual(requested.utf8)
            default: return false
            }
        }
    }

    struct Keychain {
        typealias Attributes = [String: Any]
        let read: (Attributes) -> (OSStatus, Data?)
        let add: (Attributes) -> OSStatus
        let update: (Attributes, Attributes) -> OSStatus
        let remove: (Attributes) -> OSStatus

        static let system = Keychain(
            read: { attributes in
                var data: CFTypeRef?
                let status = SecItemCopyMatching(attributes as CFDictionary, &data)
                return (status, data as? Data)
            },
            add: { SecItemAdd($0 as CFDictionary, nil) },
            update: { SecItemUpdate($0 as CFDictionary, $1 as CFDictionary) },
            remove: { SecItemDelete($0 as CFDictionary) }
        )
    }

    private let keychain: Keychain

    init(keychain: Keychain = .system) {
        self.keychain = keychain
    }

    func read(_ target: Target) throws -> Credentials? {
        var query = self.query(target.scope)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        let (status, data) = keychain.read(query)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data, data.count <= 64 * 1_024,
              let record = try? JSONDecoder().decode(Record.self, from: data) else { throw Failure.unavailable }
        guard record.matches(target) else { return nil }
        guard record.credentials.isValid(for: target.scope.transport) else { throw Failure.unavailable }
        return record.credentials
    }

    func save(_ credentials: Credentials, for target: Target) throws {
        guard credentials.isValid(for: target.scope.transport) else { throw Failure.invalid }
        let record = Record(remoteId: target.remoteId, endpoint: target.endpoint, credentials: credentials)
        guard let data = try? JSONEncoder().encode(record) else { throw Failure.unavailable }
        let query = self.query(target.scope)
        let attributes: Keychain.Attributes = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
        ]
        var status = keychain.update(query, attributes)
        if status == errSecItemNotFound {
            status = keychain.add(query.merging(attributes) { _, value in value })
            // 另一请求刚创建记录时只尝试原位更新，不先删除已有凭据。
            if status == errSecDuplicateItem { status = keychain.update(query, attributes) }
        }
        guard status == errSecSuccess else { throw Failure.unavailable }
    }

    func clear(_ scope: Scope) throws {
        let status = keychain.remove(query(scope))
        guard status == errSecSuccess || status == errSecItemNotFound else { throw Failure.unavailable }
    }

    private func query(_ scope: Scope) -> Keychain.Attributes {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: "com.codereader.mobile.vault.sync-credentials.v1",
            kSecAttrAccount as String: scope.transport.rawValue + ":" + scope.folderId,
            kSecAttrSynchronizable as String: false,
        ]
    }
}
