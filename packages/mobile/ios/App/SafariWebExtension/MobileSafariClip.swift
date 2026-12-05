import CoreFoundation
import Foundation

enum MobileSafariClip {
    private static let maxBytes = 4 * 1_024 * 1_024
    private static let fields: Set<String> = ["version", "id", "title", "url", "mode", "markdown", "capturedAt"]

    static func handle(_ message: Any?, in inbox: @autoclosure () throws -> MobileSharedInbox) -> NSDictionary {
        guard let message = message as? [String: Any], message.count == 1, let body = message["body"] as? String else {
            return ["status": 400]
        }
        guard body.utf8.count <= maxBytes else { return ["status": 413] }
        guard let clip = autoreleasepool(invoking: { parse(body) }) else { return ["status": 400] }
        do {
            let inbox = try inbox()
            if let saved = try inbox.item(clip.id) { return receipt(saved, for: clip) }
            do {
                let draft = try inbox.begin(id: clip.id)
                _ = try draft.publish(title: clip.title, text: clip.text, url: clip.url, createdAt: clip.createdAt,
                                      origin: "web-clipper", clipMode: clip.clipMode, clipDestination: clip.destination)
                return ["status": 201, "id": clip.id]
            } catch let error as POSIXError where error.code == .EEXIST {
                // 发布用独占改名。并发请求输了竞态后只核对已完成的条目。
                guard let saved = try inbox.item(clip.id) else { return ["status": 409] }
                return receipt(saved, for: clip)
            }
        } catch let error as POSIXError where error.code == .ENOSPC || error.code == .EDQUOT {
            return ["status": 507]
        } catch let error as CocoaError where error.code == .fileWriteOutOfSpace {
            return ["status": 507]
        } catch {
            return ["status": 503]
        }
    }

    private struct Clip {
        let id: String
        let title: String
        let url: String
        let text: String?
        let clipMode: String
        let createdAt: Int64
        let destination: MobileSharedInbox.ClipDestination?
    }

    private static func parse(_ body: String) -> Clip? {
        guard let object = (try? JSONSerialization.jsonObject(with: Data(body.utf8))) as? [String: Any],
              Set(object.keys).subtracting(["destination"]) == fields, integer(object["version"]) == 1,
              let id = object["id"] as? String, UUID(uuidString: id)?.uuidString.lowercased() == id,
              let title = object["title"] as? String, title.utf16.count <= 512,
              !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, !title.utf16.contains(0),
              let rawUrl = object["url"] as? String, let url = webURL(rawUrl),
              let mode = object["mode"] as? String, ["link", "article", "selection"].contains(mode),
              let markdown = object["markdown"] as? String, !markdown.utf16.contains(0),
              mode == "link" || !markdown.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              let capturedAt = integer(object["capturedAt"]), (1...8_640_000_000_000_000).contains(capturedAt) else { return nil }
        var destination: MobileSharedInbox.ClipDestination?
        if let rawDestination = object["destination"] {
            guard let fields = rawDestination as? [String: String],
                  let parsed = try? MobileSharedInbox.ClipDestination(fields: fields) else { return nil }
            destination = parsed
        }
        return Clip(id: id, title: title, url: url, text: markdown.isEmpty ? nil : markdown, clipMode: mode, createdAt: capturedAt,
                    destination: destination)
    }

    private static func integer(_ raw: Any?) -> Int64? {
        guard let value = raw as? NSNumber, CFGetTypeID(value) != CFBooleanGetTypeID(),
              let number = Int64(exactly: value.doubleValue), number.magnitude <= 9_007_199_254_740_991 else { return nil }
        return number
    }

    private static func webURL(_ raw: String) -> String? {
        guard raw.utf16.count <= 4_096, !raw.utf16.contains(where: { $0 <= 32 || (127...159).contains($0) || $0 == 92 }),
              var parts = URLComponents(string: raw), let scheme = parts.scheme?.lowercased(),
              (scheme == "http" || scheme == "https"), raw.lowercased().hasPrefix(scheme + "://"),
              let host = parts.percentEncodedHost, !host.isEmpty, parts.user == nil, parts.password == nil,
              parts.port.map({ (0...65_535).contains($0) }) ?? true else { return nil }
        parts.scheme = scheme
        parts.percentEncodedHost = host.lowercased()
        if (scheme == "https" && parts.port == 443) || (scheme == "http" && parts.port == 80) { parts.port = nil }
        if parts.percentEncodedPath.isEmpty { parts.percentEncodedPath = "/" }
        guard let sanitized = parts.url?.absoluteString, sanitized.utf16.count <= 4_096 else { return nil }
        return sanitized
    }

    private static func receipt(_ item: MobileSharedInbox.Item, for clip: Clip) -> NSDictionary {
        // Swift 字符串会视 NFC/NFD 为相等；剪藏 Markdown 需要逐字节重试一致。
        guard item.origin == "web-clipper", item.clipMode == clip.clipMode, item.createdAt == clip.createdAt,
              item.clipDestination == clip.destination,
              item.title?.utf8.elementsEqual(clip.title.utf8) == true, item.url?.utf8.elementsEqual(clip.url.utf8) == true,
              item.text.map({ clip.text?.utf8.elementsEqual($0.utf8) == true }) ?? (clip.text == nil) else {
            return ["status": 409]
        }
        return ["status": 200, "id": clip.id]
    }
}
