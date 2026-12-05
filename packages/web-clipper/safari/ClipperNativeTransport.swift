import CoreFoundation
import Foundation

struct ClipperNativeTransport {
    private static let maxBodyBytes = 4 * 1024 * 1024
    private static let maxReceiptBytes = 1024
    private static let maxAiRequestBytes = 128 * 1024
    private static let maxAiReceiptBytes = 210 * 1024
    private static let loopback = "127.0.0.1"

    static func handle(_ message: Any) async -> [String: Any] {
        guard let fields = message as? [String: Any],
              let number = fields["port"] as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
              let port = number as? Int, (1...65535).contains(port),
              let token = fields["token"] as? String, validToken(token),
              let body = fields["body"] as? String, !body.isEmpty else {
            return ["status": 400]
        }
        let ai = fields["operation"] as? String == "ai"
        guard fields["operation"] == nil || ai else { return ["status": 400] }
        guard body.utf8.count <= (ai ? maxAiRequestBytes : maxBodyBytes) else { return ["status": 413] }
        let bodyData = Data(body.utf8)
        let aiAction = ai ? jsonRecord(bodyData)?["action"] as? String : nil
        guard !ai || aiAction == "status" || (aiAction == "generate" && clipId(bodyData) != nil) else { return ["status": 400] }
        let path = ai ? "/v1/safari-clip-ai" : "/v1/safari-clips"
        guard let url = URL(string: "http://\(loopback):\(port)\(path)") else { return ["status": 400] }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.httpBody = bodyData
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.setValue("safari-app-extension", forHTTPHeaderField: "X-Code-Reader-Client")

        let config = URLSessionConfiguration.ephemeral
        config.httpCookieStorage = nil
        config.httpShouldSetCookies = false
        config.urlCredentialStorage = nil
        config.urlCache = nil
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        let generating = aiAction == "generate"
        config.timeoutIntervalForRequest = generating ? 53 : 5
        config.timeoutIntervalForResource = generating ? 55 : 10
        // 配对口令只送到本机接收端，跳过系统代理和自动代理脚本。
        config.connectionProxyDictionary = [
            "HTTPEnable": 0, "HTTPSEnable": 0, "SOCKSEnable": 0,
            "ProxyAutoConfigEnable": 0, "ProxyAutoDiscoveryEnable": 0,
        ]

        let session = URLSession(configuration: config, delegate: LocalSessionDelegate(), delegateQueue: nil)
        defer { session.invalidateAndCancel() }
        do {
            let (bytes, response) = try await session.bytes(for: request)
            guard let http = response as? HTTPURLResponse,
                  let responseURL = http.url, responseURL.scheme == "http", responseURL.host == loopback,
                  (responseURL.port ?? 80) == port, responseURL.path == path else {
                return ["status": 503]
            }
            let status = http.statusCode
            let receipt: [String: Any] = ["status": status]
            let maximum = ai ? maxAiReceiptBytes : maxReceiptBytes
            guard status == 200 || (!ai && status == 201), http.expectedContentLength <= maximum else { return receipt }
            var data = Data()
            for try await byte in bytes {
                guard data.count < maximum else { return receipt }
                data.append(byte)
            }
            if let aiAction { return aiReceipt(data, original: bodyData, action: aiAction) }
            // 只回传与本次发送相符的剪藏编号，服务响应正文始终留在原生层。
            guard let id = clipId(data), id == clipId(bodyData) else { return receipt }
            return ["status": status, "id": id]
        } catch {
            return ["status": (error as? URLError)?.code == .timedOut && ai ? 504 : 503]
        }
    }

    private static func aiReceipt(_ body: Data, original: Data, action: String) -> [String: Any] {
        let invalid = ["status": 422]
        guard let object = jsonRecord(body) else { return invalid }
        if action == "status" {
            if object["target"] is NSNull { return ["status": 200, "target": NSNull()] }
            guard let source = object["target"] as? [String: Any] else { return invalid }
            var target: [String: String] = [:]
            for key in ["revision", "label", "model", "origin"] {
                guard let value = source[key] as? String, (1...256).contains(value.utf16.count) else { return invalid }
                target[key] = value
            }
            return ["status": 200, "target": target]
        }
        guard let id = clipId(body), id == clipId(original), let answers = object["answers"] as? [String: String],
              (1...8).contains(answers.count) else { return invalid }
        var count = 0
        for (key, value) in answers {
            guard key.count == 2, key.first == "p", let index = key.last?.wholeNumberValue,
                  (1...8).contains(index), value.utf8.count <= 16 * 1024 else { return invalid }
            count += value.utf8.count
        }
        guard count <= 32 * 1024 else { return invalid }
        return ["status": 200, "id": id, "answers": answers]
    }

    private static func validToken(_ token: String) -> Bool {
        token.utf8.count == 43 && token.utf8.allSatisfy { byte in
            (65...90).contains(byte) || (97...122).contains(byte) || (48...57).contains(byte) || byte == 45 || byte == 95
        }
    }

    private static func clipId(_ json: Data) -> String? {
        guard let value = jsonRecord(json)?["id"] as? String, value.utf8.count == 36,
              let id = UUID(uuidString: value) else { return nil }
        return id.uuidString.lowercased()
    }

    private static func jsonRecord(_ data: Data) -> [String: Any]? {
        (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    }
}

private final class LocalSessionDelegate: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest,
                    completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
        // 配对口令与剪藏内容只发送到原本的本机地址。
        completionHandler(nil)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask,
                    didReceive challenge: URLAuthenticationChallenge,
                    completionHandler: @escaping @Sendable (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        completionHandler(.rejectProtectionSpace, nil)
    }
}
