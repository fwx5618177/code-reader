import Foundation

enum MobileRecordingError: LocalizedError {
    case unavailable, permission, active, foreground, startFailed, missing, empty

    var errorDescription: String? {
        switch self {
        case .unavailable: return "无法访问录音暂存，请重试。"
        case .permission: return "请在系统设置中允许 Code Reader 使用麦克风。"
        case .active: return "已有待保存的录音，请先保存。"
        case .foreground: return "请回到 Code Reader 后开始录音。"
        case .startFailed: return "无法开启麦克风录音，请重试。"
        case .missing: return "找不到这段录音。"
        case .empty: return "这段录音未录入音频。"
        }
    }
}

/// 只在应用私有目录保存一个录音草稿。磁盘记录存在且录音器没有运行时，可以继续保存。
struct MobileRecordingStore: Sendable {
    struct Session: Codable, Equatable, Sendable {
        let id: String
        let startedAt: Int64
        let durationMs: Int64?
    }

    let root: URL
    private static let lock = NSRecursiveLock()
    private let maxSafeInteger: Int64 = 9_007_199_254_740_991
    private var journal: URL { root.appendingPathComponent("current.json") }

    static func application() throws -> Self {
        let support = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                                  appropriateFor: nil, create: true)
        return Self(root: support.appendingPathComponent("RecordingInbox-v1", isDirectory: true))
    }

    func audioURL(_ session: Session) -> URL { root.appendingPathComponent("\(session.id).m4a") }

    func begin(startedAt: Int64) throws -> Session {
        try Self.lock.withLock {
            guard try recover() == nil else { throw MobileRecordingError.active }
            try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true,
                                                    attributes: [.posixPermissions: 0o700])
            var backup = URLResourceValues()
            backup.isExcludedFromBackup = true
            var directory = root
            try directory.setResourceValues(backup)
            guard startedAt > 0, startedAt <= maxSafeInteger else { throw MobileRecordingError.unavailable }
            let session = Session(id: UUID().uuidString.lowercased(), startedAt: startedAt, durationMs: nil)
            try persist(session)
            return session
        }
    }

    func recover() throws -> Session? {
        try Self.lock.withLock {
            guard let session = try load() else { return nil }
            do {
                let values = try audioURL(session).resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey])
                guard values.isRegularFile == true else { throw MobileRecordingError.unavailable }
                if let size = values.fileSize, size > 0 { return session }
            } catch let error as NSError where Self.missing(error) { /* 进程可能在音频文件创建之前结束。 */ }
            // 无有效音频字节的启动残留可以回收。
            try clear(session)
            return nil
        }
    }

    func markStopped(_ session: Session, durationMs: Int64?) throws -> Session {
        try Self.lock.withLock {
            guard try load()?.id == session.id else { throw MobileRecordingError.missing }
            guard let durationMs, durationMs > 0, durationMs <= maxSafeInteger else { return session }
            let stopped = Session(id: session.id, startedAt: session.startedAt, durationMs: durationMs)
            try persist(stopped)
            return stopped
        }
    }

    func publish(_ session: Session, into inbox: MobileSharedInbox) throws -> MobileSharedInbox.Item {
        try Self.lock.withLock {
            if let item = try inbox.item(session.id) {
                guard item.origin == "recording", item.createdAt == session.startedAt else { throw ShareInboxError.invalid }
                try? clear(session)
                return item
            }
            guard let recorded = try recover(), recorded.id == session.id else { throw MobileRecordingError.empty }
            let draft = try inbox.begin(id: recorded.id)
            _ = try draft.addFile(from: audioURL(recorded), name: "录音-\(recorded.id.prefix(8)).m4a", mimeType: "audio/mp4")
            let item = try draft.publish(title: "录音", text: nil, url: nil, createdAt: recorded.startedAt,
                                         origin: "recording", durationMs: recorded.durationMs)
            // 收件箱提交已完成。清理失败时可通过同一条记录识别成功的提交。
            try? clear(recorded)
            return item
        }
    }

    func clear(_ session: Session) throws {
        try Self.lock.withLock {
            guard try load()?.id == session.id else { return }
            try remove(audioURL(session))
            try remove(journal)
        }
    }

    func removePublished(_ item: MobileSharedInbox.Item, from inbox: MobileSharedInbox) throws {
        try Self.lock.withLock {
            // 先清除可能在上次提交后遗留的源稿，再移除收件箱条目，避免旧录音重新出现。
            if item.origin == "recording", let pending = try load(), pending.id == item.id { try clear(pending) }
            try inbox.remove(item.id)
        }
    }

    private func persist(_ session: Session) throws {
        try JSONEncoder().encode(session).write(to: journal, options: .atomic)
    }

    private func load() throws -> Session? {
        do {
            let content = try Data(contentsOf: journal)
            let session = try JSONDecoder().decode(Session.self, from: content)
            guard UUID(uuidString: session.id)?.uuidString.lowercased() == session.id,
                  session.startedAt > 0, session.startedAt <= maxSafeInteger,
                  session.durationMs.map({ $0 > 0 && $0 <= maxSafeInteger }) ?? true else { throw MobileRecordingError.unavailable }
            return session
        } catch let error as NSError where Self.missing(error) { return nil }
    }

    private func remove(_ url: URL) throws {
        do { try FileManager.default.removeItem(at: url) }
        catch let error as NSError where Self.missing(error) { /* 回收可重复执行。 */ }
    }

    private static func missing(_ error: NSError) -> Bool {
        error.domain == NSCocoaErrorDomain && (error.code == NSFileNoSuchFileError || error.code == NSFileReadNoSuchFileError)
    }
}
