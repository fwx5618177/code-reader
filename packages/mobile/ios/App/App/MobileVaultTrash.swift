import CoreFoundation
import Darwin
import Foundation

enum MobileVaultTrash {
    enum Kind: String {
        case file, directory

        init?(metadata: stat) {
            guard metadata.st_flags & UInt32(UF_HIDDEN) == 0 else { return nil }
            switch metadata.st_mode & mode_t(S_IFMT) {
            case mode_t(S_IFREG): self = .file
            case mode_t(S_IFDIR): self = .directory
            default: return nil
            }
        }
    }

    struct Item {
        let id: String
        let name: String
        let kind: Kind
        let originalPath: String?
        let deletedAt: Double
    }

    enum RestoreResult: Equatable {
        case restored(String), conflict, missing
    }

    struct Bucket {
        let id: String
        let trash: Int32
        let directory: Int32
        let payload: Int32
        let managed: Bool

        func cleanupIfEmpty() {
            // 含有原件或恢复副本的桶必须保留，即使发布过程中报错。
            if managed {
                guard unlinkat(directory, "item", AT_REMOVEDIR) == 0 else { return }
                _ = unlinkat(directory, "origin.json", 0)
            }
            _ = unlinkat(trash, id, AT_REMOVEDIR)
        }
    }

    struct Record {
        let item: Item
        let payload: Int32
        let storageName: String
        let metadata: stat
        let bucket: Bucket?

        var storageComponents: [String] {
            guard let bucket else { return [".trash", storageName] }
            return bucket.managed ? [".trash", bucket.id, "item", storageName] : [".trash", bucket.id, storageName]
        }
    }

    private enum Layout {
        case managed, legacy, flat(String)
    }

    private static let metadataLimit = 32 * 1_024

    static func openTrash(in root: Int32, create: Bool) throws -> Int32? {
        if create, mkdirat(root, ".trash", 0o700) != 0, errno != EEXIST { throw MobileVaultFiles.posixError() }
        guard let metadata = try MobileVaultFiles.itemMetadata(root, ".trash") else { return nil }
        guard metadata.st_mode & mode_t(S_IFMT) == mode_t(S_IFDIR),
              try MobileVaultFiles.hasDirectoryEntry(root, ".trash") else { throw MobileVaultError.trashUnavailable }
        return try openDirectory(root, ".trash")
    }

    static func withNewBucket<T>(root: Int32, originalPath: String, _ action: (Bucket) throws -> T) throws -> T {
        guard let trash = try openTrash(in: root, create: true) else { throw MobileVaultError.trashUnavailable }
        defer { close(trash) }
        let id = "cr-\(UUID().uuidString.lowercased())"
        guard mkdirat(trash, id, 0o700) == 0 else { throw MobileVaultFiles.posixError() }
        defer { _ = unlinkat(trash, id, AT_REMOVEDIR) }
        guard let directory = try openDirectory(trash, id) else { throw MobileVaultError.trashUnavailable }
        defer { close(directory) }
        guard mkdirat(directory, "item", 0o700) == 0,
              let payload = try openDirectory(directory, "item") else { throw MobileVaultError.trashUnavailable }
        defer { close(payload) }
        let bucket = Bucket(id: id, trash: trash, directory: directory, payload: payload, managed: true)
        defer { bucket.cleanupIfEmpty() }
        // 先持久化来源信息，再在同一文件系统内原子移入原件。只有元数据的桶不会出现在列表。
        try writeOrigin(originalPath, directory: directory)
        return try action(bucket)
    }

    static func validID(_ id: String) -> Bool { layout(id) != nil }

    static func withRecord<T>(_ id: String, trash: Int32, knownExact: Bool = false,
                              _ action: (Record) throws -> T) throws -> T? {
        guard let layout = layout(id), let metadata = try MobileVaultFiles.itemMetadata(trash, id),
              let kind = Kind(metadata: metadata),
              try knownExact || MobileVaultFiles.hasDirectoryEntry(trash, id) else { return nil }
        if case .flat(let name) = layout {
            guard kind == .file else { return nil }
            let item = Item(id: id, name: name, kind: .file, originalPath: nil, deletedAt: reasonableTime(metadata.st_ctimespec))
            return try action(Record(item: item, payload: trash, storageName: id, metadata: metadata, bucket: nil))
        }
        guard kind == .directory, let directory = try openDirectory(trash, id, knownExact: true) else { return nil }
        defer { close(directory) }
        if case .managed = layout {
            guard let origin = try readOrigin(directory),
                  let name = try MobileVaultFiles.components(origin.0).last,
                  let payload = try openDirectory(directory, "item") else { return nil }
            defer { close(payload) }
            guard let metadata = try MobileVaultFiles.itemMetadata(payload, name), let kind = Kind(metadata: metadata),
                  try MobileVaultFiles.hasDirectoryEntry(payload, name) else { return nil }
            let item = Item(id: id, name: name, kind: kind, originalPath: origin.0, deletedAt: origin.1)
            let bucket = Bucket(id: id, trash: trash, directory: directory, payload: payload, managed: true)
            return try action(Record(item: item, payload: payload, storageName: name, metadata: metadata, bucket: bucket))
        }
        let children = try MobileVaultFiles.directoryNames(directory)
        guard children.count == 1, let name = children.first, !MobileVaultFiles.hasDrivePrefix(name),
              let payload = try MobileVaultFiles.itemMetadata(directory, name), let kind = Kind(metadata: payload) else { return nil }
        let created = reasonableTime(metadata.st_birthtimespec)
        let item = Item(id: id, name: name, kind: kind, originalPath: nil,
                        deletedAt: created > 0 ? created : reasonableTime(metadata.st_mtimespec))
        let bucket = Bucket(id: id, trash: trash, directory: directory, payload: directory, managed: false)
        return try action(Record(item: item, payload: directory, storageName: name, metadata: payload, bucket: bucket))
    }

    private static func layout(_ id: String) -> Layout? {
        guard MobileVaultFiles.validName(id) else { return nil }
        if id.hasPrefix("cr-") {
            let value = String(id.dropFirst(3))
            guard let uuid = UUID(uuidString: value), value == uuid.uuidString.lowercased() else { return nil }
            return .managed
        }
        if let uuid = UUID(uuidString: id), id.lowercased() == uuid.uuidString.lowercased() { return .legacy }
        let prefix = String(decoding: id.utf8.prefix(36), as: UTF8.self)
        guard let uuid = UUID(uuidString: prefix), prefix.lowercased() == uuid.uuidString.lowercased(),
              id.utf8.dropFirst(36).first == 45 else { return nil }
        let name = String(decoding: id.utf8.dropFirst(37), as: UTF8.self)
        guard MobileVaultFiles.validName(name), !MobileVaultFiles.hasDrivePrefix(name) else { return nil }
        return .flat(name)
    }

    private static func openDirectory(_ parent: Int32, _ name: String, knownExact: Bool = false) throws -> Int32? {
        guard let value = try MobileVaultFiles.itemMetadata(parent, name), value.st_mode & mode_t(S_IFMT) == mode_t(S_IFDIR),
              try knownExact || MobileVaultFiles.hasDirectoryEntry(parent, name) else { return nil }
        let descriptor = openat(parent, name, MobileVaultFiles.directoryFlags)
        if descriptor >= 0 { return descriptor }
        let failure = MobileVaultFiles.posixError()
        if failure.code == .ENOENT || failure.code == .ENOTDIR || failure.code == .ELOOP { return nil }
        throw failure
    }

    private static func writeOrigin(_ path: String, directory: Int32) throws {
        let data = try JSONSerialization.data(withJSONObject: [
            "originalPath": path, "deletedAt": Int64(Date().timeIntervalSince1970 * 1_000)
        ])
        guard data.count <= metadataLimit else { throw MobileVaultError.invalidPath }
        let descriptor = openat(directory, "origin.json", O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
        guard descriptor >= 0 else { throw MobileVaultFiles.posixError() }
        let file = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
        try file.write(contentsOf: data)
        try file.synchronize()
    }

    private static func readOrigin(_ directory: Int32) throws -> (String, Double)? {
        guard let before = try MobileVaultFiles.itemMetadata(directory, "origin.json"), Kind(metadata: before) == .file,
              try MobileVaultFiles.hasDirectoryEntry(directory, "origin.json") else { return nil }
        let descriptor = openat(directory, "origin.json", O_RDONLY | O_NONBLOCK | O_NOFOLLOW | O_CLOEXEC)
        guard descriptor >= 0 else { return nil }
        let file = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
        var opened = stat()
        guard fstat(descriptor, &opened) == 0, MobileVaultFiles.sameFileVersion(before, opened),
              opened.st_size > 0, opened.st_size <= metadataLimit,
              let data = try? file.read(upToCount: metadataLimit + 1), data.count == opened.st_size,
              let current = try MobileVaultFiles.itemMetadata(directory, "origin.json"),
              MobileVaultFiles.sameFileVersion(opened, current),
              let value = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              Set(value.keys) == ["originalPath", "deletedAt"], let path = value["originalPath"] as? String,
              (try? MobileVaultFiles.components(path)) != nil,
              let number = value["deletedAt"] as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
              number.doubleValue.isFinite, (0...9_007_199_254_740_991).contains(number.doubleValue) else { return nil }
        return (path, number.doubleValue)
    }

    private static func reasonableTime(_ time: timespec) -> Double {
        let seconds = Double(time.tv_sec) + Double(time.tv_nsec) / 1_000_000_000
        return seconds >= 946_684_800 && seconds <= Date().timeIntervalSince1970 + 86_400 ? (seconds * 1_000).rounded(.down) : 0
    }
}

extension MobileVaultFiles {
    func listTrash() throws -> [MobileVaultTrash.Item] {
        try coordinated(trashURL, reading: .immediatelyAvailableMetadataOnly) { _ in
            guard let root = try openParent([]) else { throw MobileVaultError.folderUnavailable }
            defer { close(root) }
            guard let trash = try MobileVaultTrash.openTrash(in: root, create: false) else { return [] }
            defer { close(trash) }
            return try Self.directoryNames(trash).compactMap { id in
                try MobileVaultTrash.withRecord(id, trash: trash, knownExact: true) { $0.item }
            }.sorted { $0.deletedAt == $1.deletedAt ? $0.id < $1.id : $0.deletedAt > $1.deletedAt }
        }
    }

    func trashItem(_ path: String, kind: MobileVaultTrash.Kind, expected: String) throws -> RelocateResult {
        let components = try Self.components(path)
        guard let name = components.last, !expected.isEmpty,
              let root = try openParent([]) else { throw MobileVaultError.invalidPath }
        defer { close(root) }
        return try MobileVaultTrash.withNewBucket(root: root, originalPath: path) { bucket in
            let source = trashPathURL(components, directory: kind == .directory)
            let storagePath = ".trash/\(bucket.id)/item/\(name)"
            let destination = trashPathURL([".trash", bucket.id, "item", name], directory: kind == .directory)
            return try coordinateRelocation(source, to: destination) {
                guard let parent = try openParent(components.dropLast(), exact: true) else { return .conflict }
                defer { close(parent) }
                guard let before = try Self.itemMetadata(parent, name), MobileVaultTrash.Kind(metadata: before) == kind,
                      try Self.hasDirectoryEntry(parent, name),
                      try matchesTrashExpectation(kind, expected: expected, parent: parent, name: name, metadata: before) else {
                    return .conflict
                }
                return try moveTrashEntry(parent, name, to: bucket.payload, name, recoveryPath: storagePath, before: before) { moved in
                    guard try matchesTrashRecord(bucket.id, metadata: moved) else { return false }
                    return try matchesTrashExpectation(kind, expected: expected, parent: bucket.payload, name: name, metadata: moved)
                }
            }
        }
    }

    func restoreTrashItem(_ id: String, directory: String? = nil) throws -> MobileVaultTrash.RestoreResult {
        guard MobileVaultTrash.validID(id) else { throw MobileVaultError.invalidPath }
        let explicitParent = try directory.map { $0.isEmpty ? [] : try Self.components($0) }
        guard let root = try openParent([]) else { throw MobileVaultError.folderUnavailable }
        defer { close(root) }
        guard let trash = try MobileVaultTrash.openTrash(in: root, create: false) else { return .missing }
        defer { close(trash) }
        return try MobileVaultTrash.withRecord(id, trash: trash) { record in
            let parents: [String]
            if let explicitParent { parents = explicitParent }
            else if let original = record.item.originalPath { parents = Array(try Self.components(original).dropLast()) }
            else { throw MobileVaultError.trashDestinationRequired }
            let parts = parents + [record.item.name]
            let path = parts.joined(separator: "/")
            _ = try Self.components(path)
            guard let directory = try openParent(parents[...], exact: true) else { throw MobileVaultError.trashDestinationMissing }
            close(directory)
            let isDirectory = record.item.kind == .directory
            let from = trashPathURL(record.storageComponents, directory: isDirectory)
            let to = trashPathURL(parts, directory: isDirectory)
            let result = try coordinateRelocation(from, to: to) {
                guard let parent = try openParent(parents[...], exact: true) else { throw MobileVaultError.trashDestinationMissing }
                defer { close(parent) }
                guard let current = try Self.itemMetadata(record.payload, record.storageName),
                      Self.identity(current) == Self.identity(record.metadata),
                      MobileVaultTrash.Kind(metadata: current) == record.item.kind,
                      try matchesTrashRecord(id, metadata: current) else { return .conflict }
                return try moveTrashEntry(record.payload, record.storageName, to: parent, record.item.name,
                                          recoveryPath: path, before: current) { moved in
                    guard let visible = try openParent(parents[...], exact: true) else { return false }
                    defer { close(visible) }
                    guard let named = try Self.itemMetadata(visible, record.item.name),
                          Self.identity(moved) == Self.identity(named) else { return false }
                    return try Self.hasDirectoryEntry(visible, record.item.name)
                }
            }
            if result == .moved {
                record.bucket?.cleanupIfEmpty()
                return .restored(path)
            }
            return .conflict
        } ?? .missing
    }

    private var trashURL: URL { root.appendingPathComponent(".trash", isDirectory: true) }

    private func matchesTrashRecord(_ id: String, metadata: stat) throws -> Bool {
        guard let root = try openParent([]) else { return false }
        defer { close(root) }
        guard let trash = try MobileVaultTrash.openTrash(in: root, create: false) else { return false }
        defer { close(trash) }
        return try MobileVaultTrash.withRecord(id, trash: trash) { Self.identity($0.metadata) == Self.identity(metadata) } == true
    }

    private func trashPathURL(_ parts: [String], directory: Bool) -> URL {
        var target = root
        for (index, part) in parts.enumerated() {
            target.appendPathComponent(part, isDirectory: directory || index < parts.count - 1)
        }
        return target
    }

    private func matchesTrashExpectation(_ kind: MobileVaultTrash.Kind, expected: String, parent: Int32,
                                         name: String, metadata: stat) throws -> Bool {
        switch kind {
        case .directory: return Self.identity(metadata) == expected
        case .file: return try matchesRevision(expected, parent, name, metadata)
        }
    }

    private func moveTrashEntry(_ parent: Int32, _ name: String, to destination: Int32, _ target: String,
                                recoveryPath: String, before: stat, _ matches: (stat) throws -> Bool) throws -> RelocateResult {
        if try Self.itemMetadata(destination, target) != nil { return .conflict }
        guard renameatx_np(parent, name, destination, target, UInt32(RENAME_EXCL)) == 0 else {
            let failure = Self.posixError()
            if [.EEXIST, .ENOTEMPTY, .ENOENT].contains(failure.code) { return .conflict }
            throw failure
        }
        // 复核真实移走的 inode 和文件摘要。原位置已被抢占时，只保留双方并提示恢复路径。
        do {
            if let moved = try Self.itemMetadata(destination, target), Self.identity(moved) == Self.identity(before),
               MobileVaultTrash.Kind(metadata: moved) == MobileVaultTrash.Kind(metadata: before), try matches(moved) {
                return .moved
            }
        } catch {
            try Self.restoreRelocation(destination, target, to: parent, name, path: recoveryPath)
            throw error
        }
        try Self.restoreRelocation(destination, target, to: parent, name, path: recoveryPath)
        return .conflict
    }
}
