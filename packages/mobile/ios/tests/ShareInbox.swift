import Foundation
import UniformTypeIdentifiers

@main
struct ShareInboxTests {
    static func main() async throws {
        let manager = FileManager.default
        let sandbox = manager.temporaryDirectory.appendingPathComponent("code-reader-share-\(UUID().uuidString)")
        defer { try? manager.removeItem(at: sandbox) }
        try manager.createDirectory(at: sandbox, withIntermediateDirectories: true)
        let vault = sandbox.appendingPathComponent("vault")
        try manager.createDirectory(at: vault, withIntermediateDirectories: false)
        let queue = sandbox.appendingPathComponent("inbox")
        let inbox = MobileSharedInbox(root: queue)
        let files = MobileVaultFiles(root: vault)
        let original = sandbox.appendingPathComponent("原始数据.custom")
        let payload = Data((0..<600_000).map { UInt8(truncatingIfNeeded: $0) })
        try payload.write(to: original)

        let draft = try inbox.begin()
        let file = try draft.addFile(from: original, name: original.lastPathComponent, mimeType: "application/octet-stream")
        let justCreated = queue.appendingPathComponent(".pending-\(UUID().uuidString.lowercased())")
        try manager.createDirectory(at: justCreated, withIntermediateDirectories: false)
        try check(try inbox.list().isEmpty && manager.fileExists(atPath: justCreated.path))
        let future = Date().addingTimeInterval(48 * 60 * 60)
        try check(try inbox.list(now: future).isEmpty && !manager.fileExists(atPath: justCreated.path))
        // 即使暂存目录时间够老，也不能清理扩展正在持有的暂存。
        let saved = try draft.publish(title: "分享", text: "正文\n第二行", url: "https://example.test/share")
        assert(saved.files == [file] && file.size == Int64(payload.count))
        assert(saved.createdAt > 0 && UUID(uuidString: saved.id)?.uuidString.lowercased() == saved.id)
        let afterRestart = try MobileSharedInbox(root: queue).list()
        assert(afterRestart == [saved] && saved.title == "分享" && saved.text == "正文\n第二行")
        assert(saved.url == "https://example.test/share")

        func importToVault(_ path: String) throws {
            try inbox.withFile(id: saved.id, fileId: file.id) { source, size in
                try files.importSharedFile(path, source: source, size: size)
            }
        }
        let target = vault.appendingPathComponent("原始数据.custom")
        try importToVault("原始数据.custom")
        try check(try Data(contentsOf: target) == payload)
        try importToVault("原始数据.custom")
        // 长度相同而字节不同的既有文件仍是冲突。
        let different = Data(repeating: 99, count: payload.count)
        try different.write(to: target)
        try rejects { try importToVault("原始数据.custom") }
        try check(try Data(contentsOf: target) == different)
        try manager.createSymbolicLink(at: vault.appendingPathComponent("link.custom"), withDestinationURL: original)
        try manager.createSymbolicLink(at: vault.appendingPathComponent("outside"), withDestinationURL: sandbox)
        for path in ["../escape", "nested/missing", "outside/escape", ".hidden", "link.custom"] {
            try rejects { try importToVault(path) }
        }
        assert(!manager.fileExists(atPath: sandbox.appendingPathComponent("escape").path))
        try check(try Data(contentsOf: original) == payload)
        try check(try inbox.list() == [saved])

        let invalid = queue.appendingPathComponent(UUID().uuidString.lowercased())
        try manager.createDirectory(at: invalid, withIntermediateDirectories: false)
        try Data("{ corrupt".utf8).write(to: invalid.appendingPathComponent("manifest.json"))
        let fake = queue.appendingPathComponent(UUID().uuidString.lowercased())
        try manager.createSymbolicLink(at: fake, withDestinationURL: queue.appendingPathComponent(saved.id))
        try check(try inbox.list() == [saved])
        try rejects { try inbox.remove("../vault") }
        try rejects { try inbox.withFile(id: saved.id, fileId: "../manifest.json") { _, _ in } }

        let unsafeDraft = try inbox.begin()
        let symlink = vault.appendingPathComponent("link.custom")
        try rejects { _ = try unsafeDraft.addFile(from: symlink, name: "linked.custom", mimeType: nil) }
        try rejects { _ = try unsafeDraft.publish(title: nil, text: nil, url: nil) }
        try inbox.remove(saved.id)
        try inbox.remove(saved.id)
        try check(try inbox.list().isEmpty)
        try rejects { try inbox.withFile(id: saved.id, fileId: file.id) { _, _ in } }
        try check(try Data(contentsOf: target) == different)

        let generic = NSItemProvider()
        generic.suggestedName = "原始数据.custom"
        generic.registerFileRepresentation(forTypeIdentifier: UTType.item.identifier, fileOptions: [], visibility: .all) { completion in
            completion(original, false, nil)
            return nil
        }
        let genericItem = NSExtensionItem()
        genericItem.attachments = [generic]
        try await SharedItemProvider.save([genericItem], into: inbox)
        let items = try inbox.list(now: future)
        let captured = items.first!
        assert(items.count == 1 && captured.files.map(\.name) == ["原始数据.custom"])
        try inbox.withFile(id: captured.id, fileId: captured.files[0].id) { source, size in
            try check(size == payload.count && source.readToEnd() == payload)
        }
        print("iOS share inbox management passed")
    }

    static func check(_ requirement: @autoclosure () throws -> Bool) throws {
        guard try requirement() else { fatalError("分享收件箱断言失败") }
    }

    static func rejects(_ action: () throws -> Void) throws {
        do {
            try action()
        } catch {
            return
        }
        fatalError("预期操作被拒绝")
    }
}
