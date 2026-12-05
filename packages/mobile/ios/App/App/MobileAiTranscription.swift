import Darwin
import Foundation

struct MobileAiAudioSource {
    let file: FileHandle
    let size: UInt64
    let fileExtension: String

    static let types = ["m4a": "audio/mp4", "mp3": "audio/mpeg", "wav": "audio/wav", "ogg": "audio/ogg",
                        "flac": "audio/flac", "webm": "video/webm", "mp4": "video/mp4", "mpeg": "video/mpeg", "mpga": "audio/mpeg"]
}

struct MobileAiTranscriptionUpload {
    static let requestTimeout: TimeInterval = 180
    static let resourceTimeout: TimeInterval = 15 * 60
    private static let cachedDirectory = Result<URL, Error> {
        let manager = FileManager.default
        let caches = try manager.url(for: .cachesDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
        let directory = caches.appendingPathComponent("MobileAiTranscription-v1", isDirectory: true)
        // 当前进程首次访问之前，旧进程的 multipart 暂存已无法继续上传。
        if manager.fileExists(atPath: directory.path) { try manager.removeItem(at: directory) }
        return directory
    }

    let request: URLRequest
    let body: URL

    static func prepare(_ config: MobileAiConfiguration, model: String, source: MobileAiAudioSource,
                        cache: URL?, allowed: () -> Bool) throws -> Self {
        guard allowed() else { throw MobileAiFailure.cancelled }
        let ext = source.fileExtension.lowercased()
        guard source.size > 0, let mime = MobileAiAudioSource.types[ext] else { throw MobileAiFailure.attachment }
        let boundary = "CodeReader-\(UUID().uuidString)"
        let heading = Data(("--\(boundary)\r\nContent-Disposition: form-data; name=\"model\"\r\n\r\n\(model)\r\n" +
                            "--\(boundary)\r\nContent-Disposition: form-data; name=\"file\"; filename=\"audio.\(ext)\"\r\n" +
                            "Content-Type: \(mime)\r\n\r\n").utf8)
        let tail = Data("\r\n--\(boundary)--\r\n".utf8)
        let overhead = UInt64(heading.count + tail.count)
        guard source.size <= UInt64(Int64.max) - overhead else { throw MobileAiFailure.tooLarge }

        let directory = try cache ?? cachedDirectory.get()
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true,
                                                attributes: [.posixPermissions: 0o700])
        let body = directory.appendingPathComponent(UUID().uuidString)
        let descriptor = body.withUnsafeFileSystemRepresentation { path in
            path.map { open($0, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600) } ?? -1
        }
        guard descriptor >= 0 else { throw MobileAiFailure.attachment }
        let output = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
        var complete = false
        defer {
            try? output.close()
            if !complete { try? FileManager.default.removeItem(at: body) }
        }

        try output.write(contentsOf: heading)
        var remaining = source.size
        while remaining > 0 {
            guard allowed() else { throw MobileAiFailure.cancelled }
            let count = Int(min(remaining, 256 * 1_024))
            let copied = try autoreleasepool {
                guard let bytes = try source.file.read(upToCount: count), !bytes.isEmpty else { throw MobileAiFailure.attachment }
                try output.write(contentsOf: bytes)
                return bytes.count
            }
            remaining -= UInt64(copied)
        }
        if let excess = try source.file.read(upToCount: 1), !excess.isEmpty { throw MobileAiFailure.attachment }
        guard allowed() else { throw MobileAiFailure.cancelled }
        try output.write(contentsOf: tail)
        try output.close()

        var request = URLRequest(url: config.transcriptionURL, cachePolicy: .reloadIgnoringLocalCacheData,
                                 timeoutInterval: requestTimeout)
        request.httpMethod = "POST"
        request.setValue("multipart/form-data; boundary=\(boundary)", forHTTPHeaderField: "Content-Type")
        request.setValue(String(source.size + overhead), forHTTPHeaderField: "Content-Length")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let key = config.apiKey { request.setValue("Bearer \(key)", forHTTPHeaderField: "Authorization") }
        complete = true
        return Self(request: request, body: body)
    }

    static func responseText(_ data: Data) throws -> String {
        guard let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let text = object["text"] as? String, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw MobileAiFailure.incompatibleResponse
        }
        return text
    }
}
