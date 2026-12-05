import Foundation

struct MobileAiMessage: Encodable {
    enum Role: String, Encodable { case system, user }
    let role: Role
    let content: String
}

final class MobileAiClient {
    typealias Completion = (Result<String, MobileAiFailure>) -> Void
    typealias Attachment = (@escaping () -> Bool, @escaping (Result<MobileAiAudioSource, MobileAiFailure>) -> Void) -> Void
    static let requestLimit = 64 * 1_024
    fileprivate static let responseLimit = 1_024 * 1_024
    private static let timeout: TimeInterval = 40
    private let requests: MobileAiSessionDelegate
    private let secure: URLSession
    private let local: URLSession
    private let secureTranscription: URLSession
    private let localTranscription: URLSession
    private let transcriptionCache: URL?
    private static let audioIO = DispatchQueue(label: "com.codereader.mobile.ai.audio", qos: .userInitiated)

    init(transcriptionCache: URL? = nil) {
        let requests = MobileAiSessionDelegate()
        self.requests = requests
        self.secure = URLSession(configuration: Self.sessionConfiguration(local: false), delegate: requests, delegateQueue: nil)
        self.local = URLSession(configuration: Self.sessionConfiguration(local: true), delegate: requests, delegateQueue: nil)
        self.secureTranscription = URLSession(configuration: Self.sessionConfiguration(local: false, audio: true), delegate: requests, delegateQueue: nil)
        self.localTranscription = URLSession(configuration: Self.sessionConfiguration(local: true, audio: true), delegate: requests, delegateQueue: nil)
        self.transcriptionCache = transcriptionCache
    }

    deinit {
        secure.invalidateAndCancel()
        local.invalidateAndCancel()
        secureTranscription.invalidateAndCancel()
        localTranscription.invalidateAndCancel()
    }

    func complete(id: UUID, config: MobileAiConfiguration, messages: [MobileAiMessage],
                  requestLimit: Int = MobileAiClient.requestLimit, completion: @escaping Completion) throws {
        guard !config.model.isEmpty else { throw MobileAiFailure.notConfigured }
        let request = try Self.request(config, messages: messages, requestLimit: requestLimit)
        let session = config.completionURL.scheme == "http" ? local : secure
        try requests.start(id: id, in: session, request: request, completion: completion)
    }

    func transcribe(id: UUID, config: MobileAiConfiguration, baseUrl: String, transcriptionModel: String,
                    attachment: Attachment, completion: @escaping Completion) throws {
        guard let model = config.transcriptionModel else { throw MobileAiFailure.notConfigured }
        guard config.baseUrl.utf8.elementsEqual(baseUrl.utf8), model.utf8.elementsEqual(transcriptionModel.utf8) else {
            throw MobileAiFailure.configChanged
        }
        let prepared = try requests.reserve(id, completion: completion)
        let allowed: () -> Bool = { self.requests.isPreparing(prepared) }
        attachment(allowed) { result in
            switch result {
            case .failure(let error): self.requests.fail(prepared, error)
            case .success(let source):
                Self.audioIO.async {
                    defer { try? source.file.close() }
                    do {
                        let upload = try MobileAiTranscriptionUpload.prepare(config, model: model, source: source,
                                                                            cache: self.transcriptionCache, allowed: allowed)
                        let session = config.transcriptionURL.scheme == "http" ? self.localTranscription : self.secureTranscription
                        if !self.requests.start(prepared, in: session, upload: upload) {
                            try? FileManager.default.removeItem(at: upload.body)
                        }
                    } catch {
                        self.requests.fail(prepared, error as? MobileAiFailure ?? .attachment)
                    }
                }
            }
        }
    }

    func cancel(_ id: UUID) { requests.cancel(id) }
    func cancelAll() { requests.cancelAll() }

    static func request(_ config: MobileAiConfiguration, messages: [MobileAiMessage], requestLimit: Int = MobileAiClient.requestLimit) throws -> URLRequest {
        struct Body: Encodable {
            let model: String
            let messages: [MobileAiMessage]
            let stream = false
        }

        guard (1...32).contains(messages.count) else { throw MobileAiFailure.invalidRequest }
        var remaining = requestLimit
        for message in messages {
            let size = message.content.utf8.count
            guard size <= remaining else { throw MobileAiFailure.tooLarge }
            remaining -= size
        }

        let encoder = JSONEncoder()
        encoder.outputFormatting = .withoutEscapingSlashes
        let bytes = try encoder.encode(Body(model: config.model, messages: messages))
        guard bytes.count <= requestLimit else { throw MobileAiFailure.tooLarge }
        var request = URLRequest(url: config.completionURL, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: timeout)
        request.httpMethod = "POST"
        request.httpBody = bytes
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let key = config.apiKey { request.setValue("Bearer \(key)", forHTTPHeaderField: "Authorization") }
        return request
    }

    static func responseText(_ data: Data) throws -> String {
        guard data.count <= responseLimit else { throw MobileAiFailure.tooLarge }
        guard let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let choices = object["choices"] as? [Any], let choice = choices.first as? [String: Any],
              let message = choice["message"] as? [String: Any], let text = message["content"] as? String,
              !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { throw MobileAiFailure.incompatibleResponse }
        return text
    }

    private static func sessionConfiguration(local: Bool, audio: Bool = false) -> URLSessionConfiguration {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = audio ? MobileAiTranscriptionUpload.requestTimeout : timeout
        configuration.timeoutIntervalForResource = audio ? MobileAiTranscriptionUpload.resourceTimeout : timeout
        configuration.tlsMinimumSupportedProtocolVersion = .TLSv12
        configuration.urlCache = nil
        configuration.urlCredentialStorage = nil
        configuration.httpCookieStorage = nil
        configuration.httpShouldSetCookies = false
        configuration.waitsForConnectivity = false
        // 本机明文请求直接访问回环端口，不使用系统代理。
        if local { configuration.connectionProxyDictionary = [:] }
        return configuration
    }
}

private final class MobileAiSessionDelegate: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    final class Preparation {
        let id: UUID
        let completion: MobileAiClient.Completion

        init(id: UUID, completion: @escaping MobileAiClient.Completion) {
            self.id = id
            self.completion = completion
        }
    }

    private struct Pending {
        let id: UUID
        let task: URLSessionDataTask
        let completion: MobileAiClient.Completion
        let parse: (Data) throws -> String
        var data = Data()
    }

    // Capacitor 调用和 URLSession 委托可能并发，只有成功移除请求的一方可以回调。
    private let lock = NSLock()
    private var pending: [ObjectIdentifier: Pending] = [:]
    private var preparing: [UUID: Preparation] = [:]
    // 取消时立即告知调用方，等 URLSession 结束后才删除它仍可能打开的上传文件。
    private var uploads: [ObjectIdentifier: URL] = [:]

    private func canStart(_ id: UUID) -> Bool {
        pending.count + preparing.count < 4 && preparing[id] == nil && !pending.values.contains(where: { $0.id == id })
    }

    func start(id: UUID, in session: URLSession, request: URLRequest, completion: @escaping MobileAiClient.Completion) throws {
        lock.lock()
        defer { lock.unlock() }
        guard canStart(id) else { throw MobileAiFailure.busy }
        let task = session.dataTask(with: request)
        pending[ObjectIdentifier(task)] = Pending(id: id, task: task, completion: completion, parse: MobileAiClient.responseText)
        task.resume()
    }

    func reserve(_ id: UUID, completion: @escaping MobileAiClient.Completion) throws -> Preparation {
        lock.lock()
        defer { lock.unlock() }
        guard canStart(id) else { throw MobileAiFailure.busy }
        let value = Preparation(id: id, completion: completion)
        preparing[id] = value
        return value
    }

    func isPreparing(_ request: Preparation) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return preparing[request.id] === request
    }

    func start(_ request: Preparation, in session: URLSession, upload: MobileAiTranscriptionUpload) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        guard preparing[request.id] === request else { return false }
        preparing.removeValue(forKey: request.id)
        let task = session.uploadTask(with: upload.request, fromFile: upload.body)
        let key = ObjectIdentifier(task)
        pending[key] = Pending(id: request.id, task: task, completion: request.completion, parse: MobileAiTranscriptionUpload.responseText)
        uploads[key] = upload.body
        task.resume()
        return true
    }

    func fail(_ request: Preparation, _ error: MobileAiFailure) {
        lock.lock()
        let record = preparing[request.id] === request ? preparing.removeValue(forKey: request.id) : nil
        lock.unlock()
        record?.completion(.failure(error))
    }

    func cancel(_ id: UUID) {
        lock.lock()
        let key = pending.first(where: { $0.value.id == id })?.key
        let record = key.flatMap { pending.removeValue(forKey: $0) }
        let preparation = preparing.removeValue(forKey: id)
        lock.unlock()
        preparation?.completion(.failure(.cancelled))
        if let record { cancel(record) }
    }

    func cancelAll() {
        lock.lock()
        let requests = Array(pending.values)
        let preparations = Array(preparing.values)
        pending.removeAll()
        preparing.removeAll()
        lock.unlock()
        preparations.forEach { $0.completion(.failure(.cancelled)) }
        requests.forEach(cancel)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
        // 拒绝所有重定向，不向改写后的目标发送正文或认证头。
        completionHandler(nil)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                    completionHandler: @escaping @Sendable (URLSession.ResponseDisposition) -> Void) {
        guard let response = response as? HTTPURLResponse else {
            fail(dataTask, .incompatibleResponse)
            completionHandler(.cancel)
            return
        }
        guard (200..<300).contains(response.statusCode) else {
            fail(dataTask, .provider(response.statusCode))
            completionHandler(.cancel)
            return
        }
        guard response.expectedContentLength <= MobileAiClient.responseLimit else {
            fail(dataTask, .tooLarge)
            completionHandler(.cancel)
            return
        }
        completionHandler(.allow)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        let key = ObjectIdentifier(dataTask)
        lock.lock()
        guard let received = pending[key]?.data.count else {
            lock.unlock()
            return
        }
        if data.count <= MobileAiClient.responseLimit - received {
            pending[key]?.data.append(data)
            lock.unlock()
        } else {
            let record = pending.removeValue(forKey: key)
            lock.unlock()
            dataTask.cancel()
            record?.completion(.failure(.tooLarge))
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        lock.lock()
        let key = ObjectIdentifier(task)
        let path = uploads.removeValue(forKey: key)
        let finished = pending.removeValue(forKey: key)
        lock.unlock()
        if let path { try? FileManager.default.removeItem(at: path) }
        guard let record = finished else { return }
        if let error {
            switch (error as? URLError)?.code {
            case .cancelled: record.completion(.failure(.cancelled))
            case .timedOut: record.completion(.failure(.timeout))
            default: record.completion(.failure(.network))
            }
            return
        }
        do { record.completion(.success(try record.parse(record.data))) }
        catch { record.completion(.failure(error as? MobileAiFailure ?? .incompatibleResponse)) }
    }

    private func fail(_ task: URLSessionTask, _ error: MobileAiFailure) {
        remove(task)?.completion(.failure(error))
    }

    private func remove(_ task: URLSessionTask) -> Pending? {
        lock.lock()
        defer { lock.unlock() }
        return pending.removeValue(forKey: ObjectIdentifier(task))
    }

    private func cancel(_ record: Pending) {
        record.task.cancel()
        record.completion(.failure(.cancelled))
    }
}
