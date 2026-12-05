import Darwin
import Foundation

// 所有令牌由同一个桥接队列管理，用户目录中的操作只在授权闭包内执行。
final class MobileVaultSyncTransfers {
    static let maxChunkSize = 256 * 1_024

    private struct Write {
        let address: MobileVaultSyncAddress
        let rootIdentity: String
        let expected: MobileVaultSyncExpectation
        let url: URL
        var size: UInt64
    }

    private enum Lease {
        case read(URL, UInt64)
        case write(Write)

        var url: URL {
            switch self {
            case .read(let url, _): return url
            case .write(let write): return write.url
            }
        }
    }

    private let cacheRoot: URL?
    private var directory: URL?
    private var leases: [String: Lease] = [:]

    init(cacheRoot: URL? = nil) {
        self.cacheRoot = cacheRoot
    }

    func openRead(_ address: MobileVaultSyncAddress, files: MobileVaultSyncFiles,
                  expected: String?) throws -> (token: String, size: UInt64) {
        let token = UUID().uuidString
        let destination = try storageURL(token)
        let size = try files.snapshot(address.path, expected: expected, destination: destination)
        leases[token] = .read(destination, size)
        return (token, size)
    }

    func openWrite(_ address: MobileVaultSyncAddress, files: MobileVaultSyncFiles,
                   expected: MobileVaultSyncExpectation) throws -> String {
        if address.role == .vault, case .any = expected { throw MobileVaultSyncError.changed }
        try files.validateFilePath(address.path)
        let identity = try files.authorityIdentity()
        let token = UUID().uuidString
        let url = try storageURL(token)
        let descriptor = open(url.path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
        guard descriptor >= 0 else { throw MobileVaultFiles.posixError() }
        close(descriptor)
        leases[token] = .write(Write(address: address, rootIdentity: identity, expected: expected, url: url, size: 0))
        return token
    }

    func readChunk(_ token: String, offset: UInt64, length: Int) throws -> Data {
        guard case .read(let url, let size) = leases[token] else { throw MobileVaultSyncError.missing }
        guard (0...Self.maxChunkSize).contains(length), offset <= size,
              UInt64(length) <= size - offset else { throw MobileVaultSyncError.invalidRange }

        let file = try FileHandle(forReadingFrom: url)
        defer { try? file.close() }
        try file.seek(toOffset: offset)
        var bytes = Data()
        bytes.reserveCapacity(length)
        while bytes.count < length {
            guard let chunk = try file.read(upToCount: length - bytes.count), !chunk.isEmpty else {
                throw MobileVaultSyncError.changed
            }
            bytes.append(chunk)
        }
        return bytes
    }

    func writeChunk(_ token: String, offset: UInt64, data: Data) throws {
        guard case .write(var write) = leases[token] else { throw MobileVaultSyncError.missing }
        guard data.count <= Self.maxChunkSize, offset <= write.size,
              offset <= UInt64(Int64.max) - UInt64(data.count) else { throw MobileVaultSyncError.invalidRange }
        do {
            let file = try FileHandle(forWritingTo: write.url)
            defer { try? file.close() }
            // AES-GCM 的认证标签在流写完后回填，允许覆盖已写区间。
            try file.seek(toOffset: offset)
            try file.write(contentsOf: data)
            try file.close()
            write.size = max(write.size, offset + UInt64(data.count))
            leases[token] = .write(write)
        } catch {
            release(token)
            throw error
        }
    }

    func commit(_ token: String,
                authorized: (MobileVaultSyncAddress, (MobileVaultSyncFiles) throws -> Void) throws -> Void) throws {
        guard case .write(let write) = leases[token] else { throw MobileVaultSyncError.missing }
        defer { release(token) }
        try authorized(write.address) { files in
            guard try files.authorityIdentity() == write.rootIdentity else { throw MobileVaultSyncError.changed }
            try files.publish(write.address.path, source: write.url, size: write.size, expected: write.expected)
        }
    }

    func release(_ token: String) {
        guard let lease = leases.removeValue(forKey: token) else { return }
        try? FileManager.default.removeItem(at: lease.url)
    }

    func invalidate() {
        for token in Array(leases.keys) { release(token) }
    }

    private func storageURL(_ token: String) throws -> URL {
        let manager = FileManager.default
        let location: URL
        if let directory {
            location = directory
        } else {
            location = try cacheRoot ?? manager.url(for: .cachesDirectory, in: .userDomainMask,
                                                   appropriateFor: nil, create: true)
                .appendingPathComponent("MobileVaultSyncTransfers", isDirectory: true)
            // 启动后的首个传输清理上次运行遗留的私有文件。
            if manager.fileExists(atPath: location.path) {
                try manager.removeItem(at: location)
            }
        }
        try manager.createDirectory(at: location, withIntermediateDirectories: true)
        directory = location
        return location.appendingPathComponent(token, isDirectory: false)
    }
}
