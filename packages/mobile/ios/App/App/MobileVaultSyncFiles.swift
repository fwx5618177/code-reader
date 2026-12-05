import CryptoKit
import Darwin
import Foundation

enum MobileVaultSyncRole: String {
    case vault
    case exchange
}

struct MobileVaultSyncAddress {
    let folderId: String
    let role: MobileVaultSyncRole
    let path: String
}

enum MobileVaultSyncExpectation {
    case any
    case missing
    case matching(String)
}

enum MobileVaultSyncError: LocalizedError {
    case changed
    case occupied
    case missing
    case invalidRange
    case nestedFolders
    case recovery(String, reason: String?)

    var code: String? {
        switch self {
        case .changed: return "SYNC_CHANGED"
        case .occupied: return "SYNC_OCCUPIED"
        case .missing: return "SYNC_MISSING"
        case .invalidRange, .nestedFolders: return nil
        case .recovery(_, let reason): return reason == nil ? "SYNC_CHANGED" : nil
        }
    }

    var errorDescription: String? {
        switch self {
        case .changed: return "同步文件或目录已发生变化。"
        case .occupied: return "同步路径已被同名或不同类型的项目占用。"
        case .missing: return "同步文件或传输令牌已不存在。"
        case .invalidRange: return "同步分块范围无效。"
        case .nestedFolders: return "同步目录和知识库目录不能相同或相互嵌套。"
        case .recovery(let path, let reason):
            return "\(reason ?? "同步文件在操作时发生变化。") 已保留恢复副本 \(path)。"
        }
    }
}

struct MobileVaultSyncFiles {
    struct Entry {
        let name: String
        let kind: String
        let stamp: String
        let size: UInt64
    }

    private struct Node {
        let name: String
        let metadata: stat

        var isDirectory: Bool { metadata.st_mode & mode_t(S_IFMT) == mode_t(S_IFDIR) }
        var isFile: Bool { metadata.st_mode & mode_t(S_IFMT) == mode_t(S_IFREG) }
        var isHidden: Bool { metadata.st_flags & UInt32(UF_HIDDEN) != 0 }

        var entry: Entry {
            let stamp = "\(metadata.st_dev):\(metadata.st_ino):\(metadata.st_size):" +
                "\(metadata.st_mtimespec.tv_sec):\(metadata.st_mtimespec.tv_nsec):" +
                "\(metadata.st_ctimespec.tv_sec):\(metadata.st_ctimespec.tv_nsec)"
            return Entry(name: name, kind: isDirectory ? "directory" : "file", stamp: stamp,
                         size: isDirectory ? 0 : UInt64(max(0, metadata.st_size)))
        }
    }

    private struct FileWitness {
        let metadata: stat
        let digest: SHA256.Digest
    }

    let root: URL
    var counterpart: URL? = nil
    private static let directoryFlags = O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW
    private var coordinator: MobileVaultFiles { MobileVaultFiles(root: root) }

    static func verifyDisjoint(_ vault: URL, _ exchange: URL) throws {
        let vaultIdentity = try Self(root: vault).rootIdentity()
        let exchangeIdentity = try Self(root: exchange).rootIdentity()
        let first = vault.resolvingSymlinksInPath().pathComponents
        let second = exchange.resolvingSymlinksInPath().pathComponents
        let sameDevice = vaultIdentity.split(separator: ":").first == exchangeIdentity.split(separator: ":").first
        let exactCase = !sameDevice || (try? vault.resourceValues(forKeys: [.volumeSupportsCaseSensitiveNamesKey])
            .volumeSupportsCaseSensitiveNames) == true
        let matchingPrefix = zip(first, second).allSatisfy {
            exactCase ? $0 == $1 : $0.caseInsensitiveCompare($1) == .orderedSame
        }
        guard vaultIdentity != exchangeIdentity, !matchingPrefix else { throw MobileVaultSyncError.nestedFolders }
    }

    func rootIdentity() throws -> String {
        let descriptor = try openRoot()
        defer { close(descriptor) }
        let metadata = try Self.metadata(descriptor)
        return "\(metadata.st_dev):\(metadata.st_ino)"
    }

    func authorityIdentity() throws -> String {
        let current = try rootIdentity()
        guard let counterpart else { return current }
        return try current + "|" + Self(root: counterpart).rootIdentity()
    }

    func validateFilePath(_ path: String) throws {
        _ = try components(path)
    }

    func list(_ path: String) throws -> [Entry] {
        let parts = try components(path, allowRoot: true)
        return try coordinator.coordinated(url(parts, directory: true), reading: .immediatelyAvailableMetadataOnly) { _ in
            guard let directory = try openDirectory(parts[...]) else { return [] }
            defer { close(directory) }
            return try MobileVaultFiles.directoryNames(directory).compactMap { name in
                if parts.isEmpty && MobileVaultFiles.hasDrivePrefix(name) { return nil }
                guard let item = try Self.node(directory, name, knownExact: true), !item.isHidden,
                      item.isDirectory || item.isFile else { return nil }
                return item.entry
            }.sorted { $0.name < $1.name }
        }
    }

    func stat(_ path: String) throws -> Entry? {
        let parts = try components(path, allowRoot: true)
        return try coordinator.coordinated(url(parts), reading: .immediatelyAvailableMetadataOnly) { _ in
            guard let name = parts.last else {
                let descriptor = try openRoot()
                defer { close(descriptor) }
                return Node(name: root.lastPathComponent, metadata: try Self.metadata(descriptor)).entry
            }
            guard let parent = try openDirectory(parts.dropLast()) else { return nil }
            defer { close(parent) }
            guard let item = try Self.node(parent, name), !item.isHidden,
                  item.isDirectory || item.isFile else { return nil }
            return item.entry
        }
    }

    func snapshot(_ path: String, expected: String?, destination: URL) throws -> UInt64 {
        let parts = try components(path)
        var created = false
        do {
            return try coordinator.coordinated(url(parts)) { _ in
                guard let parent = try openDirectory(parts.dropLast()) else { throw MobileVaultSyncError.missing }
                defer { close(parent) }
                guard let name = parts.last, let item = try Self.node(parent, name) else {
                    throw MobileVaultSyncError.missing
                }
                try Self.requireFile(item, exactly: name)
                if let expected, item.entry.stamp != expected { throw MobileVaultSyncError.changed }

                let descriptor = openat(parent, name, O_RDONLY | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK)
                guard descriptor >= 0 else { throw MobileVaultFiles.posixError() }
                let source = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
                guard MobileVaultFiles.sameFileVersion(item.metadata, try Self.metadata(descriptor)) else {
                    throw MobileVaultSyncError.changed
                }
                let outputDescriptor = open(destination.path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
                guard outputDescriptor >= 0 else { throw MobileVaultFiles.posixError() }
                created = true
                let output = FileHandle(fileDescriptor: outputDescriptor, closeOnDealloc: true)
                try MobileVaultFiles.copyBytes(source, to: output, size: item.metadata.st_size,
                                               incomplete: MobileVaultSyncError.changed)
                try output.close()
                guard let currentParent = try openDirectory(parts.dropLast()) else { throw MobileVaultSyncError.changed }
                defer { close(currentParent) }
                guard let current = try Self.node(currentParent, name),
                      current.name.utf8.elementsEqual(name.utf8),
                      current.entry.stamp == item.entry.stamp,
                      MobileVaultFiles.sameFileVersion(item.metadata, try Self.metadata(descriptor)) else {
                    throw MobileVaultSyncError.changed
                }
                return item.entry.size
            }
        } catch {
            if created { try? FileManager.default.removeItem(at: destination) }
            throw error
        }
    }

    func publish(_ path: String, source: URL, size: UInt64, expected: MobileVaultSyncExpectation) throws {
        let parts = try components(path)
        guard let name = parts.last, let length = Int64(exactly: size) else { throw MobileVaultSyncError.invalidRange }
        let input = try FileHandle(forReadingFrom: source)
        defer { try? input.close() }
        guard try Self.metadata(input.fileDescriptor).st_size == length else { throw MobileVaultSyncError.changed }
        try coordinator.coordinated(url(parts), writing: .forReplacing) { _ in
            let needsParents: Bool
            if case .matching = expected { needsParents = false } else { needsParents = true }
            guard let parent = try openDirectory(parts.dropLast(), create: needsParents) else {
                throw MobileVaultSyncError.changed
            }
            defer { close(parent) }
            let initial = try Self.checkDestination(parent, name, expected: expected)

            let temporary = ".code-reader-sync-\(UUID().uuidString).recovery"
            let descriptor = openat(parent, temporary, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC | O_NOFOLLOW, 0o600)
            guard descriptor >= 0 else { throw MobileVaultFiles.posixError() }
            var retainRecovery = false
            defer { if !retainRecovery { unlinkat(parent, temporary, 0) } }
            let output = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
            try MobileVaultFiles.copyBytes(input, to: output, size: length, incomplete: MobileVaultSyncError.changed)
            try output.synchronize()

            guard let checkedParent = try openDirectory(parts.dropLast()) else { throw MobileVaultSyncError.changed }
            defer { close(checkedParent) }
            let oldParent = try Self.metadata(parent)
            let newParent = try Self.metadata(checkedParent)
            guard oldParent.st_dev == newParent.st_dev, oldParent.st_ino == newParent.st_ino else {
                throw MobileVaultSyncError.changed
            }
            let current = try Self.checkDestination(parent, name, expected: expected)
            if case .any = expected, current?.entry.stamp != initial?.entry.stamp {
                throw MobileVaultSyncError.changed
            }
            guard let current else {
                try output.close()
                try Self.moveExclusive(parent, temporary, parent, name)
                return
            }
            guard fchmod(descriptor, current.metadata.st_mode & 0o777) == 0 else { throw MobileVaultFiles.posixError() }
            let incoming = try Self.metadata(descriptor)
            try output.close()
            let witness = try Self.witness(parent, name, metadata: current.metadata)
            let recoveryPath = (Array(parts.dropLast()) + [temporary]).joined(separator: "/")

            // 原子交换保留实际被换出的目录项，再核对其内容；单独校验后覆盖无法挡住未协调的写入。
            try Self.swap(parent, temporary, name)
            retainRecovery = true
            do {
                guard try Self.matchesMovedFile(parent, temporary, witness: witness),
                      try Self.movedFile(parent, name, matching: incoming) != nil else {
                    throw MobileVaultSyncError.changed
                }
                retainRecovery = false
            } catch {
                if Self.restoreSwap(parent, backup: temporary, name: name, incoming: incoming) {
                    throw error
                }
                throw Self.recoveryError(recoveryPath, cause: error)
            }
        }
    }

    func remove(_ path: String, role: MobileVaultSyncRole, expected: String?) throws {
        let parts = try components(path)
        guard let name = parts.last else { throw MobileVaultError.invalidPath }
        switch role {
        case .vault:
            guard expected != nil else { throw MobileVaultSyncError.changed }
        case .exchange:
            guard Self.isBlobRequest(parts) else { throw MobileVaultError.invalidPath }
        }
        try coordinator.coordinated(url(parts), writing: .forDeleting) { _ in
            guard let parent = try openDirectory(parts.dropLast()) else { return }
            defer { close(parent) }
            guard let item = try Self.node(parent, name) else { return }
            try Self.requireFile(item, exactly: name)
            if let expected, expected != item.entry.stamp { throw MobileVaultSyncError.changed }
            let witness: FileWitness
            do {
                witness = try Self.witness(parent, name, metadata: item.metadata)
            } catch let error as POSIXError where error.code == .ENOENT {
                return
            }
            if role == .exchange {
                let backup = ".code-reader-sync-\(UUID().uuidString).recovery"
                let recoveryPath = (Array(parts.dropLast()) + [backup]).joined(separator: "/")
                try Self.removeVerified(parent, name, to: parent, backup: backup, recoveryPath: recoveryPath,
                                        witness: witness, keep: false)
            } else {
                try trash(parent, name: name, path: path, witness: witness)
            }
        }
    }

    private func trash(_ parent: Int32, name: String, path: String, witness: FileWitness) throws {
        let root = try openRoot()
        defer { close(root) }
        do {
            try MobileVaultTrash.withNewBucket(root: root, originalPath: path) { bucket in
                try Self.removeVerified(parent, name, to: bucket.payload, backup: name,
                                        recoveryPath: ".trash/\(bucket.id)/item/\(name)", witness: witness, keep: true)
            }
        } catch MobileVaultError.trashUnavailable {
            throw MobileVaultSyncError.occupied
        }
    }

    private static func removeVerified(_ parent: Int32, _ name: String, to backupDirectory: Int32, backup: String,
                                       recoveryPath: String, witness: FileWitness, keep: Bool) throws {
        do {
            try moveExclusive(parent, name, backupDirectory, backup)
        } catch let error as POSIXError where error.code == .ENOENT {
            return
        }
        do {
            guard try matchesMovedFile(backupDirectory, backup, witness: witness) else {
                throw MobileVaultSyncError.changed
            }
            if !keep, unlinkat(backupDirectory, backup, 0) != 0 {
                throw MobileVaultFiles.posixError()
            }
        } catch let verificationError {
            // 只有原位置仍空时才放回。新出现的目录项和实际移走的文件都应保留。
            do {
                try moveExclusive(backupDirectory, backup, parent, name)
            } catch {
                throw recoveryError(recoveryPath, cause: verificationError)
            }
            throw verificationError
        }
    }

    private static func restoreSwap(_ parent: Int32, backup: String, name: String, incoming: stat) -> Bool {
        do {
            guard let current = try node(parent, name) else {
                try moveExclusive(parent, backup, parent, name)
                return true
            }
            if current.isFile, current.name.utf8.elementsEqual(name.utf8),
               sameIdentity(current.metadata, incoming) {
                // 回滚也交换目录项，保留发布后可能被外部继续改写的文件。
                try swap(parent, backup, name)
            }
        } catch {
            // 提供方拒绝恢复时，保留仍在暂存路径上的版本。
        }
        return false
    }

    private static func recoveryError(_ path: String, cause: Error) -> MobileVaultSyncError {
        let reason = (cause as? MobileVaultSyncError)?.code == "SYNC_CHANGED" ? nil : cause.localizedDescription
        return .recovery(path, reason: reason)
    }

    private static func sameIdentity(_ first: stat, _ second: stat) -> Bool {
        first.st_dev == second.st_dev && first.st_ino == second.st_ino
    }

    private static func witness(_ parent: Int32, _ name: String, metadata: stat) throws -> FileWitness {
        let descriptor = openat(parent, name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
        guard descriptor >= 0 else { throw MobileVaultFiles.posixError() }
        let file = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
        guard MobileVaultFiles.sameFileVersion(metadata, try Self.metadata(descriptor)) else {
            throw MobileVaultSyncError.changed
        }
        var digest = SHA256()
        var size = metadata.st_size
        while size > 0 {
            let count = Int(min(size, 256 * 1_024))
            let consumed = try autoreleasepool {
                guard let bytes = try file.read(upToCount: count), !bytes.isEmpty else {
                    throw MobileVaultSyncError.changed
                }
                digest.update(data: bytes)
                return bytes.count
            }
            size -= Int64(consumed)
        }
        guard MobileVaultFiles.sameFileVersion(metadata, try Self.metadata(descriptor)) else {
            throw MobileVaultSyncError.changed
        }
        return FileWitness(metadata: metadata, digest: digest.finalize())
    }

    private static func matchesMovedFile(_ parent: Int32, _ name: String, witness: FileWitness) throws -> Bool {
        // 改名会更新 ctime；用文件身份、长度、mtime 和内容摘要核对实际移走的版本。
        guard let moved = try movedFile(parent, name, matching: witness.metadata) else { return false }
        return try Self.witness(parent, name, metadata: moved.metadata).digest == witness.digest
    }

    private static func movedFile(_ parent: Int32, _ name: String, matching metadata: stat) throws -> Node? {
        guard let moved = try node(parent, name), moved.isFile, !moved.isHidden,
              moved.name.utf8.elementsEqual(name.utf8),
              sameIdentity(moved.metadata, metadata), moved.metadata.st_size == metadata.st_size,
              moved.metadata.st_mtimespec.tv_sec == metadata.st_mtimespec.tv_sec,
              moved.metadata.st_mtimespec.tv_nsec == metadata.st_mtimespec.tv_nsec else { return nil }
        return moved
    }

    private static func swap(_ parent: Int32, _ first: String, _ second: String) throws {
        guard renameatx_np(parent, first, parent, second, UInt32(RENAME_SWAP)) == 0 else {
            let error = MobileVaultFiles.posixError()
            if error.code == .ENOENT { throw MobileVaultSyncError.changed }
            throw error
        }
    }

    private func components(_ path: String, allowRoot: Bool = false) throws -> [String] {
        if path.isEmpty && allowRoot { return [] }
        let parts = path.utf8.split(separator: 47, omittingEmptySubsequences: false)
            .map { String(decoding: $0, as: UTF8.self) }
        guard let first = parts.first, !MobileVaultFiles.hasDrivePrefix(first),
              parts.allSatisfy(MobileVaultFiles.validName) else { throw MobileVaultError.invalidPath }
        return parts
    }

    private func url(_ parts: [String], directory: Bool = false) -> URL {
        var target = root
        for (index, part) in parts.enumerated() {
            target.appendPathComponent(part, isDirectory: directory || index < parts.count - 1)
        }
        return target
    }

    private func openRoot() throws -> Int32 {
        let descriptor = open(root.path, Self.directoryFlags)
        guard descriptor >= 0 else { throw MobileVaultFiles.posixError() }
        return descriptor
    }

    private func openDirectory(_ parts: ArraySlice<String>, create: Bool = false) throws -> Int32? {
        var directory = try openRoot()
        do {
            for part in parts {
                var item = try Self.node(directory, part)
                if item == nil, create {
                    if mkdirat(directory, part, 0o755) != 0, errno != EEXIST {
                        throw MobileVaultFiles.posixError()
                    }
                    item = try Self.node(directory, part)
                }
                guard let item else {
                    close(directory)
                    return nil
                }
                guard item.isDirectory, !item.isHidden, item.name.utf8.elementsEqual(part.utf8) else {
                    throw MobileVaultSyncError.occupied
                }
                let next = openat(directory, part, Self.directoryFlags)
                guard next >= 0 else { throw MobileVaultFiles.posixError() }
                close(directory)
                directory = next
            }
            return directory
        } catch {
            close(directory)
            throw error
        }
    }

    private static func metadata(_ descriptor: Int32) throws -> stat {
        var value = Darwin.stat()
        guard fstat(descriptor, &value) == 0 else { throw MobileVaultFiles.posixError() }
        return value
    }

    private static func node(_ parent: Int32, _ name: String, knownExact: Bool = false) throws -> Node? {
        var value = Darwin.stat()
        guard fstatat(parent, name, &value, AT_SYMLINK_NOFOLLOW) == 0 else {
            let error = MobileVaultFiles.posixError()
            if error.code == .ENOENT { return nil }
            throw error
        }
        let exact = knownExact ? name : try actualName(parent, name)
        return Node(name: exact, metadata: value)
    }

    private static func actualName(_ parent: Int32, _ name: String) throws -> String {
        // 读取目录项保存的名称，避免大小写不敏感卷把另一条路径当作目标。
        var attributes = attrlist()
        attributes.bitmapcount = UInt16(ATTR_BIT_MAP_COUNT)
        attributes.commonattr = UInt32(ATTR_CMN_NAME)
        var buffer = [UInt8](repeating: 0, count: Int(PATH_MAX))
        let result = buffer.withUnsafeMutableBytes {
            getattrlistat(parent, name, &attributes, $0.baseAddress, $0.count, UInt(FSOPT_NOFOLLOW))
        }
        if result == 0, let exact = buffer.withUnsafeBytes({ bytes -> String? in
            let offset = MemoryLayout<UInt32>.size
            let reference = bytes.loadUnaligned(fromByteOffset: offset, as: attrreference_t.self)
            let start = offset + Int(reference.attr_dataoffset)
            let end = start + Int(reference.attr_length) - 1
            guard start >= 0, end > start, end < bytes.count, bytes[end] == 0 else { return nil }
            return String(bytes: bytes[start..<end], encoding: .utf8)
        }) { return exact }

        // 某些文件提供方不提供名称属性，回退到同一个目录描述符枚举。
        let available = try MobileVaultFiles.directoryNames(parent, visibleOnly: false)
        if let exact = available.first(where: { $0.utf8.elementsEqual(name.utf8) }) { return exact }
        let matches = available.filter { $0.caseInsensitiveCompare(name) == .orderedSame }
        guard matches.count == 1, let exact = matches.first else { throw MobileVaultSyncError.changed }
        return exact
    }

    private static func requireFile(_ node: Node, exactly name: String) throws {
        guard node.isFile, !node.isHidden, node.name.utf8.elementsEqual(name.utf8) else {
            throw MobileVaultSyncError.occupied
        }
    }

    private static func checkDestination(_ parent: Int32, _ name: String,
                                         expected: MobileVaultSyncExpectation) throws -> Node? {
        let item = try node(parent, name)
        if let item { try requireFile(item, exactly: name) }
        switch expected {
        case .any: break
        case .missing:
            guard item == nil else { throw MobileVaultSyncError.occupied }
        case .matching(let stamp):
            guard item?.entry.stamp == stamp else { throw MobileVaultSyncError.changed }
        }
        return item
    }

    private static func moveExclusive(_ source: Int32, _ old: String, _ destination: Int32, _ new: String) throws {
        guard renameatx_np(source, old, destination, new, UInt32(RENAME_EXCL)) == 0 else {
            let error = MobileVaultFiles.posixError()
            if error.code == .EEXIST { throw MobileVaultSyncError.occupied }
            throw error
        }
    }

    private static func isBlobRequest(_ parts: [String]) -> Bool {
        guard parts.count == 4, parts[0] == "devices", parts[2] == "missing-blobs",
              let device = UUID(uuidString: parts[1]), device.uuidString.lowercased() == parts[1] else { return false }
        let hash = parts[3].utf8
        return hash.count == 64 && hash.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
    }
}
