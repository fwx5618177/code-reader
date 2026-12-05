import CryptoKit
import Darwin
import Foundation

@main
enum VaultManagement {
    static func main() throws {
        let manager = FileManager.default
        let parent = manager.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        let root = parent.appendingPathComponent("Vault", isDirectory: true)
        let outside = parent.appendingPathComponent("Outside", isDirectory: true)
        try manager.createDirectory(at: root, withIntermediateDirectories: true)
        try manager.createDirectory(at: outside, withIntermediateDirectories: false)
        defer { try? manager.removeItem(at: parent) }

        let files = MobileVaultFiles(root: root)
        if ProcessInfo.processInfo.environment["CODE_READER_RACE"] == "manage-relocate" {
            try verifyRelocationRace(files)
            return
        }
        if ProcessInfo.processInfo.environment["CODE_READER_RACE"] == "manage-revision" {
            try verifyRevisionRace(files)
            return
        }
        if let scenario = ProcessInfo.processInfo.environment["CODE_READER_RACE"], scenario.hasPrefix("manage-directory") {
            try verifyDirectoryRace(files, occupied: scenario == "manage-directory-occupied")
            return
        }
        if let scenario = ProcessInfo.processInfo.environment["CODE_READER_RACE"], scenario.hasPrefix("manage-trash") {
            try verifyTrashRace(files, occupied: scenario == "manage-trash-occupied")
            return
        }
        try files.createDirectory("资料")
        try files.createDirectory("资料/空目录")
        try files.createDirectory("资料/空目录")
        try files.createDirectory("存档")
        try rejects { try files.createDirectory("缺失父目录/子目录") }
        for path in ["", ".秘密", "../Outside/写入", "/绝对", "资料//异常", "资料/./异常", "C:/目录", "资料\\目录"] {
            try rejects { try files.createDirectory(path) }
        }
        let hidden = root.appendingPathComponent(".隐藏")
        try manager.createDirectory(at: hidden, withIntermediateDirectories: false)
        try manager.createDirectory(at: hidden.appendingPathComponent("内层"), withIntermediateDirectories: false)
        let invisible = root.appendingPathComponent("不显示")
        try manager.createDirectory(at: invisible, withIntermediateDirectories: false)
        try require(chflags(invisible.path, UInt32(UF_HIDDEN)) == 0, "无法准备隐藏目录")
        try manager.createSymbolicLink(at: root.appendingPathComponent("链接目录"), withDestinationURL: outside)
        try rejects { try files.createDirectory("链接目录/逃逸") }
        try rejects { try files.createDirectory("不显示/隐藏") }

        let original = Data("\u{FEFF}首行\r\n第二行\r\n".utf8)
        let source = "资料/原稿.MD"
        try original.write(to: root.appendingPathComponent(source))
        let revision = try files.read(source).revision
        try require(try files.fileRevision(source) == revision, "流式修订号必须保留 BOM 和换行字节")
        if manager.fileExists(atPath: root.appendingPathComponent("资料/原稿.md").path) {
            try require(try files.relocate("资料/原稿.md", target: "资料/别名.md") == .conflict,
                        "大小写不敏感卷上的别名不应改变实际扩展名")
        }
        try rejects { try files.createDirectory(source) }
        try require(try files.list().folders == ["存档", "资料", "资料/空目录"].sorted(), "目录清单缺少空目录或包含无效目录")
        try require(try files.list().files.map(\.path) == [source], "文件清单异常")

        let renamed = "资料/更名.MD"
        try require(try files.relocate(source, target: renamed, expectedRevision: "过期") == .conflict, "未拒绝过期修订")
        try require(try Data(contentsOf: root.appendingPathComponent(source)) == original, "过期修订导致原件变化")
        let occupied = Data("占用".utf8)
        try occupied.write(to: root.appendingPathComponent(renamed))
        try require(try files.relocate(source, target: renamed, expectedRevision: revision) == .conflict, "未拒绝同名目标")
        try require(try Data(contentsOf: root.appendingPathComponent(renamed)) == occupied, "同名目标被覆盖")
        try manager.removeItem(at: root.appendingPathComponent(renamed))
        for target in ["../Outside/原稿.MD", "/原稿.MD", "链接目录/原稿.MD", "不显示/原稿.MD",
                       "存档/不同名字.MD", "资料/改扩展.md", "资料/改类型.txt", "资料/.隐稿.MD"] {
            try rejects { _ = try files.relocate(source, target: target, expectedRevision: revision) }
        }
        try require(try files.relocate(source, target: renamed, expectedRevision: revision) == .moved, "同目录重命名失败")
        let moved = "存档/更名.MD"
        try require(try files.relocate(renamed, target: moved, expectedRevision: revision) == .moved, "跨目录移动失败")
        try require(try files.relocate(renamed, target: moved, expectedRevision: revision) == .conflict, "源文件消失应返回冲突")
        try require(try Data(contentsOf: root.appendingPathComponent(moved)) == original, "移动未保留 BOM、换行或原字节")

        let outsideFile = outside.appendingPathComponent("外部.PNG")
        let image = Data([0, 255, 23, 80, 48])
        try image.write(to: outsideFile)
        let symlink = "链接.PNG"
        try manager.createSymbolicLink(at: root.appendingPathComponent(symlink), withDestinationURL: outsideFile)
        try rejects { _ = try files.relocate(symlink, target: "链接改名.PNG") }
        for path in [symlink, "链接目录/外部.PNG", "../Outside/外部.PNG", ".隐藏/copy.PNG", "资料", "缺失.PNG"] {
            try rejects { _ = try files.fileRevision(path) }
        }
        try require(try Data(contentsOf: outsideFile) == image, "操作触及库外原件")
        try image.write(to: root.appendingPathComponent("封面.PNG"))
        try require(try files.relocate("封面.PNG", target: "存档/封面.PNG") == .moved, "附件不应要求文本修订")
        try require(try Data(contentsOf: root.appendingPathComponent("存档/封面.PNG")) == image, "移动改变附件字节")
        try verifyBinaryRevision(files)
        try verifyDirectoryRelocation(files)
        try verifyTrash(files, outside: outside)
        try verifyObsidianBookmarks(files, outside: outside)
        try verifyObsidianDailyNotes(files, outside: outside)
        print("PASS iOS vault directory and relocation")
    }

    private static func verifyObsidianBookmarks(_ files: MobileVaultFiles, outside: URL) throws {
        let manager = FileManager.default
        let config = files.root.appendingPathComponent(".obsidian", isDirectory: true)
        let manifest = config.appendingPathComponent("bookmarks.json")
        try require(try files.readObsidianBookmarks() == nil, "不存在配置目录时书签返回空值")
        try require(!manager.fileExists(atPath: config.path), "读取不得创建 Obsidian 配置目录")

        try manager.createDirectory(at: config, withIntermediateDirectories: false)
        defer { try? manager.removeItem(at: config) }
        let daily = config.appendingPathComponent("daily-notes.json")
        try Data("{}".utf8).write(to: daily)
        try require(try files.readObsidianBookmarks() == nil, "缺少书签时不应读取日记配置")
        try require(!manager.fileExists(atPath: manifest.path), "读取不得创建书签文件")

        let raw = Data("\u{FEFF}{\"items\":[{\"type\":\"file\",\"path\":\"日记.md\"}]}\r\n".utf8)
        try raw.write(to: manifest)
        try require(try files.readObsidianBookmarks()?.utf8.elementsEqual(raw) == true, "书签读取未保留原始 UTF-8")
        try require(try Data(contentsOf: manifest) == raw, "读取不应改动书签")
        try require(try files.readObsidianDailyNotes() == "{}", "读取书签不应影响日记设置")
        try rejects { _ = try files.read(".obsidian/bookmarks.json") }
        try Data([0xc0, 0x80]).write(to: manifest)
        try rejects { _ = try files.readObsidianBookmarks() }

        let limit = 4 * 1_024 * 1_024
        try Data(repeating: 32, count: limit).write(to: manifest)
        try require(try files.readObsidianBookmarks()?.utf8.count == limit, "书签 4 MiB 字节边界未接受")
        try Data(repeating: 32, count: limit + 1).write(to: manifest)
        try rejects { _ = try files.readObsidianBookmarks() }
        try manager.removeItem(at: manifest)

        let differentCase = config.appendingPathComponent("Bookmarks.json")
        try raw.write(to: differentCase)
        try require(try files.readObsidianBookmarks() == nil, "不应读取不同大小写的配置")
        try manager.removeItem(at: differentCase)
        try manager.createDirectory(at: manifest, withIntermediateDirectories: false)
        try rejects { _ = try files.readObsidianBookmarks() }
        try manager.removeItem(at: manifest)
        try require(mkfifo(manifest.path, 0o600) == 0, "无法准备书签路径的管道夹具")
        try rejects { _ = try files.readObsidianBookmarks() }
        try manager.removeItem(at: manifest)

        let external = outside.appendingPathComponent("bookmarks.json")
        try raw.write(to: external)
        try manager.createSymbolicLink(at: manifest, withDestinationURL: external)
        try rejects { _ = try files.readObsidianBookmarks() }
        try manager.removeItem(at: config)
        try manager.createSymbolicLink(at: config, withDestinationURL: outside)
        try rejects { _ = try files.readObsidianBookmarks() }
        try require(try Data(contentsOf: external) == raw, "读取不应改变外部书签")
        print("PASS iOS read-only Obsidian bookmarks")
    }

    private static func verifyObsidianDailyNotes(_ files: MobileVaultFiles, outside: URL) throws {
        let manager = FileManager.default
        let config = files.root.appendingPathComponent(".obsidian", isDirectory: true)
        let manifest = config.appendingPathComponent("daily-notes.json")
        try require(try files.readObsidianDailyNotes() == nil, "缺少 .obsidian 时必须返回空值")
        try require(!manager.fileExists(atPath: config.path), "查询时不应创建配置目录")

        try manager.createDirectory(at: config, withIntermediateDirectories: false)
        try require(try files.readObsidianDailyNotes() == "{}", "仅有 .obsidian 时必须返回默认设置")
        try require(!manager.fileExists(atPath: manifest.path), "查询时不应创建配置文件")
        try Data("保密设置".utf8).write(to: config.appendingPathComponent("other.md"))
        try rejects { _ = try files.read(".obsidian/other.md") }

        let exact = "\u{FEFF}{\"folder\":\"日记\"}\r\n"
        let original = Data(exact.utf8)
        try original.write(to: manifest)
        try require(try files.readObsidianDailyNotes()?.utf8.elementsEqual(original) == true, "配置读取未保留精确 UTF-8")
        try require(try Data(contentsOf: manifest) == original, "读取不应写入原配置")
        try Data([0x63, 0xff]).write(to: manifest)
        try rejects { _ = try files.readObsidianDailyNotes() }

        let limit = 64 * 1_024
        try Data(repeating: 0x20, count: limit).write(to: manifest)
        try require(try files.readObsidianDailyNotes()?.utf8.count == limit, "64 KiB 配置边界未接受")
        try Data(repeating: 0x20, count: limit + 1).write(to: manifest)
        try rejects { _ = try files.readObsidianDailyNotes() }
        try manager.removeItem(at: manifest)
        let differentlySpelled = config.appendingPathComponent("Daily-Notes.json")
        try original.write(to: differentlySpelled)
        try require(try files.readObsidianDailyNotes() == "{}", "不应读取不同大小写的配置")
        try manager.removeItem(at: differentlySpelled)
        try manager.createDirectory(at: manifest, withIntermediateDirectories: false)
        try rejects { _ = try files.readObsidianDailyNotes() }
        try manager.removeItem(at: manifest)
        try require(mkfifo(manifest.path, 0o600) == 0, "无法准备管道夹具")
        try rejects { _ = try files.readObsidianDailyNotes() }
        try manager.removeItem(at: manifest)

        let foreign = outside.appendingPathComponent("daily-notes.json")
        try Data("外部配置".utf8).write(to: foreign)
        try manager.createSymbolicLink(at: manifest, withDestinationURL: foreign)
        try rejects { _ = try files.readObsidianDailyNotes() }
        try manager.removeItem(at: config)
        try original.write(to: config)
        try rejects { _ = try files.readObsidianDailyNotes() }
        try manager.removeItem(at: config)
        try manager.createSymbolicLink(at: config, withDestinationURL: outside)
        try rejects { _ = try files.readObsidianDailyNotes() }
        try require(try String(contentsOf: foreign, encoding: .utf8) == "外部配置", "配置访问不应触及库外内容")
        print("PASS iOS read-only Obsidian daily settings")
    }

    private static func verifyTrash(_ files: MobileVaultFiles, outside: URL) throws {
        let manager = FileManager.default
        let root = files.root
        let trash = root.appendingPathComponent(".trash", isDirectory: true)
        let raw = Data([0, 255, 18, 127])
        try require(try files.listTrash().isEmpty, "新知识库回收站应为空")
        try files.createDirectory("删除前")
        let path = "删除前/origin.json.png"
        try raw.write(to: root.appendingPathComponent(path))
        let revision = try files.fileRevision(path)
        try require(try files.trashItem(path, kind: .file, expected: "过期") == .conflict, "历史摘要删除了文件")
        try require(try files.listTrash().isEmpty, "失败删除留下可见垃圾桶")
        try require(try files.trashItem(path, kind: .file, expected: revision) == .moved, "文件无法移入回收站")
        let managed = try unwrap(files.listTrash().first, "缺少新回收条目")
        try require(managed.id.hasPrefix("cr-") && managed.id == managed.id.lowercased() && managed.originalPath == path &&
                    managed.kind == .file && managed.name == "origin.json.png" && managed.deletedAt > 0, "新回收条目字段异常")
        let bucket = trash.appendingPathComponent(managed.id, isDirectory: true)
        let origin = try Data(contentsOf: bucket.appendingPathComponent("origin.json"))
        let metadata = try unwrap(JSONSerialization.jsonObject(with: origin) as? [String: Any], "回收元数据无效")
        try require(Set(metadata.keys) == ["originalPath", "deletedAt"] && metadata["originalPath"] as? String == path,
                    "回收目录磁盘格式不兼容")
        try require(try Data(contentsOf: bucket.appendingPathComponent("item/origin.json.png")) == raw, "回收改变原字节")
        try Data("占用".utf8).write(to: root.appendingPathComponent(path))
        try require(try files.restoreTrashItem(managed.id) == .conflict, "恢复覆盖同名原件")
        try require(try files.restoreTrashItem(managed.id, directory: "") == .restored("origin.json.png"), "不能显式恢复到库根")
        try require(try files.restoreTrashItem(managed.id) == .missing, "恢复后条目仍然存在")

        try files.createDirectory("删除前/item")
        try files.createDirectory("删除前/item/空目录")
        try raw.write(to: root.appendingPathComponent("删除前/item/未知文件.custom"))
        let identity = try files.directoryIdentity("删除前/item")
        try require(try files.trashItem("删除前/item", kind: .directory, expected: identity) == .moved, "目录无法移入回收站")
        let directory = try unwrap(files.listTrash().first, "缺少目录回收条目")
        try manager.moveItem(at: root.appendingPathComponent("删除前"), to: root.appendingPathComponent("已改名"))
        try rejects { _ = try files.restoreTrashItem(directory.id) }
        try require(try files.restoreTrashItem(directory.id, directory: "已改名") == .restored("已改名/item"), "无法改选现有目录恢复")
        try require(try files.directoryIdentity("已改名/item") == identity, "恢复改变目录身份")
        try require(try manager.contentsOfDirectory(atPath: root.appendingPathComponent("已改名/item/空目录").path).isEmpty,
                    "恢复丢失空目录")
        try require(try Data(contentsOf: root.appendingPathComponent("已改名/item/未知文件.custom")) == raw, "恢复改变未知文件字节")

        let oldId = UUID().uuidString
        let old = trash.appendingPathComponent(oldId, isDirectory: true)
        try manager.createDirectory(at: old, withIntermediateDirectories: false)
        try raw.write(to: old.appendingPathComponent("未知类型.blob"))
        let corrupt = trash.appendingPathComponent("cr-\(UUID().uuidString.lowercased())", isDirectory: true)
        try manager.createDirectory(at: corrupt.appendingPathComponent("item"), withIntermediateDirectories: true)
        try Data("{\"originalPath\":\"../Outside/escape\",\"deletedAt\":10}".utf8).write(to: corrupt.appendingPathComponent("origin.json"))
        try raw.write(to: corrupt.appendingPathComponent("item/escape"))
        let unsafeId = UUID().uuidString.lowercased()
        try manager.createSymbolicLink(at: trash.appendingPathComponent(unsafeId), withDestinationURL: outside)
        let empty = trash.appendingPathComponent("cr-\(UUID().uuidString.lowercased())", isDirectory: true)
        try manager.createDirectory(at: empty, withIntermediateDirectories: false)
        let oldItems = try files.listTrash()
        try require(oldItems.count == 1 && oldItems[0].id == oldId && oldItems[0].originalPath == nil && oldItems[0].deletedAt > 0,
                    "旧条目未兼容，或不安全条目泄漏到列表")
        try rejects { _ = try files.restoreTrashItem(oldId) }
        try rejects { _ = try files.restoreTrashItem(oldId, directory: "链接目录") }
        try rejects { _ = try files.restoreTrashItem("../Outside", directory: "") }
        try require(try files.restoreTrashItem(unsafeId, directory: "") == .missing, "恢复使用了指向库外的垃圾桶")
        try require(try files.restoreTrashItem(oldId, directory: "") == .restored("未知类型.blob"), "旧条目无法恢复到选定位置")
        try require(try Data(contentsOf: root.appendingPathComponent("未知类型.blob")) == raw, "旧条目恢复丢失字节")

        let flatName = "\u{0301}origin.json"
        let flatID = "\(UUID().uuidString.lowercased())-\(flatName)"
        try raw.write(to: trash.appendingPathComponent(flatID))
        try raw.write(to: trash.appendingPathComponent("任意名称-origin.json"))
        let flatItems = try files.listTrash()
        try require(flatItems.count == 1 && flatItems[0].id == flatID && flatItems[0].name == flatName &&
                    flatItems[0].kind == .file && flatItems[0].originalPath == nil, "未按桌面旧布局准确识别原名")
        try rejects { _ = try files.restoreTrashItem(flatID) }
        try require(try files.restoreTrashItem(flatID, directory: "") == .restored(flatName), "无法恢复桌面平面格式")
        try require(try Data(contentsOf: root.appendingPathComponent(flatName)) == raw, "桌面平面格式恢复丢失原始字节")
        print("PASS iOS vault trash and restore")
    }

    private static func verifyTrashRace(_ files: MobileVaultFiles, occupied: Bool) throws {
        let path = "manual-trash.md"
        let origin = files.root.appendingPathComponent(path)
        try Data("start".utf8).write(to: origin)
        let revision = try files.fileRevision(path)
        if occupied {
            do {
                _ = try files.trashItem(path, kind: .file, expected: revision)
                throw Failure("原位置被抢占时未报告恢复路径")
            } catch MobileVaultError.relocationInterrupted {}
            try require(try Data(contentsOf: origin) == Data("third".utf8), "抢占原位置的文件被覆盖")
            let record = try unwrap(files.listTrash().first, "回收站缺少可恢复的外部修改")
            try files.createDirectory("恢复")
            try require(try files.restoreTrashItem(record.id, directory: "恢复") == .restored("恢复/\(path)"),
                        "无法在改选位置恢复外部修改")
            try require(try Data(contentsOf: files.root.appendingPathComponent("恢复/\(path)")) == Data("other".utf8),
                        "恢复字节与实际移出原件不一致")
        } else {
            try require(try files.trashItem(path, kind: .file, expected: revision) == .conflict, "删除忽略了发布窗口外部写入")
            try require(try Data(contentsOf: origin) == Data("other".utf8), "外部修改未安全回到原路径")
            try require(try files.listTrash().isEmpty, "回迁后仍留下可见回收条目")
        }
        print("PASS iOS manual trash race \(occupied ? "origin occupied" : "rollback")")
    }

    private static func verifyDirectoryRelocation(_ files: MobileVaultFiles) throws {
        let manager = FileManager.default
        let root = files.root
        let identity = try files.directoryIdentity("资料")
        let unknown = Data([0, 255, 128, 13, 10])
        try unknown.write(to: root.appendingPathComponent("资料/空目录/未识别.bin"))
        try files.createDirectory("资料/空目录/更深的空目录")
        try require(try files.directoryIdentity("资料") == identity, "修改子项后原目录身份不稳定")

        for path in ["", "../Outside", "/资料", "资料/./空目录", ".隐藏", "链接目录", "不显示", "缺失"] {
            try rejects { _ = try files.directoryIdentity(path) }
        }
        for target in ["资料/空目录/资料", "链接目录/资料", ".隐藏/资料", "存档/不同名", "", "../Outside/资料"] {
            try rejects { _ = try files.relocateDirectory("资料", target: target, expectedIdentity: identity) }
        }
        try require(try files.relocateDirectory("资料", target: "存档", expectedIdentity: identity) == .conflict,
                    "已有空目录被覆盖")
        try unknown.write(to: root.appendingPathComponent("占用"))
        try require(try files.relocateDirectory("资料", target: "占用", expectedIdentity: identity) == .conflict,
                    "已有未知类型文件被覆盖")
        try require(try Data(contentsOf: root.appendingPathComponent("占用")) == unknown, "占用文件字节被修改")

        try require(try files.relocateDirectory("资料", target: "资料.归档", expectedIdentity: "旧身份") == .conflict,
                    "过期目录身份未被拒绝")
        try require(try files.relocateDirectory("资料", target: "资料.归档", expectedIdentity: identity) == .moved,
                    "同目录改名失败")
        let target = "存档/资料.归档"
        try require(try files.relocateDirectory("资料.归档", target: target, expectedIdentity: identity) == .moved,
                    "跨目录移动失败")
        try require(try files.directoryIdentity(target) == identity, "移动后没有保留原目录身份")
        try require(try Data(contentsOf: root.appendingPathComponent("\(target)/空目录/未识别.bin")) == unknown,
                    "移动未保留嵌套未知文件的原字节")
        try require(try manager.contentsOfDirectory(atPath: root.appendingPathComponent("\(target)/空目录/更深的空目录").path).isEmpty,
                    "移动未保留嵌套空目录")
        try require(try files.relocateDirectory("资料.归档", target: target, expectedIdentity: identity) == .conflict,
                    "缺失源应返回冲突")

        try files.createDirectory("资料")
        let replacement = try files.directoryIdentity("资料")
        try require(replacement != identity, "在同路径重建目录后误识别为原目录")
        try require(try files.relocateDirectory("资料", target: "新位置", expectedIdentity: identity) == .conflict,
                    "过期身份搬走了同路径新目录")
        try require(try manager.contentsOfDirectory(atPath: root.appendingPathComponent("资料").path).isEmpty,
                    "待移动的空目录已变化")
        try require(try files.relocateDirectory("资料", target: "新位置", expectedIdentity: replacement) == .moved,
                    "空目录改名失败")
        try require(try files.directoryIdentity("新位置") == replacement, "空目录改名改变身份")
    }

    private static func verifyDirectoryRace(_ files: MobileVaultFiles, occupied: Bool) throws {
        let root = files.root
        try files.createDirectory("dir-race")
        let identity = try files.directoryIdentity("dir-race")
        try Data("original".utf8).write(to: root.appendingPathComponent("dir-race/item"))
        try require(try files.relocateDirectory("dir-race", target: "dir-moved", expectedIdentity: identity) == .conflict,
                    "发布窗口的外部目录变化未触发冲突")
        let original = occupied ? "dir-race/item" : "dir-displaced/item"
        let occupant = occupied ? "dir-moved/item" : "dir-race/item"
        try require(try Data(contentsOf: root.appendingPathComponent(original)) == Data("original".utf8), "原目录内容未保留")
        try require(try Data(contentsOf: root.appendingPathComponent(occupant)) == Data("third".utf8), "外部目录内容未保留")
        print("PASS iOS vault directory relocation \(occupied ? "target occupied" : "source replaced") race")
    }

    private static func verifyBinaryRevision(_ files: MobileVaultFiles) throws {
        let original = "媒体.PNG"
        let moved = "存档/媒体.PNG"
        let source = files.root.appendingPathComponent(original)
        let bytes = Data((0..<(2 * 256 * 1_024 + 3)).map { UInt8(truncatingIfNeeded: $0) })
        try bytes.write(to: source)
        let expected = SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
        try require(try files.fileRevision(original) == expected, "多分块非 UTF-8 附件的 SHA-256 不正确")
        var altered = bytes
        altered[altered.count - 1] ^= 1
        try altered.write(to: source)
        try require(try files.relocate(original, target: moved, expectedRevision: expected) == .conflict,
                    "同大小附件替换后仍可使用之前的修订号移动")
        try bytes.write(to: source)
        try require(try files.relocate(original, target: moved, expectedRevision: expected) == .moved,
                    "无法按附件修订号移动同一原件")
        try require(try files.fileRevision(moved) == expected, "原件移动后的 SHA-256 变化")
    }

    private static func verifyRevisionRace(_ files: MobileVaultFiles) throws {
        let source = files.root.appendingPathComponent("revision-race.png")
        try Data("start".utf8).write(to: source)
        try rejects { _ = try files.fileRevision("revision-race.png") }
        try require(try Data(contentsOf: source) == Data("third".utf8), "竞态回归未在读取过程中替换路径")
        try require(try Data(contentsOf: files.root.appendingPathComponent("old-revision.png")) == Data("start".utf8),
                    "换出的原件未保留")
        print("PASS iOS vault revision race")
    }

    private static func verifyRelocationRace(_ files: MobileVaultFiles) throws {
        let source = files.root.appendingPathComponent("cas-race.md")
        let target = files.root.appendingPathComponent("moved.md")
        try Data("start".utf8).write(to: source)
        let revision = try files.read("cas-race.md").revision
        try require(try files.relocate("cas-race.md", target: "moved.md", expectedRevision: revision) == .conflict,
                    "移动前的外部写入未触发冲突")
        try require(try Data(contentsOf: source) == Data("other".utf8), "外部改动未回到原位置")
        try require(!FileManager.default.fileExists(atPath: target.path), "回迁成功后目标路径仍有副本")
        print("PASS iOS vault relocation race")
    }

    private struct Failure: LocalizedError {
        let errorDescription: String?
        init(_ message: String) { errorDescription = message }
    }

    private static func require(_ condition: @autoclosure () throws -> Bool, _ message: String) throws {
        guard try condition() else { throw Failure(message) }
    }

    private static func unwrap<T>(_ value: T?, _ message: String) throws -> T {
        guard let value else { throw Failure(message) }
        return value
    }

    private static func rejects(_ operation: () throws -> Void) throws {
        do { try operation() } catch { return }
        throw Failure("未拒绝非法文件操作")
    }
}
