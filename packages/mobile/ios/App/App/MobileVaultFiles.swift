import CryptoKit
import Darwin
import Foundation

enum MobileVaultError: LocalizedError {
    case folderChanged
    case folderUnavailable
    case invalidPath
    case missingFile
    case missingParent
    case invalidUTF8
    case obsidianDailyNotesTooLarge
    case obsidianBookmarksTooLarge
    case obsidianAppearanceTooLarge
    case obsidianProfilesAmbiguous
    case coordinationFailed
    case revisionChanged
    case attachmentChanged
    case attachmentUnavailable
    case invalidAttachmentRange
    case shareConflict
    case directoryOccupied
    case missingDirectory
    case trashUnavailable
    case trashDestinationRequired
    case trashDestinationMissing
    case relocationInterrupted(String)

    var errorDescription: String? {
        switch self {
        case .folderChanged: return "知识库文件夹已切换，请重新打开文件。"
        case .folderUnavailable: return "无法访问知识库文件夹，请重新选择。"
        case .invalidPath: return "文件路径不受支持。"
        case .missingFile: return "文件已不存在。"
        case .missingParent: return "文件所在的目录已不存在。"
        case .invalidUTF8: return "文件不是有效的 UTF-8 文本。"
        case .obsidianDailyNotesTooLarge: return "Obsidian 日记设置文件超过 64 KiB。"
        case .obsidianBookmarksTooLarge: return "Obsidian 书签文件超过 4 MiB。"
        case .obsidianAppearanceTooLarge: return "Obsidian 外观设置文件超过 64 KiB。"
        case .obsidianProfilesAmbiguous: return "找到多个 Obsidian 配置目录。请保留标准 .obsidian，或在副本中只保留要导入的配置目录。"
        case .coordinationFailed: return "文件提供方未能协调本次访问。"
        case .revisionChanged: return "读取修订号期间文件已变化，请重试。"
        case .attachmentChanged: return "附件在复制时发生变化，请重新打开。"
        case .attachmentUnavailable: return "附件缓存已失效，请重新打开。"
        case .invalidAttachmentRange: return "附件读取范围无效。"
        case .shareConflict: return "目标位置已有同名文件，且与待导入内容不同。"
        case .directoryOccupied: return "已有同名文件或不可用目录。"
        case .missingDirectory: return "文件夹已不存在。"
        case .trashUnavailable: return "无法安全访问知识库回收站。"
        case .trashDestinationRequired: return "旧回收条目没有原位置，请选择恢复到哪个文件夹。"
        case .trashDestinationMissing: return "目标文件夹已不存在，请选择现有文件夹恢复。"
        case .relocationInterrupted(let target): return "移动期间文件发生变化，请检查原位置和「\(target)」。"
        }
    }
}

struct MobileVaultFiles {
    struct FileInfo {
        let path: String
        let modified: Double
        let size: Int
        let created: Double?
    }

    struct Listing {
        let files: [FileInfo]
        let folders: [String]
    }

    struct Snapshot {
        let content: String
        let revision: String
    }

    enum WriteResult {
        case saved(String)
        case conflict(Snapshot?)
    }

    enum RelocateResult: String {
        case moved, conflict
    }

    private struct FileLocation {
        let directories: ArraySlice<String>
        let name: String
        let url: URL
        let fileExtension: String
    }

    private struct DirectoryLocation {
        let components: [String]
        let name: String
        let url: URL

        var parents: ArraySlice<String> { components.dropLast() }
    }

    private enum ObsidianConfig {
        case dailyNotes, bookmarks, appearance

        var readPolicy: (name: String, limit: Int, missing: String?, tooLarge: MobileVaultError) {
            switch self {
            case .dailyNotes: return ("daily-notes.json", 64 * 1_024, "{}", .obsidianDailyNotesTooLarge)
            case .bookmarks: return ("bookmarks.json", 4 * 1_024 * 1_024, nil, .obsidianBookmarksTooLarge)
            case .appearance: return ("appearance.json", 64 * 1_024, nil, .obsidianAppearanceTooLarge)
            }
        }
    }

    let root: URL

    private static let textExtensions: Set<String> = ["md", "markdown", "mdown", "mkd", "txt", "text", "tex", "latex", "ltx", "canvas", "base"]
    private static let attachmentExtensions: Set<String> = [
        "png", "jpg", "jpeg", "gif", "webp", "bmp", "svg", "avif",
        "mp4", "m4v", "mov", "webm", "mkv", "ogv",
        "mp3", "m4a", "aac", "wav", "ogg", "oga", "opus", "flac", "mpeg", "mpga",
        "pdf", "epub"
    ]
    private static let listedExtensions = textExtensions.union(attachmentExtensions)
    private static let copyBufferSize: Int64 = 256 * 1_024
    static let directoryFlags = O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC

    func verifyFolder() throws {
        try coordinated(root, Self.verifyDirectory)
    }

    func list() throws -> Listing {
        try coordinated(root) { folder in
            try Self.verifyDirectory(folder)
            let keys: Set<URLResourceKey> = [.isDirectoryKey, .isRegularFileKey, .isHiddenKey, .isSymbolicLinkKey,
                                              .contentModificationDateKey, .creationDateKey, .fileSizeKey]
            var enumerationError: Error?
            guard let entries = FileManager.default.enumerator(
                at: folder,
                includingPropertiesForKeys: Array(keys),
                options: [.skipsHiddenFiles],
                errorHandler: { _, error in enumerationError = error; return false }
            ) else {
                throw MobileVaultError.folderUnavailable
            }

            var files: [FileInfo] = []
            var folders: [String] = []
            for case let item as URL in entries {
                // 枚举路径可能包含文件系统改写的根路径，例如 /private/var；用枚举层级取相对路径。
                let components = item.pathComponents.suffix(entries.level)
                let values = try item.resourceValues(forKeys: keys)
                guard let first = components.first, let name = components.last,
                      Self.validName(name), !Self.hasDrivePrefix(first),
                      values.isSymbolicLink != true, values.isHidden != true else {
                    if values.isDirectory == true { entries.skipDescendants() }
                    continue
                }
                let path = components.joined(separator: "/")
                if values.isDirectory == true {
                    folders.append(path)
                    continue
                }
                guard values.isRegularFile == true, let fileExtension = Self.fileExtension(name),
                      Self.listedExtensions.contains(fileExtension),
                      let modified = values.contentModificationDate, let size = values.fileSize else { continue }
                files.append(FileInfo(path: path,
                                      modified: modified.timeIntervalSince1970 * 1_000,
                                      size: size,
                                      created: values.creationDate.map { $0.timeIntervalSince1970 * 1_000 }))
            }
            if let enumerationError { throw enumerationError }
            return Listing(files: files.sorted { $0.path < $1.path }, folders: folders.sorted())
        }
    }

    func createDirectory(_ path: String) throws {
        let components = try Self.components(path)
        guard let name = components.last else { throw MobileVaultError.invalidPath }
        try coordinated(root, writing: []) { _ in
            guard let parent = try openParent(components.dropLast()) else { throw MobileVaultError.missingParent }
            defer { close(parent) }
            if mkdirat(parent, name, 0o755) == 0 { return }
            let error = Self.posixError()
            guard error.code == .EEXIST else { throw error }
            guard let existing = try Self.itemMetadata(parent, name),
                  existing.st_mode & mode_t(S_IFMT) == mode_t(S_IFDIR),
                  existing.st_flags & UInt32(UF_HIDDEN) == 0,
                  try Self.hasDirectoryEntry(parent, name) else { throw MobileVaultError.directoryOccupied }
        }
    }

    func directoryIdentity(_ path: String) throws -> String {
        let location = try directoryLocation(path)
        return try coordinated(location.url) { _ in
            guard let parent = try openParent(location.parents, exact: true) else { throw MobileVaultError.missingDirectory }
            defer { close(parent) }
            guard let directory = try Self.openDirectory(parent, location.name, exact: true) else {
                throw MobileVaultError.missingDirectory
            }
            defer { close(directory.descriptor) }
            let identity = Self.identity(directory.metadata)
            guard try matchesDirectory(location, identity: identity) else { throw MobileVaultError.missingDirectory }
            return identity
        }
    }

    func relocateDirectory(_ path: String, target: String, expectedIdentity: String) throws -> RelocateResult {
        let original = try directoryLocation(path)
        let destination = try directoryLocation(target)
        let sameName = original.name.utf8.elementsEqual(destination.name.utf8)
        let sameParent = original.parents.elementsEqual(destination.parents) { $0.utf8.elementsEqual($1.utf8) }
        guard sameParent || sameName,
              !destination.parents.starts(with: original.components, by: { $0.utf8.elementsEqual($1.utf8) }) else {
            throw MobileVaultError.invalidPath
        }
        if sameParent && sameName { return .conflict }
        return try coordinateRelocation(original.url, to: destination.url) {
            try moveDirectory(original, to: destination, targetPath: target, expectedIdentity: expectedIdentity)
        }
    }

    private func moveDirectory(_ original: DirectoryLocation, to destination: DirectoryLocation, targetPath: String,
                               expectedIdentity: String) throws -> RelocateResult {
        guard let parent = try openParent(original.parents, exact: true) else { return .conflict }
        defer { close(parent) }
        guard let before = try Self.itemMetadata(parent, original.name), Self.identity(before) == expectedIdentity,
              let directory = try Self.openDirectory(parent, original.name, exact: true) else { return .conflict }
        defer { close(directory.descriptor) }
        guard Self.identity(directory.metadata) == expectedIdentity else { return .conflict }
        guard let targetParent = try openParent(destination.parents, exact: true) else { throw MobileVaultError.missingParent }
        defer { close(targetParent) }
        if try Self.itemMetadata(targetParent, destination.name) != nil { return .conflict }
        guard renameatx_np(parent, original.name, targetParent, destination.name, UInt32(RENAME_EXCL)) == 0 else {
            let error = Self.posixError()
            if error.code == .EEXIST || error.code == .ENOENT || error.code == .ENOTEMPTY { return .conflict }
            throw error
        }

        // 文件提供方协调之外的替换仍可能抢先；仅在确认实际发布的目录身份后报告成功。
        guard let published = try Self.itemMetadata(targetParent, destination.name) else {
            throw MobileVaultError.relocationInterrupted(targetPath)
        }
        let publishedIdentity = Self.identity(published)
        if publishedIdentity == expectedIdentity, (try? matchesDirectory(destination, identity: expectedIdentity)) == true {
            return .moved
        }
        // 原位置被外部占用时保留两边，并交由调用方提示检查。
        guard let current = try Self.itemMetadata(targetParent, destination.name), Self.identity(current) == publishedIdentity else {
            throw MobileVaultError.relocationInterrupted(targetPath)
        }
        try Self.restoreRelocation(targetParent, destination.name, to: parent, original.name, path: targetPath)
        return .conflict
    }

    private func matchesDirectory(_ location: DirectoryLocation, identity: String) throws -> Bool {
        guard let parent = try openParent(location.parents, exact: true) else { return false }
        defer { close(parent) }
        guard let current = try Self.itemMetadata(parent, location.name), Self.isVisibleDirectory(current),
              Self.identity(current) == identity else { return false }
        return try Self.hasDirectoryEntry(parent, location.name)
    }

    static func identity(_ metadata: stat) -> String {
        // 子项变化和目录改名会改变时间戳；出生信息与代数用于区分被回收再分配的 inode。
        let birth = metadata.st_birthtimespec
        return "\(metadata.st_dev):\(metadata.st_ino):\(birth.tv_sec):\(birth.tv_nsec):\(metadata.st_gen)"
    }

    func relocate(_ path: String, target: String, expectedRevision: String? = nil) throws -> RelocateResult {
        let original = try fileLocation(path, allowing: Self.listedExtensions)
        let destination = try fileLocation(target, allowing: Self.listedExtensions)
        let sameName = original.name.utf8.elementsEqual(destination.name.utf8)
        let sameDirectory = original.directories.elementsEqual(destination.directories) {
            $0.utf8.elementsEqual($1.utf8)
        }
        guard Self.extensionSpelling(original.name) == Self.extensionSpelling(destination.name),
              sameDirectory || sameName else { throw MobileVaultError.invalidPath }
        if sameDirectory && sameName { return .conflict }

        return try coordinateRelocation(original.url, to: destination.url) {
            try relocateFile(original, to: destination, targetPath: target, expectedRevision: expectedRevision)
        }
    }

    func coordinateRelocation(_ original: URL, to destination: URL,
                                      _ move: () throws -> RelocateResult) throws -> RelocateResult {
        let coordinator = NSFileCoordinator(filePresenter: nil)
        var coordinationError: NSError?
        var outcome: Result<RelocateResult, Error>?
        coordinator.coordinate(writingItemAt: original, options: .forMoving,
                               writingItemAt: destination, options: [], error: &coordinationError) { from, to in
            outcome = Result {
                guard from.standardizedFileURL.path == original.standardizedFileURL.path,
                      to.standardizedFileURL.path == destination.standardizedFileURL.path else { return .conflict }
                let result = try move()
                if result == .moved { coordinator.item(at: from, didMoveTo: to) }
                return result
            }
        }
        if let error = coordinationError {
            if error.domain == NSCocoaErrorDomain,
               [CocoaError.fileNoSuchFile.rawValue, CocoaError.fileReadNoSuchFile.rawValue].contains(error.code) {
                return .conflict
            }
            throw error
        }
        guard let outcome else { throw MobileVaultError.coordinationFailed }
        return try outcome.get()
    }

    private func relocateFile(_ original: FileLocation, to destination: FileLocation, targetPath: String,
                              expectedRevision: String?) throws -> RelocateResult {
        guard let parent = try openParent(original.directories) else { return .conflict }
        defer { close(parent) }
        guard let before = try Self.itemMetadata(parent, original.name),
              try Self.hasDirectoryEntry(parent, original.name) else { return .conflict }
        guard Self.isVisibleFile(before) else { throw MobileVaultError.invalidPath }
        guard let targetParent = try openParent(destination.directories) else { throw MobileVaultError.missingParent }
        defer { close(targetParent) }
        if try Self.itemMetadata(targetParent, destination.name) != nil { return .conflict }
        guard try matchesRevision(expectedRevision, parent, original.name, before) else { return .conflict }
        guard renameatx_np(parent, original.name, targetParent, destination.name, UInt32(RENAME_EXCL)) == 0 else {
            let error = Self.posixError()
            if error.code == .EEXIST || error.code == .ENOENT { return .conflict }
            throw error
        }

        // 协调之外仍可能有写入；复核实际移动的文件，冲突时只恢复到尚未被占用的原位置。
        do {
            if let moved = try Self.itemMetadata(targetParent, destination.name), Self.isVisibleFile(moved),
               moved.st_dev == before.st_dev, moved.st_ino == before.st_ino,
               try matchesRevision(expectedRevision, targetParent, destination.name, moved) {
                return .moved
            }
        } catch {
            try Self.restoreRelocation(targetParent, destination.name, to: parent, original.name, path: targetPath)
            throw error
        }
        try Self.restoreRelocation(targetParent, destination.name, to: parent, original.name, path: targetPath)
        return .conflict
    }

    static func restoreRelocation(_ from: Int32, _ target: String, to parent: Int32, _ original: String,
                                          path: String) throws {
        guard renameatx_np(from, target, parent, original, UInt32(RENAME_EXCL)) == 0 else {
            throw MobileVaultError.relocationInterrupted(path)
        }
    }

    func matchesRevision(_ expected: String?, _ parent: Int32, _ name: String, _ before: stat) throws -> Bool {
        guard let expected else { return true }
        return try streamedRevision(parent, name, before) == expected
    }

    private func streamedRevision(_ parent: Int32, _ name: String, _ before: stat) throws -> String? {
        guard let (file, opened) = try openFile(parent, name), Self.sameFileVersion(before, opened) else { return nil }
        guard let digest = try Self.streamedDigest(file, size: opened.st_size) else { return nil }
        var latest = stat()
        guard fstat(file.fileDescriptor, &latest) == 0 else { throw Self.posixError() }
        guard Self.sameFileVersion(opened, latest), let named = try Self.itemMetadata(parent, name),
              Self.sameFileVersion(opened, named) else { return nil }
        return digest
    }

    private static func streamedDigest(_ file: FileHandle, size: Int64) throws -> String? {
        var digest = SHA256()
        var remaining = size
        while remaining > 0 {
            let count = Int(min(remaining, copyBufferSize))
            let bytesRead = try autoreleasepool {
                let bytes = try file.read(upToCount: count) ?? Data()
                digest.update(data: bytes)
                return bytes.count
            }
            if bytesRead == 0 { return nil }
            remaining -= Int64(bytesRead)
        }
        return hexadecimal(digest.finalize())
    }

    static func itemMetadata(_ parent: Int32, _ name: String) throws -> stat? {
        var metadata = stat()
        if fstatat(parent, name, &metadata, AT_SYMLINK_NOFOLLOW) == 0 { return metadata }
        let error = Self.posixError()
        if error.code == .ENOENT { return nil }
        throw error
    }

    static func hasDirectoryEntry(_ parent: Int32, _ name: String) throws -> Bool {
        let descriptor = openat(parent, ".", directoryFlags)
        guard descriptor >= 0 else { throw Self.posixError() }
        guard let listing = fdopendir(descriptor) else {
            let error = Self.posixError()
            close(descriptor)
            throw error
        }
        defer { closedir(listing) }
        while true {
            errno = 0
            guard let entry = readdir(listing) else {
                if errno != 0 { throw Self.posixError() }
                return false
            }
            let size = Int(entry.pointee.d_namlen)
            if withUnsafeBytes(of: &entry.pointee.d_name, { $0.prefix(size).elementsEqual(name.utf8) }) { return true }
        }
    }

    static func directoryNames(_ descriptor: Int32, visibleOnly: Bool = true) throws -> [String] {
        let duplicate = openat(descriptor, ".", directoryFlags)
        guard duplicate >= 0 else { throw posixError() }
        guard let stream = fdopendir(duplicate) else {
            let error = posixError()
            close(duplicate)
            throw error
        }
        defer { closedir(stream) }
        var names: [String] = []
        while true {
            errno = 0
            guard let entry = readdir(stream) else {
                if errno != 0 { throw posixError() }
                return names
            }
            let length = Int(entry.pointee.d_namlen)
            let name = withUnsafeBytes(of: &entry.pointee.d_name) { String(bytes: $0.prefix(length), encoding: .utf8) }
            if let name, !visibleOnly || validName(name) { names.append(name) }
        }
    }

    func read(_ path: String) throws -> Snapshot {
        let location = try fileLocation(path, allowing: Self.textExtensions)
        return try coordinated(location.url) { _ in
            guard let parent = try openParent(location.directories) else { throw MobileVaultError.missingFile }
            defer { close(parent) }
            guard let current = try snapshot(parent, location.name) else { throw MobileVaultError.missingFile }
            return current.value
        }
    }

    func listObsidianProfiles() throws -> [String] {
        guard let vault = try openParent([]) else { throw MobileVaultError.folderUnavailable }
        defer { close(vault) }
        return try Self.obsidianProfiles(vault)
    }

    func readObsidianDailyNotes(_ profile: String? = nil) throws -> String? {
        try readObsidianConfig(.dailyNotes, profile)
    }

    func readObsidianBookmarks(_ profile: String? = nil) throws -> String? {
        try readObsidianConfig(.bookmarks, profile)
    }

    func readObsidianAppearance(_ profile: String? = nil) throws -> String? {
        try readObsidianConfig(.appearance, profile)
    }

    private func readObsidianConfig(_ config: ObsidianConfig, _ profile: String?) throws -> String? {
        // 隐藏路径的例外仅用于明确列出的配置文件。
        let (name, limit, missing, tooLarge) = config.readPolicy
        guard let vault = try openParent([]) else { throw MobileVaultError.folderUnavailable }
        defer { close(vault) }
        guard let directoryName = try Self.obsidianDirectory(vault, profile) else { return nil }
        let directories = [directoryName]
        guard let metadata = try Self.itemMetadata(vault, directoryName),
              try Self.hasDirectoryEntry(vault, directoryName) else { return nil }
        guard Self.isVisibleDirectory(metadata) else { throw MobileVaultError.invalidPath }
        guard let directory = try Self.openDirectory(vault, directoryName, exact: true) else {
            throw MobileVaultError.revisionChanged
        }
        defer { close(directory.descriptor) }
        guard let before = try Self.itemMetadata(directory.descriptor, name),
              try Self.hasDirectoryEntry(directory.descriptor, name) else { return missing }
        guard Self.isVisibleFile(before) else { throw MobileVaultError.invalidPath }
        guard before.st_size <= limit else { throw tooLarge }
        let target = root.appendingPathComponent(directoryName, isDirectory: true).appendingPathComponent(name)
        return try coordinated(target) { _ in
            guard let parent = try openParent(directories[...], exact: true) else { throw MobileVaultError.revisionChanged }
            defer { close(parent) }
            guard let (file, opened) = try openFile(parent, name), Self.sameFileVersion(before, opened) else {
                throw MobileVaultError.revisionChanged
            }
            var data = Data()
            while data.count < limit {
                guard let bytes = try file.read(upToCount: limit - data.count), !bytes.isEmpty else { break }
                data.append(bytes)
            }
            var after = stat()
            guard fstat(file.fileDescriptor, &after) == 0 else { throw Self.posixError() }
            guard data.count == opened.st_size, Self.sameFileVersion(opened, after),
                  let currentParent = try openParent(directories[...], exact: true) else { throw MobileVaultError.revisionChanged }
            defer { close(currentParent) }
            guard let current = try Self.itemMetadata(currentParent, name), Self.sameFileVersion(after, current),
                  try Self.hasDirectoryEntry(currentParent, name) else { throw MobileVaultError.revisionChanged }
            let text = String(decoding: data, as: UTF8.self)
            guard text.utf8.elementsEqual(data) else { throw MobileVaultError.invalidUTF8 }
            return text
        }
    }

    private static func obsidianProfiles(_ vault: Int32) throws -> [String] {
        let standard = ".obsidian"
        func hasConfig(_ name: String) throws -> Bool {
            guard let directory = try openDirectory(vault, name, exact: true) else { return false }
            defer { close(directory.descriptor) }
            return try hasDirectoryEntry(directory.descriptor, "daily-notes.json") ||
                hasDirectoryEntry(directory.descriptor, "bookmarks.json") ||
                hasDirectoryEntry(directory.descriptor, "appearance.json") ||
                hasDirectoryEntry(directory.descriptor, "app.json")
        }
        var profiles: [String] = []
        var scanned = 0
        for name in try directoryNames(vault, visibleOnly: false) where validObsidianProfileName(name) {
            guard let attributes = try itemMetadata(vault, name), isVisibleDirectory(attributes) else { continue }
            scanned += 1
            if scanned > 64 { throw MobileVaultError.obsidianProfilesAmbiguous }
            if try hasConfig(name) { profiles.append(name) }
        }
        profiles.sort()
        if try hasDirectoryEntry(vault, standard), let metadata = try itemMetadata(vault, standard) {
            guard isVisibleDirectory(metadata) else { throw MobileVaultError.invalidPath }
            if try hasConfig(standard) { profiles.insert(standard, at: 0) }
            else { profiles.append(standard) }
        }
        return profiles
    }

    private static func obsidianDirectory(_ vault: Int32, _ profile: String?) throws -> String? {
        let profiles = try obsidianProfiles(vault)
        if let profile {
            guard profiles.contains(profile) else { throw MobileVaultError.invalidPath }
            return profile
        }
        guard let first = profiles.first else { return nil }
        if first != ".obsidian", profiles.count > 1, profiles[1] != ".obsidian" { throw MobileVaultError.obsidianProfilesAmbiguous }
        return first
    }

    private static func validObsidianProfileName(_ name: String) -> Bool {
        let forbidden = CharacterSet(charactersIn: "\\/:*?\"<>|")
        return name.count > 1 && name.hasPrefix(".") && !name.hasPrefix("..") &&
            name.lowercased() != ".obsidian" && name.utf8.count <= 128 && !name.hasSuffix(".") && !name.hasSuffix(" ") &&
            name.unicodeScalars.allSatisfy { !forbidden.contains($0) && $0.value > 31 && !(127...159).contains($0.value) }
    }

    func fileRevision(_ path: String) throws -> String {
        let location = try fileLocation(path, allowing: Self.listedExtensions)
        return try coordinated(location.url) { _ in
            guard let parent = try openParent(location.directories) else { throw MobileVaultError.missingFile }
            defer { close(parent) }
            guard let before = try Self.itemMetadata(parent, location.name),
                  try Self.hasDirectoryEntry(parent, location.name) else { throw MobileVaultError.missingFile }
            guard Self.isVisibleFile(before) else { throw MobileVaultError.invalidPath }
            guard let revision = try streamedRevision(parent, location.name, before),
                  let currentParent = try openParent(location.directories) else { throw MobileVaultError.revisionChanged }
            defer { close(currentParent) }
            // 按库根再次打开当前路径，以防读取期间父目录被替换。
            guard let current = try Self.itemMetadata(currentParent, location.name), Self.sameFileVersion(before, current),
                  try Self.hasDirectoryEntry(currentParent, location.name) else { throw MobileVaultError.revisionChanged }
            return revision
        }
    }

    func write(_ path: String, content: String, expected: String?) throws -> WriteResult {
        let location = try fileLocation(path, allowing: Self.textExtensions)
        return try coordinated(location.url, writing: .forReplacing) { _ in
            guard let parent = try openParent(location.directories) else {
                if expected != nil { return .conflict(nil) }
                throw MobileVaultError.missingParent
            }
            defer { close(parent) }
            let name = location.name
            let current = try snapshot(parent, name)
            guard current?.value.revision == expected else { return .conflict(current?.value) }

            let data = Data(content.utf8)
            let revision = Self.revision(of: data)
            if current?.value.revision == revision { return .saved(revision) }

            // 先在同一目录写完整内容，再原子替换。失败时清理暂存文件，保留原文件。
            let temporary = ".code-reader-\(UUID().uuidString).tmp"
            let descriptor = openat(parent, temporary, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
            guard descriptor >= 0 else { throw Self.posixError() }
            defer { unlinkat(parent, temporary, 0) }
            let handle = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
            if let current, fchmod(descriptor, current.permissions) != 0 { throw Self.posixError() }
            try handle.write(contentsOf: data)
            try handle.synchronize()
            try handle.close()

            if let expected {
                // 等待暂存文件写入时，未参与文件协调的进程也可能已更新原文件。
                let latest = try snapshot(parent, name)
                guard latest?.value.revision == expected else { return .conflict(latest?.value) }
                guard renameat(parent, temporary, parent, name) == 0 else { throw Self.posixError() }
            } else if renameatx_np(parent, temporary, parent, name, UInt32(RENAME_EXCL)) != 0 {
                let error = Self.posixError()
                if error.code == .EEXIST { return .conflict(try snapshot(parent, name)?.value) }
                throw error
            }
            return .saved(revision)
        }
    }

    func copyAttachment(_ path: String, to cacheBase: URL) throws -> (url: URL, size: UInt64) {
        let location = try fileLocation(path, allowing: Self.attachmentExtensions)
        let destination = cacheBase.appendingPathExtension(location.fileExtension)
        var created = false
        do {
            return try coordinated(location.url) { _ in
                guard let parent = try openParent(location.directories) else { throw MobileVaultError.missingFile }
                defer { close(parent) }
                guard let (source, initial) = try openFile(parent, location.name) else {
                    throw MobileVaultError.missingFile
                }
                guard initial.st_size >= 0 else { throw MobileVaultError.attachmentUnavailable }

                let descriptor = destination.withUnsafeFileSystemRepresentation { path in
                    guard let path else { return Int32(-1) }
                    return open(path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
                }
                guard descriptor >= 0 else { throw Self.posixError() }
                created = true
                let output = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
                try Self.copyBytes(source, to: output, size: initial.st_size, incomplete: MobileVaultError.attachmentChanged)
                try output.close()

                // 比对读到的文件及当前目录项，避免将非协调进程修改中的附件交给预览。
                guard let currentParent = try openParent(location.directories) else {
                    throw MobileVaultError.attachmentChanged
                }
                defer { close(currentParent) }
                var final = stat()
                var linked = stat()
                guard fstat(source.fileDescriptor, &final) == 0,
                      fstatat(currentParent, location.name, &linked, AT_SYMLINK_NOFOLLOW) == 0,
                      Self.sameFileVersion(initial, final), Self.sameFileVersion(initial, linked) else {
                    throw MobileVaultError.attachmentChanged
                }
                return (destination, UInt64(initial.st_size))
            }
        } catch {
            if created { try? FileManager.default.removeItem(at: destination) }
            throw error
        }
    }

    func importSharedFile(_ path: String, source: FileHandle, size: Int64) throws {
        let names = try Self.components(path)
        guard let name = names.last else { throw MobileVaultError.invalidPath }
        let directories = names.dropLast()
        let target = directories.reduce(root) { $0.appendingPathComponent($1, isDirectory: true) }
            .appendingPathComponent(name, isDirectory: false)
        var initial = stat()
        guard fstat(source.fileDescriptor, &initial) == 0 else { throw Self.posixError() }
        guard Self.isVisibleFile(initial), size >= 0, initial.st_size == size else { throw MobileVaultError.attachmentChanged }

        try coordinated(target, writing: []) { _ in
            guard let parent = try openParent(directories, exact: true) else { throw MobileVaultError.missingParent }
            defer { close(parent) }
            var parentIdentity = stat()
            guard fstat(parent, &parentIdentity) == 0 else { throw Self.posixError() }
            if let existing = try Self.itemMetadata(parent, name) {
                try requireSameSharedFile(source, initial: initial, parent: parent, name: name, existing: existing)
                return
            }

            // 暂存文件与目标同目录，避免跨卷移动，并确保提供方能原子发布完整字节。
            let temporary = ".code-reader-\(UUID().uuidString).tmp"
            let descriptor = openat(parent, temporary, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
            guard descriptor >= 0 else { throw Self.posixError() }
            defer { unlinkat(parent, temporary, 0) }
            let output = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
            try source.seek(toOffset: 0)
            try Self.copyBytes(source, to: output, size: size, incomplete: MobileVaultError.attachmentChanged)
            try Self.verifySharedSource(source, initial)
            try output.synchronize()
            try output.close()

            guard let currentParent = try openParent(directories, exact: true) else { throw MobileVaultError.missingParent }
            defer { close(currentParent) }
            var currentParentIdentity = stat()
            guard fstat(currentParent, &currentParentIdentity) == 0 else { throw Self.posixError() }
            guard Self.identity(parentIdentity) == Self.identity(currentParentIdentity) else { throw MobileVaultError.missingParent }
            if renameatx_np(parent, temporary, currentParent, name, UInt32(RENAME_EXCL)) == 0 { return }
            let error = Self.posixError()
            guard error.code == .EEXIST, let existing = try Self.itemMetadata(currentParent, name) else { throw error }
            try requireSameSharedFile(source, initial: initial, parent: currentParent, name: name, existing: existing)
        }
    }

    private func requireSameSharedFile(_ source: FileHandle, initial: stat, parent: Int32, name: String, existing: stat) throws {
        guard Self.isVisibleFile(existing), existing.st_size == initial.st_size,
              try Self.hasDirectoryEntry(parent, name) else { throw MobileVaultError.shareConflict }
        try source.seek(toOffset: 0)
        guard let digest = try Self.streamedDigest(source, size: initial.st_size) else { throw MobileVaultError.attachmentChanged }
        try Self.verifySharedSource(source, initial)
        guard try streamedRevision(parent, name, existing) == digest else { throw MobileVaultError.shareConflict }
    }

    private static func verifySharedSource(_ source: FileHandle, _ initial: stat) throws {
        var current = stat()
        guard fstat(source.fileDescriptor, &current) == 0 else { throw posixError() }
        guard sameFileVersion(initial, current) else { throw MobileVaultError.attachmentChanged }
    }

    func coordinated<T>(_ target: URL, reading: NSFileCoordinator.ReadingOptions = [],
                        writing: NSFileCoordinator.WritingOptions? = nil,
                        _ action: (URL) throws -> T) throws -> T {
        let coordinator = NSFileCoordinator(filePresenter: nil)
        var error: NSError?
        var outcome: Result<T, Error>?
        let accessor: (URL) -> Void = { resolved in
            outcome = Result {
                guard resolved.standardizedFileURL.path == target.standardizedFileURL.path else {
                    throw MobileVaultError.coordinationFailed
                }
                return try action(resolved)
            }
        }
        if let writing {
            coordinator.coordinate(writingItemAt: target, options: writing, error: &error, byAccessor: accessor)
        } else {
            coordinator.coordinate(readingItemAt: target, options: reading, error: &error, byAccessor: accessor)
        }
        if let error { throw error }
        guard let outcome else { throw MobileVaultError.coordinationFailed }
        return try outcome.get()
    }

    private func fileLocation(_ path: String, allowing extensions: Set<String>) throws -> FileLocation {
        let components = try Self.components(path)
        guard let name = components.last, let fileExtension = Self.fileExtension(name),
              extensions.contains(fileExtension) else {
            throw MobileVaultError.invalidPath
        }
        var target = root
        let directories = components.dropLast()
        for directory in directories {
            target.appendPathComponent(directory, isDirectory: true)
        }
        target.appendPathComponent(name, isDirectory: false)
        return FileLocation(directories: directories, name: name, url: target, fileExtension: fileExtension)
    }

    private func directoryLocation(_ path: String) throws -> DirectoryLocation {
        let components = try Self.components(path)
        guard let name = components.last else { throw MobileVaultError.invalidPath }
        let url = components.reduce(root) { $0.appendingPathComponent($1, isDirectory: true) }
        return DirectoryLocation(components: components, name: name, url: url)
    }

    static func components(_ path: String) throws -> [String] {
        // 文件系统按字节识别分隔符，Swift 的字符簇可能把斜杠和组合附加符放在同一个字符里。
        let components = path.utf8.split(separator: 47, omittingEmptySubsequences: false)
            .map { String(decoding: $0, as: UTF8.self) }
        guard let first = components.first, !Self.hasDrivePrefix(first), components.allSatisfy(Self.validName) else {
            throw MobileVaultError.invalidPath
        }
        return components
    }

    static func validName(_ name: String) -> Bool {
        let bytes = name.utf8
        return !bytes.isEmpty && bytes.first != 46 &&
            !bytes.contains(47) && !bytes.contains(92) && !bytes.contains(0)
    }

    static func hasDrivePrefix(_ name: String) -> Bool {
        let prefix = Array(name.utf8.prefix(2))
        return prefix.count == 2 && prefix[1] == 58 && ((65...90).contains(prefix[0]) || (97...122).contains(prefix[0]))
    }

    private static func fileExtension(_ name: String) -> String? {
        extensionSpelling(name)?.lowercased()
    }

    private static func extensionSpelling(_ name: String) -> Substring? {
        guard let dot = name.lastIndex(of: ".") else { return nil }
        return name[name.index(after: dot)...]
    }

    func openParent(_ directories: ArraySlice<String>, exact: Bool = false) throws -> Int32? {
        // 相对于已打开的目录逐段访问，不跟随文件夹或文件的符号链接。
        var parent = root.withUnsafeFileSystemRepresentation { path in
            path.map { open($0, Self.directoryFlags) } ?? -1
        }
        guard parent >= 0 else { throw MobileVaultError.folderUnavailable }
        for component in directories {
            let previous = parent
            defer { close(previous) }
            guard let child = try Self.openDirectory(previous, component, exact: exact) else { return nil }
            parent = child.descriptor
        }
        return parent
    }

    private static func openDirectory(_ parent: Int32, _ name: String, exact: Bool) throws -> (descriptor: Int32, metadata: stat)? {
        let descriptor = openat(parent, name, directoryFlags)
        guard descriptor >= 0 else {
            let error = posixError()
            if error.code == .ENOENT { return nil }
            throw error
        }
        var keepOpen = false
        defer { if !keepOpen { close(descriptor) } }
        var metadata = stat()
        guard fstat(descriptor, &metadata) == 0 else { throw posixError() }
        guard isVisibleDirectory(metadata) else { throw MobileVaultError.invalidPath }
        if exact, try !hasDirectoryEntry(parent, name) { return nil }
        keepOpen = true
        return (descriptor, metadata)
    }

    private func snapshot(_ parent: Int32, _ name: String) throws -> (value: Snapshot, permissions: mode_t)? {
        guard let (handle, metadata) = try openFile(parent, name) else { return nil }
        let data = try handle.readToEnd() ?? Data()
        let content = String(decoding: data, as: UTF8.self)
        // 解码保留 BOM，回验字节以拒绝被替换字符修复过的无效 UTF-8。
        guard content.utf8.elementsEqual(data) else { throw MobileVaultError.invalidUTF8 }
        return (Snapshot(content: content, revision: Self.revision(of: data)), metadata.st_mode & 0o777)
    }

    private func openFile(_ parent: Int32, _ name: String) throws -> (FileHandle, stat)? {
        let descriptor = openat(parent, name, O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK)
        guard descriptor >= 0 else {
            let error = Self.posixError()
            if error.code == .ENOENT { return nil }
            throw error
        }
        let handle = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
        var metadata = stat()
        guard fstat(descriptor, &metadata) == 0 else { throw Self.posixError() }
        guard Self.isVisibleFile(metadata) else { throw MobileVaultError.invalidPath }
        return (handle, metadata)
    }

    private static func isVisibleFile(_ metadata: stat) -> Bool {
        metadata.st_mode & mode_t(S_IFMT) == mode_t(S_IFREG) && metadata.st_flags & UInt32(UF_HIDDEN) == 0
    }

    private static func isVisibleDirectory(_ metadata: stat) -> Bool {
        metadata.st_mode & mode_t(S_IFMT) == mode_t(S_IFDIR) && metadata.st_flags & UInt32(UF_HIDDEN) == 0
    }

    static func sameFileVersion(_ first: stat, _ second: stat) -> Bool {
        first.st_dev == second.st_dev && first.st_ino == second.st_ino && first.st_size == second.st_size &&
            first.st_mtimespec.tv_sec == second.st_mtimespec.tv_sec &&
            first.st_mtimespec.tv_nsec == second.st_mtimespec.tv_nsec &&
            first.st_ctimespec.tv_sec == second.st_ctimespec.tv_sec &&
            first.st_ctimespec.tv_nsec == second.st_ctimespec.tv_nsec
    }

    private static func revision(of data: Data) -> String {
        hexadecimal(SHA256.hash(data: data))
    }

    private static func hexadecimal(_ digest: SHA256.Digest) -> String {
        digest.map { String(format: "%02x", $0) }.joined()
    }

    static func copyBytes(_ source: FileHandle, to output: FileHandle, size: Int64, incomplete: Error) throws {
        var remaining = size
        while remaining > 0 {
            let count = Int(min(remaining, copyBufferSize))
            let copied = try autoreleasepool {
                guard let bytes = try source.read(upToCount: count), !bytes.isEmpty else { throw incomplete }
                try output.write(contentsOf: bytes)
                return bytes.count
            }
            remaining -= Int64(copied)
        }
    }

    static func posixError() -> POSIXError {
        POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
    }

    private static func verifyDirectory(_ folder: URL) throws {
        let values = try folder.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey])
        guard values.isDirectory == true, values.isSymbolicLink != true else {
            throw MobileVaultError.folderUnavailable
        }
    }
}
