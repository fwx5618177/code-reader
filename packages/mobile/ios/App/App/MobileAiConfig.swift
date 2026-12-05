import Foundation
import Security

enum MobileAiFailure: LocalizedError, Equatable {
    case invalidConfig, configChanged, keychain, notConfigured, invalidRequest, attachment, busy, cancelled
    case timeout, tooLarge, incompatibleResponse, provider(Int), network

    var code: String {
        switch self {
        case .invalidConfig: return "AI_INVALID_CONFIG"
        case .configChanged: return "AI_CONFIG_CHANGED"
        case .keychain: return "AI_KEYCHAIN"
        case .notConfigured: return "AI_NOT_CONFIGURED"
        case .invalidRequest: return "AI_INVALID_REQUEST"
        case .attachment: return "AI_ATTACHMENT_INVALID"
        case .busy: return "AI_BUSY"
        case .cancelled: return "AI_CANCELLED"
        case .timeout: return "AI_TIMEOUT"
        case .tooLarge: return "AI_TOO_LARGE"
        case .incompatibleResponse: return "AI_INCOMPATIBLE_RESPONSE"
        case .provider: return "AI_PROVIDER"
        case .network: return "AI_NETWORK"
        }
    }

    var errorDescription: String? {
        switch self {
        case .invalidConfig: return "请检查模型、服务地址和 API 密钥。HTTP 仅支持无密钥的本机地址。"
        case .configChanged: return "转写目的地或模型已变化，请重新确认后提交。"
        case .keychain: return "无法访问设备上的 AI 安全配置，请解锁设备后重试。"
        case .notConfigured: return "请先配置 AI 服务地址和模型。"
        case .invalidRequest: return "AI 请求参数无效。"
        case .attachment: return "无法读取已授权的音频，或音频格式不受支持。"
        case .busy: return "正在处理 AI 请求，请稍后重试。"
        case .cancelled: return "已取消 AI 请求。"
        case .timeout: return "AI 请求超时，请稍后重试。"
        case .tooLarge: return "AI 请求内容或服务响应超过大小限制。"
        case .incompatibleResponse: return "AI 服务没有返回可用的文本内容。"
        case .provider(let status): return "AI 服务返回 HTTP \(status)，请检查服务配置后重试。"
        case .network: return "无法安全连接到 AI 服务，请检查网络和服务地址。"
        }
    }
}

struct MobileAiConfiguration: Equatable {
    let baseUrl: String
    let completionURL: URL
    let transcriptionURL: URL
    let model: String
    let apiKey: String?
    let transcriptionModel: String?

    var publicConfig: [String: Any] {
        var result: [String: Any] = ["baseUrl": baseUrl, "model": model, "hasApiKey": apiKey != nil]
        result["transcriptionModel"] = transcriptionModel
        return result
    }

    init(baseUrl input: String, model: String, apiKey: String?, transcriptionModel: String? = nil) throws {
        let source = input.trimmingCharacters(in: .whitespacesAndNewlines)
        let model = model.trimmingCharacters(in: .whitespacesAndNewlines)
        let audioModel = transcriptionModel?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let apiKey = apiKey == "" ? nil : apiKey
        guard (1...4_096).contains(source.utf8.count), !source.utf8.contains(92),
              source.utf8.allSatisfy({ $0 > 32 && $0 != 127 }),
              !model.isEmpty || !audioModel.isEmpty,
              model.utf8.count <= 256, model.utf8.allSatisfy({ $0 >= 32 && $0 != 127 }),
              audioModel.utf8.count <= 256, audioModel.utf8.allSatisfy({ $0 >= 32 && $0 != 127 }),
              apiKey.map({ (1...4_096).contains($0.utf8.count) && $0.utf8.allSatisfy { (33...126).contains($0) } }) ?? true,
              var parts = URLComponents(string: source), let scheme = parts.scheme?.lowercased(),
              let host = parts.percentEncodedHost?.lowercased(), !host.isEmpty,
              parts.user == nil, parts.password == nil, parts.query == nil, parts.fragment == nil,
              parts.port.map({ (1...65_535).contains($0) }) ?? true else { throw MobileAiFailure.invalidConfig }

        // 使用原始主机拼写判定明文回环，拒绝百分号编码、简写 IPv4 和带尾点的名称。
        guard scheme == "https" || (scheme == "http" && apiKey == nil && ["localhost", "127.0.0.1", "[::1]"].contains(host)) else {
            throw MobileAiFailure.invalidConfig
        }
        parts.scheme = scheme
        parts.percentEncodedHost = host
        if (scheme == "https" && parts.port == 443) || (scheme == "http" && parts.port == 80) { parts.port = nil }
        var path = parts.percentEncodedPath
        guard path.split(separator: "/").allSatisfy({ raw in
            guard let segment = String(raw).removingPercentEncoding else { return false }
            return segment != "." && segment != ".." && segment.utf8.allSatisfy { $0 >= 32 && $0 != 127 && $0 != 47 && $0 != 92 }
        }) else { throw MobileAiFailure.invalidConfig }
        while path.last == "/" { path.removeLast() }
        if path.hasSuffix("/chat/completions") { path.removeLast("/chat/completions".count) }
        parts.percentEncodedPath = path.isEmpty ? "/v1" : path
        guard let base = parts.url, base.host != nil else { throw MobileAiFailure.invalidConfig }

        self.baseUrl = base.absoluteString
        self.completionURL = base.appendingPathComponent("chat").appendingPathComponent("completions")
        self.transcriptionURL = base.appendingPathComponent("audio").appendingPathComponent("transcriptions")
        self.model = model
        self.apiKey = apiKey
        self.transcriptionModel = audioModel.isEmpty ? nil : audioModel
    }
}

struct MobileAiConfig {
    private typealias Attributes = MobileVaultSyncCredentials.Keychain.Attributes

    private struct Record: Codable {
        let baseUrl: String
        let model: String
        let apiKey: String?
        let transcriptionModel: String?
    }

    private let keychain: MobileVaultSyncCredentials.Keychain

    init(keychain: MobileVaultSyncCredentials.Keychain = .system) {
        self.keychain = keychain
    }

    func read() throws -> MobileAiConfiguration? {
        var request = query
        request[kSecReturnData as String] = true
        request[kSecMatchLimit as String] = kSecMatchLimitOne
        let (status, data) = keychain.read(request)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data, data.count <= 32 * 1_024,
              let record = try? JSONDecoder().decode(Record.self, from: data),
              let config = try? MobileAiConfiguration(baseUrl: record.baseUrl, model: record.model, apiKey: record.apiKey,
                                                      transcriptionModel: record.transcriptionModel) else {
            throw MobileAiFailure.keychain
        }
        return config
    }

    func save(baseUrl: String, model: String, apiKey: String?, transcriptionModel: String? = nil) throws -> MobileAiConfiguration {
        let config = try resolve(baseUrl: baseUrl, model: model, apiKey: apiKey, transcriptionModel: transcriptionModel)
        try store(config)
        return config
    }

    func resolve(baseUrl: String, model: String, apiKey: String?, transcriptionModel: String?) throws -> MobileAiConfiguration {
        var config = try MobileAiConfiguration(baseUrl: baseUrl, model: model, apiKey: apiKey, transcriptionModel: transcriptionModel)
        // 省略密钥只可沿用完全相同的规范化地址，包括端口和服务路径。
        if apiKey == nil, let previous = try read(), previous.baseUrl == config.baseUrl, let retained = previous.apiKey {
            config = try MobileAiConfiguration(baseUrl: config.baseUrl, model: config.model, apiKey: retained,
                                               transcriptionModel: config.transcriptionModel)
        }
        return config
    }

    func store(_ config: MobileAiConfiguration) throws {
        let record = Record(baseUrl: config.baseUrl, model: config.model, apiKey: config.apiKey,
                            transcriptionModel: config.transcriptionModel)
        guard let data = try? JSONEncoder().encode(record) else { throw MobileAiFailure.keychain }
        let attributes: Attributes = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
        ]
        var status = keychain.update(query, attributes)
        if status == errSecItemNotFound {
            status = keychain.add(query.merging(attributes) { _, value in value })
            if status == errSecDuplicateItem { status = keychain.update(query, attributes) }
        }
        guard status == errSecSuccess else { throw MobileAiFailure.keychain }
    }

    func clear() throws {
        let status = keychain.remove(query)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw MobileAiFailure.keychain }
    }

    private var query: Attributes {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: "com.codereader.mobile.ai.v1",
            kSecAttrAccount as String: "openai-compatible",
            kSecAttrSynchronizable as String: false,
        ]
    }
}
