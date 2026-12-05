import Darwin
import Foundation

final class MobileVaultAttachments {
    struct Lease {
        let token: String
        let folderId: String
        let url: URL
        let size: UInt64
    }

    static let maxChunkSize = 256 * 1_024

    private let cacheRoot: URL?
    private var cacheDirectory: URL?
    private var leases: [String: Lease] = [:]

    init(cacheRoot: URL? = nil) {
        self.cacheRoot = cacheRoot
    }

    func prepare(in files: MobileVaultFiles, folderId: String, path: String) throws -> Lease {
        let token = UUID().uuidString
        let destination = try directory().appendingPathComponent(token, isDirectory: false)
        let copy = try files.copyAttachment(path, to: destination)
        let lease = Lease(token: token, folderId: folderId, url: copy.url, size: copy.size)
        leases[token] = lease
        return lease
    }

    func openAudio(_ token: String, allowed: () -> Bool, authorize: (String) throws -> Void) throws -> MobileAiAudioSource {
        guard allowed() else { throw MobileAiFailure.cancelled }
        guard let lease = leases[token], MobileAiAudioSource.types[lease.url.pathExtension.lowercased()] != nil else {
            throw MobileAiFailure.attachment
        }
        // 只在原知识库选择与 Files 授权仍有效时，通过该次预览的私有副本打开描述符。
        try authorize(lease.folderId)
        guard allowed() else { throw MobileAiFailure.cancelled }
        let descriptor = lease.url.withUnsafeFileSystemRepresentation { path in
            path.map { open($0, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC) } ?? -1
        }
        guard descriptor >= 0 else { throw MobileAiFailure.attachment }
        let handle = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
        var metadata = stat()
        guard fstat(descriptor, &metadata) == 0, metadata.st_mode & mode_t(S_IFMT) == mode_t(S_IFREG),
              metadata.st_size > 0, UInt64(metadata.st_size) == lease.size else { throw MobileAiFailure.attachment }
        // 释放预览只会移除目录项；已授权的打开描述符可将该快照复制到 multipart。
        return MobileAiAudioSource(file: handle, size: lease.size, fileExtension: lease.url.pathExtension)
    }

    func readChunk(_ token: String, offset: UInt64, length: Int) throws -> String {
        guard let lease = leases[token] else { throw MobileVaultError.attachmentUnavailable }
        guard (0...Self.maxChunkSize).contains(length), offset <= lease.size,
              UInt64(length) <= lease.size - offset else { throw MobileVaultError.invalidAttachmentRange }

        let file = try FileHandle(forReadingFrom: lease.url)
        defer { try? file.close() }
        try file.seek(toOffset: offset)
        var bytes = Data()
        bytes.reserveCapacity(length)
        while bytes.count < length {
            guard let chunk = try file.read(upToCount: length - bytes.count), !chunk.isEmpty else {
                throw MobileVaultError.attachmentUnavailable
            }
            bytes.append(chunk)
        }
        return bytes.base64EncodedString()
    }

    func release(_ token: String) {
        guard let lease = leases.removeValue(forKey: token) else { return }
        try? FileManager.default.removeItem(at: lease.url)
    }

    func invalidate() {
        let previous = leases
        leases.removeAll()
        for lease in previous.values {
            try? FileManager.default.removeItem(at: lease.url)
        }
    }

    private func directory() throws -> URL {
        let manager = FileManager.default
        let location: URL
        if let cacheDirectory {
            location = cacheDirectory
        } else {
            location = try cacheRoot ?? manager.url(for: .cachesDirectory, in: .userDomainMask,
                                                   appropriateFor: nil, create: true)
                .appendingPathComponent("MobileVaultAttachments", isDirectory: true)
            // 进程只有一个附件缓存，首次访问时清理上次运行留下的失效副本。
            if manager.fileExists(atPath: location.path) {
                try manager.removeItem(at: location)
            }
        }
        try manager.createDirectory(at: location, withIntermediateDirectories: true)
        cacheDirectory = location
        return location
    }
}
