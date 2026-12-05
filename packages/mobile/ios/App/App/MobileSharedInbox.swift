import Darwin
import Foundation

enum ShareInboxError: LocalizedError {
    case unavailable, invalid, empty, changed

    var errorDescription: String? {
        switch self {
        case .unavailable: return "无法访问分享收件箱。"
        case .invalid: return "分享条目或文件不受支持。"
        case .empty: return "没有可保存的分享内容。"
        case .changed: return "文件在复制期间发生变化，请重试。"
        }
    }
}

struct MobileSharedInbox {
    struct Attachment: Codable, Equatable {
        let id: String
        let name: String
        let size: Int64
        let mimeType: String?
    }

    enum ClipDestination: Codable, Equatable {
        enum Placement: String { case top, bottom }

        case new(directory: String?)
        case note(path: String, placement: Placement)
        case daily(placement: Placement)

        init(fields: [String: String]) throws {
            switch fields["kind"] {
            case "new":
                let directory = fields["directory"]
                guard fields.count == (directory == nil ? 1 : 2), directory.map(Self.validPath) ?? true else {
                    throw ShareInboxError.invalid
                }
                self = .new(directory: directory)
            case "note":
                guard fields.count == 3, let path = fields["path"], Self.validPath(path),
                      let dot = path.utf8.lastIndex(of: 46),
                      [".md", ".markdown", ".mdown", ".mkd"].contains(String(decoding: path.utf8[dot...], as: UTF8.self).lowercased()),
                      let placement = fields["placement"].flatMap(Placement.init(rawValue:)) else {
                    throw ShareInboxError.invalid
                }
                self = .note(path: path, placement: placement)
            case "daily":
                guard fields.count == 2, let placement = fields["placement"].flatMap(Placement.init(rawValue:)) else {
                    throw ShareInboxError.invalid
                }
                self = .daily(placement: placement)
            default: throw ShareInboxError.invalid
            }
        }

        var fields: [String: String] {
            switch self {
            case .new(let directory): return directory.map { ["kind": "new", "directory": $0] } ?? ["kind": "new"]
            case .note(let path, let placement): return ["kind": "note", "path": path, "placement": placement.rawValue]
            case .daily(let placement): return ["kind": "daily", "placement": placement.rawValue]
            }
        }

        init(from decoder: any Decoder) throws {
            try self.init(fields: decoder.singleValueContainer().decode([String: String].self))
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            try container.encode(fields)
        }

        static func == (left: Self, right: Self) -> Bool {
            let a = left.fields
            let b = right.fields
            return a.count == b.count && a.allSatisfy { key, value in b[key]?.utf8.elementsEqual(value.utf8) == true }
        }

        private static func validPath(_ path: String) -> Bool {
            let forbidden: Set<UInt16> = [34, 42, 58, 60, 62, 63, 92, 124]
            guard !path.isEmpty, path.utf16.count <= 2_048,
                  !path.utf16.contains(where: { $0 < 32 || (127...159).contains($0) || forbidden.contains($0) }) else { return false }
            // 按斜线字节分段，避免组合字符影响对实际文件路径的判断。
            return path.utf8.split(separator: 47, omittingEmptySubsequences: false).allSatisfy {
                !$0.isEmpty && $0.count <= 255 && $0.first != 46 && $0.last != 46 && $0.last != 32
            }
        }
    }

    struct Item: Codable, Equatable {
        let id: String
        let createdAt: Int64
        let title: String?
        private(set) var text: String?
        let url: String?
        let files: [Attachment]
        let origin: String?
        let durationMs: Int64?
        let clipMode: String?
        let clipDestination: ClipDestination?
        private(set) var textTruncated: Bool? = nil

        private enum CodingKeys: String, CodingKey {
            case id, createdAt, title, text, url, files, origin, durationMs, clipMode, clipDestination
        }

        func preview() -> Self {
            guard origin == "web-clipper", let text else { return self }
            var preview = ""
            var bytes = 0
            for (index, character) in text.enumerated() {
                bytes += character.utf8.count
                if index == 8_192 || bytes > 64 * 1_024 {
                    var item = self
                    item.text = preview
                    item.textTruncated = true
                    return item
                }
                preview.append(character)
            }
            return self
        }
    }

    static let group = "group.com.codereader.mobile"
    private static let manifest = "manifest.json"
    private static let manifestLimit = 16 * 1_024 * 1_024
    private static let directoryFlags = O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC
    private static let fileFlags = O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC
    let root: URL

    static func shared() throws -> Self {
        guard let container = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group) else {
            throw ShareInboxError.unavailable
        }
        return Self(root: container.appendingPathComponent("ShareInbox-v1", isDirectory: true))
    }

    func begin(id: String = UUID().uuidString.lowercased()) throws -> Draft {
        guard Self.validId(id) else { throw ShareInboxError.invalid }
        let inbox = try openInbox()
        // 每次尝试使用独立暂存名，保留稳定的公开 ID，重试无需等待旧暂存回收。
        let temporary = ".pending-\(Self.newId())"
        guard mkdirat(inbox.fileDescriptor, temporary, 0o700) == 0 else { throw Self.posixError() }
        do {
            let stage = try Self.openDirectory(inbox, temporary)
            guard flock(stage.fileDescriptor, LOCK_EX | LOCK_NB) == 0 else { throw Self.posixError() }
            return Draft(id: id, temporary: temporary, root: root, inbox: inbox, stage: stage)
        } catch {
            unlinkat(inbox.fileDescriptor, temporary, AT_REMOVEDIR)
            throw error
        }
    }

    func list(now: Date = Date()) throws -> [Item] {
        let inbox = try openInbox()
        let names = try FileManager.default.contentsOfDirectory(atPath: root.path)
        cleanStaging(names, in: inbox, olderThan: now.addingTimeInterval(-24 * 60 * 60))
        return names.compactMap { name -> Item? in
            guard Self.validId(name) else { return nil }
            return autoreleasepool { try? readItem(name, in: inbox).item.preview() }
        }.sorted { $0.createdAt == $1.createdAt ? $0.id < $1.id : $0.createdAt > $1.createdAt }
    }

    func item(_ id: String) throws -> Item? {
        guard Self.validId(id) else { throw ShareInboxError.invalid }
        let inbox = try openInbox()
        var metadata = stat()
        if fstatat(inbox.fileDescriptor, id, &metadata, AT_SYMLINK_NOFOLLOW) != 0 {
            if errno == ENOENT { return nil }
            throw Self.posixError()
        }
        return try readItem(id, in: inbox).item
    }

    func withFile<T>(id: String, fileId: String, _ action: (FileHandle, Int64) throws -> T) throws -> T {
        let inbox = try openInbox()
        let (item, folder) = try readItem(id, in: inbox)
        guard Self.validId(fileId), let file = item.files.first(where: { $0.id == fileId }) else {
            throw ShareInboxError.invalid
        }
        let (handle, before) = try Self.openFile(folder, fileId)
        guard before.st_size == file.size else { throw ShareInboxError.changed }
        return try action(handle, file.size)
    }

    func remove(_ id: String) throws {
        guard Self.validId(id) else { throw ShareInboxError.invalid }
        let inbox = try openInbox()
        var metadata = stat()
        if fstatat(inbox.fileDescriptor, id, &metadata, AT_SYMLINK_NOFOLLOW) != 0 {
            if errno == ENOENT { return }
            throw Self.posixError()
        }
        guard metadata.st_mode & mode_t(S_IFMT) == mode_t(S_IFDIR) else { throw ShareInboxError.invalid }
        let discarded = ".discarded-\(Self.newId())"
        // 一次改名把整个条目从列表移除，避免读到一半删除的条目。
        guard renameatx_np(inbox.fileDescriptor, id, inbox.fileDescriptor, discarded, UInt32(RENAME_EXCL)) == 0 else {
            if errno == ENOENT { return }
            throw Self.posixError()
        }
        try FileManager.default.removeItem(at: root.appendingPathComponent(discarded, isDirectory: true))
    }

    private func cleanStaging(_ names: [String], in inbox: FileHandle, olderThan expiration: Date) {
        // 扩展进程可在复制期间被系统结束。只清理已过期且未锁定的隐藏暂存，限制单次回收数量。
        var cleaned = 0
        for name in names {
            guard cleaned < 16 else { break }
            let prefix = name.hasPrefix(".pending-") ? ".pending-" : ".discarded-"
            guard name.hasPrefix(prefix), Self.validId(String(name.dropFirst(prefix.count))),
                  let stage = try? Self.openDirectory(inbox, name), flock(stage.fileDescriptor, LOCK_EX | LOCK_NB) == 0 else { continue }
            var opened = stat()
            var linked = stat()
            guard fstat(stage.fileDescriptor, &opened) == 0,
                  Double(max(opened.st_mtimespec.tv_sec, opened.st_ctimespec.tv_sec)) < expiration.timeIntervalSince1970,
                  fstatat(inbox.fileDescriptor, name, &linked, AT_SYMLINK_NOFOLLOW) == 0,
                  opened.st_dev == linked.st_dev, opened.st_ino == linked.st_ino else { continue }
            withExtendedLifetime(stage) {
                try? FileManager.default.removeItem(at: root.appendingPathComponent(name, isDirectory: true))
            }
            cleaned += 1
        }
    }

    private func openInbox() throws -> FileHandle {
        try root.withUnsafeFileSystemRepresentation { path in
            guard let path else { throw ShareInboxError.unavailable }
            if mkdir(path, 0o700) != 0, errno != EEXIST { throw Self.posixError() }
            let descriptor = open(path, Self.directoryFlags)
            guard descriptor >= 0 else { throw Self.posixError() }
            return FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
        }
    }

    private func readItem(_ id: String, in inbox: FileHandle) throws -> (item: Item, folder: FileHandle) {
        guard Self.validId(id) else { throw ShareInboxError.invalid }
        let folder = try Self.openDirectory(inbox, id)
        let (manifest, metadata) = try Self.openFile(folder, Self.manifest)
        guard metadata.st_size > 0, metadata.st_size <= Self.manifestLimit,
              let data = try manifest.read(upToCount: Self.manifestLimit + 1), data.count == Int(metadata.st_size) else {
            throw ShareInboxError.invalid
        }
        let item = try JSONDecoder().decode(Item.self, from: data)
        guard item.id == id, item.createdAt > 0, item.createdAt <= 9_007_199_254_740_991,
              Self.hasContent(item), Set(item.files.map(\.id)).count == item.files.count,
              Self.validOrigin(item) else {
            throw ShareInboxError.invalid
        }
        for file in item.files {
            var found = stat()
            guard Self.validId(file.id), Self.validName(file.name), file.size >= 0, file.size <= 9_007_199_254_740_991,
                  fstatat(folder.fileDescriptor, file.id, &found, AT_SYMLINK_NOFOLLOW) == 0,
                  Self.regular(found), found.st_size == file.size else { throw ShareInboxError.invalid }
        }
        return (item, folder)
    }

    private static func newId() -> String { UUID().uuidString.lowercased() }

    private static func validId(_ id: String) -> Bool { UUID(uuidString: id)?.uuidString.lowercased() == id }

    static func validName(_ name: String) -> Bool {
        let bytes = name.utf8
        return !bytes.isEmpty && bytes.count <= 255 && bytes.first != 46 &&
            bytes.allSatisfy { $0 >= 32 && $0 != 127 && $0 != 47 && $0 != 92 && $0 != 58 }
    }

    private static func hasContent(_ item: Item) -> Bool {
        !item.files.isEmpty || item.text?.isEmpty == false || item.url?.isEmpty == false
    }

    private static func validOrigin(_ item: Item) -> Bool {
        if item.origin == "web-clipper" {
            guard item.durationMs == nil, item.files.isEmpty, item.title?.isEmpty == false,
                  item.url?.isEmpty == false, let mode = item.clipMode else { return false }
            switch mode {
            case "link": return item.text?.isEmpty != true
            case "article", "selection": return item.text?.isEmpty == false
            default: return false
            }
        }
        guard item.clipMode == nil, item.clipDestination == nil else { return false }
        guard let origin = item.origin else { return item.durationMs == nil }
        guard origin == "recording", item.files.count == 1 else { return false }
        guard let duration = item.durationMs else { return true }
        return duration > 0 && duration <= 9_007_199_254_740_991
    }

    private static func regular(_ file: stat) -> Bool { file.st_mode & mode_t(S_IFMT) == mode_t(S_IFREG) }

    private static func openDirectory(_ parent: FileHandle, _ name: String) throws -> FileHandle {
        let descriptor = openat(parent.fileDescriptor, name, directoryFlags)
        guard descriptor >= 0 else { throw posixError() }
        return FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
    }

    private static func openFile(_ parent: FileHandle, _ name: String) throws -> (FileHandle, stat) {
        try adoptFile(openat(parent.fileDescriptor, name, fileFlags))
    }

    private static func adoptFile(_ descriptor: Int32) throws -> (FileHandle, stat) {
        guard descriptor >= 0 else { throw posixError() }
        let handle = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
        var metadata = stat()
        guard fstat(descriptor, &metadata) == 0 else { throw posixError() }
        guard regular(metadata), metadata.st_size >= 0 else { throw ShareInboxError.invalid }
        return (handle, metadata)
    }

    private static func posixError() -> POSIXError { POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO) }

    // 仅在提供方回调有效期间读取；使用固定大小缓冲区，不把附件完整载入扩展内存。
    private static func copy(_ url: URL, into output: FileHandle) throws -> Int64 {
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        let coordinator = NSFileCoordinator(filePresenter: nil)
        var coordinationError: NSError?
        var outcome: Result<Int64, Error>?
        coordinator.coordinate(readingItemAt: url, options: [], error: &coordinationError) { resolved in
            outcome = Result {
                try resolved.withUnsafeFileSystemRepresentation { path in
                    guard let path else { throw ShareInboxError.invalid }
                    let (source, before) = try adoptFile(open(path, fileFlags))
                    var remaining = before.st_size
                    while remaining > 0 {
                        let count = Int(min(remaining, 256 * 1_024))
                        let copied = try autoreleasepool {
                            guard let piece = try source.read(upToCount: count), !piece.isEmpty else {
                                throw ShareInboxError.changed
                            }
                            try output.write(contentsOf: piece)
                            return piece.count
                        }
                        remaining -= Int64(copied)
                    }
                    var after = stat()
                    var named = stat()
                    guard fstat(source.fileDescriptor, &after) == 0, lstat(path, &named) == 0,
                          sameVersion(before, after), sameVersion(before, named) else { throw ShareInboxError.changed }
                    return before.st_size
                }
            }
        }
        if let coordinationError { throw coordinationError }
        guard let outcome else { throw ShareInboxError.unavailable }
        return try outcome.get()
    }

    private static func sameVersion(_ a: stat, _ b: stat) -> Bool {
        a.st_dev == b.st_dev && a.st_ino == b.st_ino && a.st_size == b.st_size &&
            a.st_mtimespec.tv_sec == b.st_mtimespec.tv_sec && a.st_mtimespec.tv_nsec == b.st_mtimespec.tv_nsec &&
            a.st_ctimespec.tv_sec == b.st_ctimespec.tv_sec && a.st_ctimespec.tv_nsec == b.st_ctimespec.tv_nsec
    }

    final class Draft: @unchecked Sendable {
        private let id: String
        private let temporary: String
        private let root: URL
        private let inbox: FileHandle
        private let stage: FileHandle
        private let lock = NSLock()
        private var attachments: [Attachment] = []
        private var published = false

        fileprivate init(id: String, temporary: String, root: URL, inbox: FileHandle, stage: FileHandle) {
            self.id = id
            self.temporary = temporary
            self.root = root
            self.inbox = inbox
            self.stage = stage
        }

        deinit {
            if !published { try? FileManager.default.removeItem(at: root.appendingPathComponent(temporary)) }
        }

        func addFile(from source: URL, name: String, mimeType: String?) throws -> Attachment {
            lock.lock()
            defer { lock.unlock() }
            guard !published, source.isFileURL, MobileSharedInbox.validName(name) else { throw ShareInboxError.invalid }
            let fileId = MobileSharedInbox.newId()
            let output = try createFile(fileId)
            do {
                let size = try MobileSharedInbox.copy(source, into: output)
                try output.synchronize()
                try output.close()
                let attachment = Attachment(id: fileId, name: name, size: size, mimeType: mimeType)
                attachments.append(attachment)
                return attachment
            } catch {
                unlinkat(stage.fileDescriptor, fileId, 0)
                throw error
            }
        }

        func publish(title: String?, text: String?, url: String?, createdAt: Int64? = nil,
                     origin: String? = nil, durationMs: Int64? = nil, clipMode: String? = nil, clipDestination: ClipDestination? = nil) throws -> Item {
            lock.lock()
            defer { lock.unlock() }
            guard !published else { throw ShareInboxError.invalid }
            let item = Item(id: id, createdAt: createdAt ?? Int64(Date().timeIntervalSince1970 * 1_000),
                            title: title, text: text, url: url, files: attachments, origin: origin, durationMs: durationMs,
                            clipMode: clipMode, clipDestination: clipDestination)
            guard MobileSharedInbox.hasContent(item) else { throw ShareInboxError.empty }
            guard MobileSharedInbox.validOrigin(item), item.createdAt > 0, item.createdAt <= 9_007_199_254_740_991 else {
                throw ShareInboxError.invalid
            }
            let data = try JSONEncoder().encode(item)
            guard data.count <= MobileSharedInbox.manifestLimit else { throw ShareInboxError.invalid }
            let output = try createFile(MobileSharedInbox.manifest)
            try output.write(contentsOf: data)
            try output.synchronize()
            try output.close()
            guard fsync(stage.fileDescriptor) == 0,
                  renameatx_np(inbox.fileDescriptor, temporary, inbox.fileDescriptor, id, UInt32(RENAME_EXCL)) == 0 else {
                throw MobileSharedInbox.posixError()
            }
            published = true
            // 改名已提交，主动刷新根目录；刷新失败也不能让调用方重复保存同一份分享。
            _ = fsync(inbox.fileDescriptor)
            return item
        }

        private func createFile(_ name: String) throws -> FileHandle {
            let descriptor = openat(stage.fileDescriptor, name, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
            guard descriptor >= 0 else { throw MobileSharedInbox.posixError() }
            return FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
        }
    }
}
