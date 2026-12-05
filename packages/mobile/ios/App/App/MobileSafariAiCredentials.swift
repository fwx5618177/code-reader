import Foundation
import Security

struct MobileSafariAiCredentials {
    private typealias Attributes = MobileVaultSyncCredentials.Keychain.Attributes

    struct Snapshot {
        let revision: String
        let config: MobileAiConfiguration

        var publicTarget: [String: String] {
            let components = URLComponents(url: config.completionURL, resolvingAgainstBaseURL: false)
            let host = components?.percentEncodedHost ?? ""
            let authority = host + (components?.port.map { ":\($0)" } ?? "")
            return ["revision": revision, "label": authority, "model": config.model, "origin": "\(components?.scheme ?? "")://\(authority)"]
        }

        func matches(_ selected: MobileAiConfiguration) -> Bool {
            config.baseUrl.utf8.elementsEqual(selected.baseUrl.utf8) && config.model.utf8.elementsEqual(selected.model.utf8) &&
                config.apiKey == selected.apiKey
        }
    }

    private struct Record: Codable {
        let revision: String
        let baseUrl: String
        let model: String
        let apiKey: String?
    }

    private let keychain: MobileVaultSyncCredentials.Keychain

    init(keychain: MobileVaultSyncCredentials.Keychain = .system) {
        self.keychain = keychain
    }

    func read(allowMissingEntitlement: Bool = false) throws -> Snapshot? {
        var request = query
        request[kSecReturnData as String] = true
        request[kSecMatchLimit as String] = kSecMatchLimitOne
        let (status, data) = keychain.read(request)
        if status == errSecItemNotFound || (allowMissingEntitlement && status == errSecMissingEntitlement) { return nil }
        guard status == errSecSuccess, let data, data.count <= 32 * 1_024,
              let record = try? JSONDecoder().decode(Record.self, from: data),
              UUID(uuidString: record.revision)?.uuidString.lowercased() == record.revision,
              let config = try? MobileAiConfiguration(baseUrl: record.baseUrl, model: record.model, apiKey: record.apiKey),
              !config.model.isEmpty else { throw MobileAiFailure.keychain }
        return Snapshot(revision: record.revision, config: config)
    }

    func publish(_ config: MobileAiConfiguration) throws {
        guard !config.model.isEmpty else { throw MobileAiFailure.invalidConfig }
        let record = Record(revision: UUID().uuidString.lowercased(), baseUrl: config.baseUrl, model: config.model, apiKey: config.apiKey)
        let data = try JSONEncoder().encode(record)
        let attributes: Attributes = [kSecValueData as String: data, kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly]
        // 写入前已撤销旧记录。即使系统未完成共享授权，也不会复用旧服务和密钥。
        let status = keychain.add(query.merging(attributes) { _, value in value })
        guard status == errSecSuccess else { throw MobileAiFailure.keychain }
    }

    func clear(allowMissingEntitlement: Bool = false) throws {
        let status = keychain.remove(query)
        guard status == errSecSuccess || status == errSecItemNotFound ||
              (allowMissingEntitlement && status == errSecMissingEntitlement) else { throw MobileAiFailure.keychain }
    }

    private var query: Attributes {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: "com.codereader.mobile.safari-clipper-ai.v1",
         kSecAttrAccount as String: "openai-compatible",
         kSecAttrAccessGroup as String: "group.com.codereader.mobile",
         kSecAttrSynchronizable as String: false]
    }
}

extension MobileAiConfig {
    func save(_ config: MobileAiConfiguration, safari: MobileSafariAiCredentials, optIn: Bool?) throws -> Bool {
        if optIn == true && config.model.isEmpty { throw MobileAiFailure.invalidConfig }
        let previous = try safari.read(allowMissingEntitlement: optIn != true)
        let optInToChat = (optIn ?? (previous != nil)) && !config.model.isEmpty
        let preserve = optInToChat && previous?.matches(config) == true
        if previous != nil && !preserve { try safari.clear() }
        try store(config)
        if optInToChat && !preserve { try safari.publish(config) }
        return optInToChat
    }
}
