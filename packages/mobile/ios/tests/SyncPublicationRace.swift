import Foundation

@main
enum SyncPublicationRace {
    static func main() throws {
        let manager = FileManager.default
        let base = manager.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        let root = base.appendingPathComponent("vault", isDirectory: true)
        try manager.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? manager.removeItem(at: base) }

        let files = MobileVaultSyncFiles(root: root)
        let scenario = ProcessInfo.processInfo.environment["CODE_READER_RACE"] ?? "publish-success"
        let path = scenario == "exchange"
            ? "devices/00000000-0000-0000-0000-000000000001/missing-blobs/" + String(repeating: "a", count: 64)
            : "cas-race.md"
        let target = root.appendingPathComponent(path)
        try manager.createDirectory(at: target.deletingLastPathComponent(), withIntermediateDirectories: true)
        let initial = Data("start".utf8)
        let external = Data("other".utf8)
        let incoming = Data("write".utf8)
        let third = Data("third".utf8)
        try initial.write(to: target)
        guard let stamp = try files.stat(path)?.stamp else { throw Failure("无法获取初始修订号") }
        let stage = base.appendingPathComponent("incoming")
        try incoming.write(to: stage)

        var code: String?
        do {
            if scenario.hasPrefix("publish") {
                try files.publish(path, source: stage, size: UInt64(incoming.count), expected: .matching(stamp))
            } else {
                try files.remove(path, role: scenario == "exchange" ? .exchange : .vault, expected: stamp)
            }
        } catch let error as MobileVaultSyncError {
            code = error.code
        }

        if scenario == "trash-success" {
            try check(code == nil && !manager.fileExists(atPath: target.path), "同步删除未成功")
            let vault = MobileVaultFiles(root: root)
            let trash = try vault.listTrash()
            try check(trash.count == 1 && trash[0].originalPath == path && trash[0].id.hasPrefix("cr-"),
                      "同步删除没有写入共享回收格式")
            try check(try vault.restoreTrashItem(trash[0].id) == .restored(path), "同步删除的条目无法恢复")
            try check(try Data(contentsOf: target) == initial, "同步删除后恢复了错误字节")
            print("PASS \(scenario)")
            return
        }

        let expectedTarget: Data
        let expectedRecovery: Data?
        switch scenario {
        case "publish-success":
            try check(code == nil, "正常发布返回了错误")
            expectedTarget = incoming
            expectedRecovery = nil
        case "publish":
            expectedTarget = external
            expectedRecovery = incoming
        case "publish-retarget":
            expectedTarget = external
            expectedRecovery = third
        case "trash-occupied":
            expectedTarget = third
            expectedRecovery = external
        case "trash", "exchange":
            expectedTarget = external
            expectedRecovery = nil
        default:
            throw Failure("未知的竞争用例")
        }
        if scenario != "publish-success" {
            try check(code == "SYNC_CHANGED", "竞争未返回 SYNC_CHANGED")
        }
        try check(try Data(contentsOf: target) == expectedTarget, "原路径中的内容与预期不同")

        let canonicalTarget = target.resolvingSymlinksInPath().path
        let entries = manager.enumerator(at: root, includingPropertiesForKeys: [.isRegularFileKey])
        let remainders = (entries?.compactMap { $0 as? URL } ?? []).filter {
            $0.resolvingSymlinksInPath().path != canonicalTarget &&
                (try? $0.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true
        }
        if scenario == "trash-occupied" {
            let trash = try MobileVaultFiles(root: root).listTrash()
            try check(trash.count == 1 && trash[0].originalPath == path, "同步竞态恢复副本缺少来源记录")
        }
        let recovered = try remainders.filter { $0.lastPathComponent != "origin.json" }.map { try Data(contentsOf: $0) }
        try check(recovered == expectedRecovery.map { [$0] } ?? [], "恢复副本与预期不同")
        print("PASS \(scenario)")
    }

    private struct Failure: LocalizedError {
        let errorDescription: String?

        init(_ message: String) { errorDescription = message }
    }

    private static func check(_ condition: @autoclosure () throws -> Bool, _ message: String) throws {
        guard try condition() else { throw Failure(message) }
    }
}
