import Capacitor
import Foundation

@objc(MobileAiPlugin)
final class MobileAiPlugin: CAPPlugin, CAPBridgedPlugin {
    let identifier = "MobileAiPlugin"
    let jsName = "MobileAi"
    let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "getConfig", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "saveConfig", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "clearConfig", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "complete", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "transcribe", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "cancel", returnType: CAPPluginReturnPromise),
    ]

    private static let queue = DispatchQueue(label: "com.codereader.mobile.ai", qos: .userInitiated)
    private let settings = MobileAiConfig()
    private let safari = MobileSafariAiCredentials()
    private let client = MobileAiClient()

    @objc func getConfig(_ call: CAPPluginCall) {
        run(call) {
            let config = try self.settings.read()
            let enabled = config.map { (try? self.safari.read()?.matches($0)) == true } ?? false
            return Self.result(config, safariEnabled: enabled)
        }
    }

    @objc func saveConfig(_ call: CAPPluginCall) {
        let key = call.getString("apiKey")
        let transcriptionModel = call.getString("transcriptionModel")
        let safariClipperEnabled = call.getBool("safariClipperEnabled")
        guard let baseUrl = call.getString("baseUrl"), let model = call.getString("model"),
              call.options["apiKey"] == nil || key != nil,
              call.options["transcriptionModel"] == nil || transcriptionModel != nil,
              call.options["safariClipperEnabled"] == nil || safariClipperEnabled != nil else {
            Self.reject(call, .invalidConfig)
            return
        }
        run(call) {
            let previous = try? self.settings.read()
            let config = try self.settings.resolve(baseUrl: baseUrl, model: model, apiKey: key, transcriptionModel: transcriptionModel)
            let enabled = try self.settings.save(config, safari: self.safari, optIn: safariClipperEnabled)
            if previous != config { self.client.cancelAll() }
            return Self.result(config, safariEnabled: enabled)
        }
    }

    @objc func transcribe(_ call: CAPPluginCall) {
        guard let id = call.getString("requestId").flatMap(UUID.init(uuidString:)),
              let token = call.getString("attachmentToken"), UUID(uuidString: token) != nil,
              let baseUrl = call.getString("baseUrl"), let model = call.getString("transcriptionModel") else {
            Self.reject(call, .invalidRequest)
            return
        }
        Self.queue.async {
            do {
                guard let config = try self.settings.read() else { throw MobileAiFailure.notConfigured }
                try self.client.transcribe(id: id, config: config, baseUrl: baseUrl, transcriptionModel: model, attachment: { allowed, result in
                    MobileVaultPlugin.openTranscriptionAttachment(token, allowed: allowed, completion: result)
                }) { result in
                    switch result {
                    case .success(let text): call.resolve(["text": text])
                    case .failure(let failure): Self.reject(call, failure)
                    }
                }
            } catch { Self.reject(call, error as? MobileAiFailure ?? .invalidRequest) }
        }
    }

    @objc func clearConfig(_ call: CAPPluginCall) {
        run(call) {
            try self.safari.clear(allowMissingEntitlement: true)
            try self.settings.clear()
            self.client.cancelAll()
            return [:]
        }
    }

    @objc func complete(_ call: CAPPluginCall) {
        guard let id = call.getString("requestId").flatMap(UUID.init(uuidString:)),
              let input = call.options["messages"] as? [[String: Any]], (1...32).contains(input.count) else {
            Self.reject(call, .invalidRequest)
            return
        }
        var messages: [MobileAiMessage] = []
        for input in input {
            guard let role = (input["role"] as? String).flatMap(MobileAiMessage.Role.init(rawValue:)),
                  let content = input["content"] as? String else {
                Self.reject(call, .invalidRequest)
                return
            }
            messages.append(MobileAiMessage(role: role, content: content))
        }
        let request = messages
        Self.queue.async {
            do {
                guard let config = try self.settings.read() else { throw MobileAiFailure.notConfigured }
                try self.client.complete(id: id, config: config, messages: request) { result in
                    switch result {
                    case .success(let text): call.resolve(["text": text])
                    case .failure(let failure): Self.reject(call, failure)
                    }
                }
            } catch {
                Self.reject(call, error as? MobileAiFailure ?? .invalidRequest)
            }
        }
    }

    @objc func cancel(_ call: CAPPluginCall) {
        guard let id = call.getString("requestId").flatMap(UUID.init(uuidString:)) else {
            Self.reject(call, .invalidRequest)
            return
        }
        run(call) {
            self.client.cancel(id)
            return [:]
        }
    }

    private func run(_ call: CAPPluginCall, _ work: @escaping () throws -> PluginCallResultData) {
        Self.queue.async {
            do { call.resolve(try work()) }
            catch { Self.reject(call, error as? MobileAiFailure ?? .keychain) }
        }
    }

    private static func result(_ config: MobileAiConfiguration?, safariEnabled: Bool) -> PluginCallResultData {
        ["config": config.map { config -> [String: Any] in
            var result = config.publicConfig
            result["safariClipperEnabled"] = safariEnabled
            return result
        } as Any? ?? NSNull()]
    }

    private static func reject(_ call: CAPPluginCall, _ error: MobileAiFailure) {
        // URLSession 和提供方错误可能含请求或认证信息，只传递固定错误。
        call.reject(error.localizedDescription, error.code)
    }
}
