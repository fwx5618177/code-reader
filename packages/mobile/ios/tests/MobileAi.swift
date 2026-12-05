import Foundation
import Security

@main
struct MobileAiTests {
    static func main() async throws {
        try configuration()
        try wire()
        try safariConsent()
        try await safariClipper()
        if CommandLine.arguments.count == 3 {
            try await safariProvider(port: CommandLine.arguments[1])
            try transcription(port: CommandLine.arguments[1], work: CommandLine.arguments[2])
        }
        print("iOS AI configuration and provider wire tests passed")
    }

    static func safariConsent() throws {
        let primaryKeychain = MemoryKeychain()
        let sharedKeychain = MemoryKeychain(service: "com.codereader.mobile.safari-clipper-ai.v1", group: "group.com.codereader.mobile")
        let config = MobileAiConfig(keychain: primaryKeychain.instance)
        let safari = MobileSafariAiCredentials(keychain: sharedKeychain.instance)
        let initial = try config.resolve(baseUrl: "https://example.test/v1", model: "qa-model", apiKey: "synthetic", transcriptionModel: nil)
        try check(try !config.save(initial, safari: safari, optIn: nil))
        try check(try safari.read() == nil && config.read() == initial)
        try check(try config.save(initial, safari: safari, optIn: true))
        let first = try safari.read()!
        try check(first.matches(initial))
        try check(sharedKeychain.attributes?[kSecAttrAccessible as String] as? String == kSecAttrAccessibleWhenUnlockedThisDeviceOnly as String)
        try check(try config.save(initial, safari: safari, optIn: true))
        try check(try safari.read()?.revision == first.revision)
        let next = try config.resolve(baseUrl: "https://example.test/v1", model: "qa-model", apiKey: "changed", transcriptionModel: nil)
        try check(try config.save(next, safari: safari, optIn: nil))
        try check(try safari.read()?.revision != first.revision && safari.read()?.matches(next) == true)
        try check(try !config.save(next, safari: safari, optIn: false))
        try check(try safari.read() == nil && config.read() == next)
    }

    static func safariProvider(port: String) async throws {
        let shared = MemoryKeychain(service: "com.codereader.mobile.safari-clipper-ai.v1", group: "group.com.codereader.mobile")
        let credentials = MobileSafariAiCredentials(keychain: shared.instance)
        let config = try MobileAiConfiguration(baseUrl: "http://127.0.0.1:\(port)/v1", model: "clipper-fixture", apiKey: nil)
        try credentials.publish(config)
        let id = UUID().uuidString.lowercased()
        let body = try JSONSerialization.data(withJSONObject: ["action": "generate", "id": id,
            "revision": credentials.read()!.revision, "context": String(repeating: "x", count: 65_536),
            "prompts": [["id": "p1", "question": "测试问题"]]])
        let reply = await MobileSafariAiBridge(readTarget: { try credentials.read() }, client: MobileAiClient())
            .handle(["operation": "ai", "body": String(decoding: body, as: UTF8.self)])
        try check(reply["status"] as? Int == 200 && reply["id"] as? String == id && reply["answers"] as? [String: String] == ["p1": "本机夹具回答"])
    }

    static func safariClipper() async throws {
        let config = try MobileAiConfiguration(baseUrl: "https://example.test/signed/v1", model: "qa-model", apiKey: "test-key")
        let revision = UUID().uuidString.lowercased()
        let id = UUID().uuidString.lowercased()
        var snapshot: MobileSafariAiCredentials.Snapshot? = .init(revision: revision, config: config)
        var calls = 0
        var answer = #"{"p1":"提取结果"}"#
        let bridge = MobileSafariAiBridge(readTarget: { snapshot }, complete: { _, provider, messages in
            calls += 1
            try check(provider.apiKey == "test-key" && provider.baseUrl == config.baseUrl)
            try check(messages.first?.role == .system && messages.last?.role == .user)
            let body = try JSONSerialization.jsonObject(with: Data(messages.last!.content.utf8)) as? [String: Any]
            try check((body?["context"] as? String)?.utf8.count == 65_536)
            return answer
        })
        func request(_ value: [String: Any]) throws -> [String: String] {
            ["operation": "ai", "body": String(decoding: try JSONSerialization.data(withJSONObject: value), as: UTF8.self)]
        }
        let ready = await bridge.handle(try request(["action": "status"]))
        let target = ready["target"] as? [String: String]
        try check(ready["status"] as? Int == 200 && target == ["revision": revision, "label": "example.test", "model": "qa-model", "origin": "https://example.test"])
        var generation: [String: Any] = ["action": "generate", "id": id, "revision": revision,
            "context": String(repeating: "x", count: 65_536), "prompts": [["id": "p1", "question": "摘要？"]]]
        let received = await bridge.handle(try request(generation))
        try check(received["status"] as? Int == 200 && received["id"] as? String == id && received["answers"] as? [String: String] == ["p1": "提取结果"])
        generation["revision"] = UUID().uuidString.lowercased()
        let stale = await bridge.handle(try request(generation))
        try check(stale["status"] as? Int == 409 && calls == 1)
        generation["revision"] = revision
        generation["prompts"] = [["id": "p1", "question": "摘要？"], ["id": "p1", "question": "重复"]]
        let duplicate = await bridge.handle(try request(generation))
        try check(duplicate["status"] as? Int == 400 && calls == 1)
        generation["prompts"] = [["id": "p1", "question": "摘要？"]]
        answer = #"{"p1":"ok","unexpected":"false"}"#
        let malformed = await bridge.handle(try request(generation))
        try check(malformed["status"] as? Int == 422 && calls == 2)
        answer = "```json\r\n{\"p1\":\"单层围栏\"}\r\n```"
        let fenced = await bridge.handle(try request(generation))
        try check(fenced["answers"] as? [String: String] == ["p1": "单层围栏"] && calls == 3)
        for invalidReply in [#"{"p1":"重复","p1":"值"}"#, #"{"p1":"危险\u0080"}"#] {
            answer = invalidReply
            let corruptAnswer = await bridge.handle(try request(generation))
            try check(corruptAnswer["status"] as? Int == 422)
        }
        answer = #"{"p1":"书签 \"notes\": 原文"}"#
        let quotation = await bridge.handle(try request(generation))
        try check(quotation["answers"] as? [String: String] == ["p1": "书签 \"notes\": 原文"] && calls == 6)
        for invalid in ["  \r\n\t", "私有\u{0080}控制"] {
            generation["context"] = invalid
            let forbidden = await bridge.handle(try request(generation))
            try check(forbidden["status"] as? Int == 400 && calls == 6)
        }
        generation["prompts"] = [["id": "p1", "question": "带\u{007F}控制"]]
        generation["context"] = "正常"
        let corruptPrompt = await bridge.handle(try request(generation))
        try check(corruptPrompt["status"] as? Int == 400 && calls == 6)
        generation["prompts"] = [["id": "p1", "question": "摘要？"]]
        generation["context"] = String(repeating: "字", count: 21_846)
        let oversized = await bridge.handle(try request(generation))
        try check(oversized["status"] as? Int == 413 && calls == 6)
        snapshot = nil
        let disabled = await bridge.handle(try request(["action": "status"]))
        try check(disabled["status"] as? Int == 200 && disabled["target"] is NSNull)
    }

    static func configuration() throws {
        let keychain = MemoryKeychain()
        let config = MobileAiConfig(keychain: keychain.instance)
        try check(try config.read() == nil)
        let saved = try config.save(baseUrl: " HTTPS://Example.Test:443/v1/chat/completions/ ", model: " demo-model ", apiKey: "synthetic-secret")
        try check(saved.baseUrl == "https://example.test/v1" && saved.model == "demo-model" && saved.apiKey == "synthetic-secret")
        try check(saved.completionURL.absoluteString == "https://example.test/v1/chat/completions")
        try check(keychain.attributes?[kSecAttrAccessible as String] as? String == kSecAttrAccessibleWhenUnlockedThisDeviceOnly as String)
        try check(keychain.attributes?[kSecAttrSynchronizable as String] as? Bool == false)
        try check(saved.publicConfig["hasApiKey"] as? Bool == true && saved.publicConfig["apiKey"] == nil)
        let retained = try config.save(baseUrl: "https://example.test/v1/", model: "other-model", apiKey: nil)
        try check(retained.apiKey == "synthetic-secret" && retained.model == "other-model")
        try check(retained.transcriptionModel == nil && retained.publicConfig["transcriptionModel"] == nil)
        let speech = try config.save(baseUrl: retained.baseUrl, model: retained.model, apiKey: nil, transcriptionModel: " speech-model ")
        try check(speech.publicConfig["transcriptionModel"] as? String == "speech-model" && speech.apiKey == retained.apiKey)
        try check(try config.read() == speech)
        let disabled = try config.save(baseUrl: speech.baseUrl, model: speech.model, apiKey: nil, transcriptionModel: "  ")
        try check(disabled.transcriptionModel == nil && disabled.publicConfig["transcriptionModel"] == nil)
        let speechOnly = try config.save(baseUrl: speech.baseUrl, model: " ", apiKey: nil, transcriptionModel: "speech-model")
        try check(speechOnly.publicConfig["model"] as? String == "" && speechOnly.transcriptionModel == "speech-model")
        try check(try config.read() == speechOnly)
        try rejects(.notConfigured) {
            try MobileAiClient().complete(id: UUID(), config: speechOnly, messages: [.init(role: .user, content: "闲聊")]) { _ in
                fatalError("仅转写的配置不能发起聊天")
            }
        }
        try rejects(.invalidConfig) { _ = try config.save(baseUrl: speech.baseUrl, model: "", apiKey: nil, transcriptionModel: " ") }
        let switched = try config.save(baseUrl: "https://example.test/isolated/v1/", model: "other-model", apiKey: nil)
        try check(switched.apiKey == nil && switched.baseUrl == "https://example.test/isolated/v1")
        _ = try config.save(baseUrl: "https://example.test/isolated/v1", model: "demo", apiKey: "replacement")
        let cleared = try config.save(baseUrl: "https://example.test/isolated/v1", model: "demo", apiKey: "")
        try check(cleared.apiKey == nil)
        try rejects(.invalidConfig) { _ = try config.save(baseUrl: "http://127.0.0.1:50123", model: "demo", apiKey: "do-not-send") }
        for unsafe in ["http://example.test/v1", "http://127.1/v1", "http://localhost./v1", "http://%31%32%37.0.0.1/v1",
                       "http://127.0.0.1@example.test/v1", "https://user:secret@example.test/v1", "https://example.test/v1?token=1",
                       "https://example.test/v1#fragment", "https://example.test/tenant/%2e%2e/v1", "https://example.test:65536/v1"] {
            try rejects(.invalidConfig) { _ = try config.save(baseUrl: unsafe, model: "demo", apiKey: nil) }
        }
        for host in ["localhost", "127.0.0.1", "[::1]"] {
            let local = try config.save(baseUrl: "http://\(host):50123/", model: "demo", apiKey: nil)
            try check(local.baseUrl == "http://\(host):50123/v1" && local.apiKey == nil)
        }
        try config.clear()
        try config.clear()
        try check(try config.read() == nil)
    }

    static func transcription(port: String, work: String) throws {
        let directory = URL(fileURLWithPath: work, isDirectory: true)
        let original = directory.appendingPathComponent("source.m4a")
        let bytes = Data((0..<700_123).map { UInt8(truncatingIfNeeded: $0) })
        try bytes.write(to: original)
        let folderId = UUID().uuidString
        let vault = MobileVaultFiles(root: directory)
        let attachments = MobileVaultAttachments(cacheRoot: directory.appendingPathComponent("leases"))
        let lease = try attachments.prepare(in: vault, folderId: folderId, path: "source.m4a")
        do {
            _ = try attachments.openAudio(lease.token, allowed: { true }) { _ in throw MobileVaultError.folderChanged }
            fatalError("已失去知识库访问权的附件不能打开")
        } catch MobileVaultError.folderChanged {}
        try rejects(.cancelled) {
            _ = try attachments.openAudio(lease.token, allowed: { false }) { _ in fatalError("取消后不能申请访问权限") }
        }
        let spools = directory.appendingPathComponent("spools", isDirectory: true)
        let client = MobileAiClient(transcriptionCache: spools)
        let config = try MobileAiConfiguration(baseUrl: "http://127.0.0.1:\(port)/v1/", model: "unused-chat", apiKey: nil,
                                              transcriptionModel: "speech-model")
        let complete = DispatchSemaphore(value: 0)
        let source: MobileAiClient.Attachment = { allowed, completion in
            do {
                let file = try attachments.openAudio(lease.token, allowed: allowed) { selected in
                    try check(selected == folderId)
                    try vault.verifyFolder()
                }
                attachments.release(lease.token)
                try rejects(.attachment) {
                    _ = try attachments.openAudio(lease.token, allowed: allowed) { _ in fatalError("已释放的令牌不能再次使用") }
                }
                // 释放只移除私有副本名称，已固定的文件描述符仍能完整上传。
                completion(.success(file))
            } catch { completion(.failure(.attachment)) }
        }
        try rejects(.configChanged) {
            try client.transcribe(id: UUID(), config: config, baseUrl: config.baseUrl + "/", transcriptionModel: "speech-model",
                                 attachment: { _, _ in fatalError("不匹配的目的地不能打开附件") }, completion: { _ in })
        }
        try client.transcribe(id: UUID(), config: config, baseUrl: config.baseUrl, transcriptionModel: "speech-model", attachment: source) { result in
            guard case .success(" 原样转写 ") = result else { fatalError("转写回执错误：\(result)") }
            complete.signal()
        }
        try check(complete.wait(timeout: .now() + 10) == .success)
        try check(FileManager.default.contentsOfDirectory(atPath: spools.path).isEmpty)

        let cancelled = UUID()
        try client.transcribe(id: cancelled, config: config, baseUrl: config.baseUrl, transcriptionModel: "speech-model",
                             attachment: { _, _ in /* 等待附件授权期间，仍可立即取消。 */ }) { result in
            guard case .failure(.cancelled) = result else { fatalError("未取消准备中的请求") }
            complete.signal()
        }
        client.cancel(cancelled)
        try check(complete.wait(timeout: .now() + 5) == .success)
        try check(FileManager.default.contentsOfDirectory(atPath: spools.path).isEmpty)
    }

    static func wire() throws {
        let config = try MobileAiConfiguration(baseUrl: "https://example.test", model: "demo-model", apiKey: "synthetic-secret")
        let messages = [MobileAiMessage(role: .system, content: "规则"), MobileAiMessage(role: .user, content: "内容\n第二行")]
        let request = try MobileAiClient.request(config, messages: messages)
        try check(request.url?.absoluteString == "https://example.test/v1/chat/completions" && request.httpMethod == "POST")
        try check(request.value(forHTTPHeaderField: "Authorization") == "Bearer synthetic-secret")
        try check(request.value(forHTTPHeaderField: "Content-Type") == "application/json")
        let body = try JSONSerialization.jsonObject(with: request.httpBody!) as! [String: Any]
        try check(body["model"] as? String == "demo-model" && body["stream"] as? Bool == false)
        try check((body["messages"] as? [[String: String]]) == [["role": "system", "content": "规则"], ["role": "user", "content": "内容\n第二行"]])
        let local = try MobileAiConfiguration(baseUrl: "http://127.0.0.1:50231", model: "demo", apiKey: nil)
        try check(try MobileAiClient.request(local, messages: messages).value(forHTTPHeaderField: "Authorization") == nil)
        try rejects(.invalidRequest) { _ = try MobileAiClient.request(local, messages: []) }
        try rejects(.invalidRequest) { _ = try MobileAiClient.request(local, messages: Array(repeating: messages[0], count: 33)) }
        try rejects(.tooLarge) { _ = try MobileAiClient.request(local, messages: [.init(role: .user, content: String(repeating: "字", count: 22_000))]) }
        try rejects(.tooLarge) { _ = try MobileAiClient.request(local, messages: [.init(role: .user, content: String(repeating: "\n", count: 40_000))]) }
        try check(try MobileAiClient.responseText(Data(#"{"choices":[{"message":{"content":"  原样返回  "}}]}"#.utf8)) == "  原样返回  ")
        try rejects(.incompatibleResponse) { _ = try MobileAiClient.responseText(Data(#"{"choices":[{"message":{"content":"  "}}]}"#.utf8)) }
        try rejects(.incompatibleResponse) { _ = try MobileAiClient.responseText(Data(#"{"choices":[{"message":{"content":null}}]}"#.utf8)) }
        try rejects(.incompatibleResponse) { _ = try MobileAiClient.responseText(Data(#"{"choices":[]}"#.utf8)) }
    }

    static func check(_ value: @autoclosure () throws -> Bool) throws {
        guard try value() else { fatalError("AI 桥接断言失败") }
    }

    static func rejects(_ expected: MobileAiFailure, _ action: () throws -> Void) throws {
        do { try action() } catch let failure as MobileAiFailure {
            try check(failure == expected)
            return
        }
        fatalError("预期 AI 操作被拒绝")
    }
}

private final class MemoryKeychain {
    typealias Attributes = MobileVaultSyncCredentials.Keychain.Attributes
    var attributes: Attributes?
    private let service: String
    private let group: String?

    init(service: String = "com.codereader.mobile.ai.v1", group: String? = nil) {
        self.service = service
        self.group = group
    }

    lazy var instance = MobileVaultSyncCredentials.Keychain(
        read: { query in
            self.verify(query)
            guard let data = self.attributes?[kSecValueData as String] as? Data else { return (errSecItemNotFound, nil) }
            return (errSecSuccess, data)
        },
        add: { attributes in
            self.verify(attributes)
            guard self.attributes == nil else { return errSecDuplicateItem }
            self.attributes = attributes
            return errSecSuccess
        },
        update: { query, attributes in
            self.verify(query)
            guard let previous = self.attributes else { return errSecItemNotFound }
            self.attributes = previous.merging(attributes) { _, new in new }
            return errSecSuccess
        },
        remove: { query in
            self.verify(query)
            if self.attributes == nil { return errSecItemNotFound }
            self.attributes = nil
            return errSecSuccess
        }
    )

    private func verify(_ attributes: Attributes) {
        precondition(attributes[kSecAttrService as String] as? String == service)
        precondition(attributes[kSecAttrAccessGroup as String] as? String == group)
        precondition(attributes[kSecAttrSynchronizable as String] as? Bool == false)
    }
}
