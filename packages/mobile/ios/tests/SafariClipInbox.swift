import Foundation

@main
struct SafariClipInboxTests {
    static func main() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let inbox = MobileSharedInbox(root: root)
        let id = UUID().uuidString.lowercased()
        let markdown = "# 截取\r\n\r\nCafe\u{301}  \r\n"
        let payload = input(id: id, markdown: markdown)
        try check(MobileSafariClip.handle(try message(payload), in: inbox) == ["status": 201, "id": id] as NSDictionary)
        try check(MobileSafariClip.handle(try message(payload), in: inbox) == ["status": 200, "id": id] as NSDictionary)
        var equivalentSource = payload
        equivalentSource["url"] = "HTTPS://EXAMPLE.TEST:443/note#heading"
        try check(MobileSafariClip.handle(try message(equivalentSource), in: inbox)["status"] as? Int == 200)
        var changedTime = payload
        changedTime["capturedAt"] = 1_765_000_000_001 as Int64
        try check(MobileSafariClip.handle(try message(changedTime), in: inbox)["status"] as? Int == 409)
        try check(MobileSafariClip.handle(try message(input(id: id, markdown: markdown.precomposedStringWithCanonicalMapping)), in: inbox)["status"] as? Int == 409)
        let item = try inbox.item(id)
        try check(item?.title == "页面" && item?.url == "https://example.test/note#heading" && item?.createdAt == 1_765_000_000_000)
        try check(item?.origin == "web-clipper" && item?.clipMode == "selection" && item?.files.isEmpty == true)
        try check(item?.text?.utf8.elementsEqual(markdown.utf8) == true)

        var link = input(id: UUID().uuidString.lowercased(), markdown: "")
        link["mode"] = "link"
        try check(MobileSafariClip.handle(try message(link), in: inbox)["status"] as? Int == 201)
        try check(inbox.item(link["id"] as! String)?.text == nil)
        let templateId = UUID().uuidString.lowercased()
        var template = input(id: templateId, markdown: markdown)
        template["mode"] = "link"
        try check(MobileSafariClip.handle(try message(template), in: inbox)["status"] as? Int == 201)
        try check(inbox.item(templateId)?.text?.utf8.elementsEqual(markdown.utf8) == true)
        try check(MobileSafariClip.handle(try message(template), in: inbox)["status"] as? Int == 200)
        template["markdown"] = markdown.precomposedStringWithCanonicalMapping
        try check(MobileSafariClip.handle(try message(template), in: inbox)["status"] as? Int == 409)
        template["markdown"] = ""
        try check(MobileSafariClip.handle(try message(template), in: inbox)["status"] as? Int == 409)

        for patch: [String: Any] in [["mode": "other"], ["url": "https://me:secret@example.test/"], ["url": "file:///sample"],
                                    ["url": "https:\\example.test/"], ["url": "https:///"], ["id": id.uppercased()],
                                    ["capturedAt": true], ["capturedAt": 0], ["capturedAt": 12.5], ["capturedAt": 8_640_000_000_000_001 as Int64],
                                    ["version": true], ["version": 2], ["markdown": ""], ["markdown": " \n"],
                                    ["title": String(repeating: "🎙", count: 257)], ["attachmentPath": "/"], ["mode": "link", "markdown": "含\u{0000}空字节"]] {
            try check(MobileSafariClip.handle(try message(payload.merging(patch) { _, replacement in replacement }), in: inbox)["status"] as? Int == 400)
        }
        try check(MobileSafariClip.handle(["body": String(repeating: "字", count: 1_400_000)], in: inbox)["status"] as? Int == 413)
        try check(MobileSafariClip.handle(["body": "{}", "targetPath": "/"], in: inbox)["status"] as? Int == 400)
        try check(inbox.list().count == 3)

        let raceId = UUID().uuidString.lowercased()
        let same = try message(input(id: raceId, markdown: "原文"))
        let statuses = Results()
        DispatchQueue.concurrentPerform(iterations: 24) { _ in
            statuses.add(MobileSafariClip.handle(same, in: inbox)["status"] as? Int ?? 0)
        }
        try check(statuses.values.filter { $0 == 201 }.count == 1 && statuses.values.filter { $0 == 200 }.count == 23)
        try check(inbox.item(raceId)?.text == "原文")

        let competingId = UUID().uuidString.lowercased()
        let requests = try ["# 链接模板\r\n", ""].map { markdown in
            var contender = input(id: competingId, markdown: markdown)
            contender["mode"] = "link"
            return try message(contender)
        }
        let competing = Results()
        DispatchQueue.concurrentPerform(iterations: requests.count) { index in
            competing.add(MobileSafariClip.handle(requests[index], in: inbox)["status"] as? Int ?? 0)
        }
        try check(competing.values.sorted() == [201, 409])
        try check(inbox.list().count == 5)
        let longId = UUID().uuidString.lowercased()
        let longBody = String(repeating: "e\u{301}", count: 8_200)
        try check(MobileSafariClip.handle(try message(input(id: longId, markdown: longBody)), in: inbox)["status"] as? Int == 201)
        let preview = try inbox.list().first { $0.id == longId }
        try check(preview?.textTruncated == true && preview?.text?.count == 8_192)
        try check(inbox.item(longId)?.text == longBody && inbox.item(longId)?.textTruncated == nil)
        try check(MobileSafariClip.handle(try message(input(id: longId, markdown: longBody)), in: inbox)["status"] as? Int == 200)
        let largeCharacterId = UUID().uuidString.lowercased()
        let largeCharacter = "e" + String(repeating: "\u{301}", count: 33_000)
        try check(MobileSafariClip.handle(try message(input(id: largeCharacterId, markdown: "# " + largeCharacter)), in: inbox)["status"] as? Int == 201)
        let bounded = try inbox.list().first { $0.id == largeCharacterId }
        try check(bounded?.textTruncated == true && bounded?.text == "# ")
        let legacyId = UUID().uuidString.lowercased()
        let legacy = try inbox.begin(id: legacyId)
        _ = try legacy.publish(title: "旧分享", text: "旧分享正文", url: nil)
        try check(MobileSafariClip.handle(try message(input(id: legacyId, markdown: "不会覆盖旧分享")), in: inbox)["status"] as? Int == 409)
        try check(inbox.item(legacyId)?.text == "旧分享正文")
        let hintId = UUID().uuidString.lowercased()
        var hinted = input(id: hintId, markdown: "模板目标")
        hinted["destination"] = ["kind": "note", "path": "收集/Cafe\u{301}.md", "placement": "top"]
        try check(MobileSafariClip.handle(try message(hinted), in: inbox)["status"] as? Int == 201)
        try check(inbox.item(hintId)?.clipDestination?.fields["path"]?.utf8.elementsEqual("收集/Cafe\u{301}.md".utf8) == true)
        try check(inbox.list().first(where: { $0.id == hintId })?.clipDestination?.fields["placement"] == "top")
        try check(inbox.item(id)?.clipDestination == nil)
        try check(MobileSafariClip.handle(try message(hinted), in: inbox)["status"] as? Int == 200)
        hinted["destination"] = ["kind": "note", "path": "收集/Café.md", "placement": "top"]
        try check(MobileSafariClip.handle(try message(hinted), in: inbox)["status"] as? Int == 409)
        hinted.removeValue(forKey: "destination")
        try check(MobileSafariClip.handle(try message(hinted), in: inbox)["status"] as? Int == 409)
        for invalid: Any in [NSNull(), ["kind": "new", "directory": ""], ["kind": "new", "directory": "a//b"],
            ["kind": "new", "directory": "a/.b"], ["kind": "new", "directory": "/abs"], ["kind": "new", "directory": "a/b "],
            ["kind": "new", "directory": "a/\u{009F}"], ["kind": "new", "directory": "a/\(String(repeating: "字", count: 86))"],
            ["kind": "note", "path": "a\\b.md", "placement": "top"], ["kind": "note", "path": "a.txt", "placement": "top"],
            ["kind": "note", "path": "a?.md", "placement": "top"], ["kind": "daily", "placement": "elsewhere"],
            ["kind": "daily", "placement": "bottom", "day": "2026-12-05"]] {
            hinted["destination"] = invalid
            try check(MobileSafariClip.handle(try message(hinted), in: inbox)["status"] as? Int == 400)
        }
        let rootId = UUID().uuidString.lowercased()
        var rootHint = input(id: rootId, markdown: "根目录")
        rootHint["destination"] = ["kind": "new"]
        let diaryId = UUID().uuidString.lowercased()
        var diaryHint = input(id: diaryId, markdown: "日记")
        diaryHint["destination"] = ["kind": "daily", "placement": "bottom"]
        try check(MobileSafariClip.handle(try message(rootHint), in: inbox)["status"] as? Int == 201)
        try check(MobileSafariClip.handle(try message(diaryHint), in: inbox)["status"] as? Int == 201)
        try check(inbox.item(rootId)?.clipDestination?.fields == ["kind": "new"])
        try check(inbox.item(diaryId)?.clipDestination?.fields == ["kind": "daily", "placement": "bottom"])
        let manifest = root.appendingPathComponent(diaryId).appendingPathComponent("manifest.json")
        var persisted = try JSONSerialization.jsonObject(with: Data(contentsOf: manifest)) as! [String: Any]
        persisted["clipDestination"] = ["kind": "daily", "placement": "bottom", "day": "2026-12-05"]
        try JSONSerialization.data(withJSONObject: persisted).write(to: manifest)
        try check(!inbox.list().contains(where: { $0.id == diaryId }))
        try check(FileManager.default.contentsOfDirectory(atPath: root.path).allSatisfy { !$0.hasPrefix(".") })
        print("iOS Safari 剪藏校验、精确内容重试与并发入箱通过")
    }

    private static func input(id: String, markdown: String) -> [String: Any] {
        ["version": 1, "id": id, "title": "页面", "url": "https://example.test/note#heading",
         "mode": "selection", "markdown": markdown, "capturedAt": 1_765_000_000_000 as Int64]
    }

    private static func message(_ object: [String: Any]) throws -> [String: String] {
        ["body": String(decoding: try JSONSerialization.data(withJSONObject: object), as: UTF8.self)]
    }

    private static func check(_ valid: @autoclosure () throws -> Bool, line: Int = #line) throws {
        guard try valid() else { throw NSError(domain: "SafariClipInboxTests", code: line) }
    }

    private final class Results: @unchecked Sendable {
        private let lock = NSLock()
        private(set) var values: [Int] = []

        func add(_ value: Int) {
            lock.lock()
            defer { lock.unlock() }
            values.append(value)
        }
    }
}
