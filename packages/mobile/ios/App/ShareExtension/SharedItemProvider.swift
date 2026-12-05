import Foundation
import UniformTypeIdentifiers

enum SharedItemProvider {
    static func save(_ items: [NSExtensionItem], into inbox: MobileSharedInbox) async throws {
        let draft = try inbox.begin()
        var title: String?
        var texts: [String] = []
        var urls: [String] = []
        for item in items {
            if title == nil { title = item.attributedTitle?.string }
            append(item.attributedContentText?.string, to: &texts)
            for provider in item.attachments ?? [] {
                let identifiers = provider.registeredTypeIdentifiers
                let fileType = originalFileType(identifiers)
                if identifiers.contains(UTType.fileURL.identifier) {
                    do {
                        try await copyFileURL(provider, using: fileType, into: draft)
                    } catch {
                        guard let fileType else { throw error }
                        try await copyFileRepresentation(provider, type: fileType, into: draft)
                    }
                    continue
                }
                let urlType = identifiers.first { UTType($0)?.conforms(to: .url) == true }
                let textType = identifiers.first { UTType($0)?.conforms(to: .plainText) == true }
                if let fileType, urlType == nil, textType == nil || isNamedFile(provider, representation: fileType) {
                    try await copyFileRepresentation(provider, type: fileType, into: draft)
                    continue
                }
                guard urlType != nil || textType != nil else { throw ShareInboxError.invalid }
                if let urlType {
                    let value = try await load(provider, as: urlType)
                    if let url = urlValue(value), url.scheme != nil, !url.isFileURL {
                        append(url.absoluteString, to: &urls)
                    } else if textType == nil {
                        throw ShareInboxError.invalid
                    }
                }
                if let textType {
                    guard let text = stringValue(try await load(provider, as: textType)) else { throw ShareInboxError.invalid }
                    append(text, to: &texts)
                }
            }
        }
        for resource in urls.dropFirst() { append(resource, to: &texts) }
        _ = try draft.publish(title: title, text: texts.isEmpty ? nil : texts.joined(separator: "\n\n"), url: urls.first)
    }

    private static func originalFileType(_ identifiers: [String]) -> UTType? {
        let types = identifiers.compactMap { UTType($0) }
        if let specific = types.first(where: { type in
            type != .data && (type.conforms(to: .data) || type.conforms(to: .content)) &&
                !type.conforms(to: .url) && !type.conforms(to: .directory) && !type.conforms(to: .package)
        }) { return specific }
        guard !types.contains(where: { $0.conforms(to: .directory) || $0.conforms(to: .package) }) else { return nil }
        return types.first { $0 == .data } ?? types.first { $0 == .item }
    }

    private static func isNamedFile(_ provider: NSItemProvider, representation: UTType) -> Bool {
        guard let name = provider.suggestedName,
              let type = UTType(filenameExtension: (name as NSString).pathExtension) else { return false }
        return type.conforms(to: representation) || representation.conforms(to: type)
    }

    private static func copyFileURL(_ provider: NSItemProvider, using type: UTType?, into draft: MobileSharedInbox.Draft) async throws {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            provider.loadItem(forTypeIdentifier: UTType.fileURL.identifier, options: nil) { data, error in
                do {
                    guard let url = urlValue(data), url.isFileURL else { throw error ?? ShareInboxError.invalid }
                    try copy(url, suggested: nil, type: type, into: draft)
                    continuation.resume()
                } catch {
                    continuation.resume(throwing: error)
                }
            }
        }
    }

    private static func copyFileRepresentation(_ provider: NSItemProvider, type: UTType, into draft: MobileSharedInbox.Draft) async throws {
        let suggested = provider.suggestedName
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            provider.loadFileRepresentation(forTypeIdentifier: type.identifier) { url, error in
                do {
                    guard let url else { throw error ?? ShareInboxError.invalid }
                    // 系统会在回调返回后回收临时文件，因此直接在回调内完成复制。
                    try copy(url, suggested: suggested, type: type, into: draft)
                    continuation.resume()
                } catch {
                    continuation.resume(throwing: error)
                }
            }
        }
    }

    private static func copy(_ url: URL, suggested: String?, type: UTType?, into draft: MobileSharedInbox.Draft) throws {
        let filename = url.lastPathComponent
        let suffix = url.pathExtension.isEmpty ? type?.preferredFilenameExtension : url.pathExtension
        let preferred = suggested.flatMap { name -> String? in
            let full = (name as NSString).pathExtension.isEmpty && suffix != nil ? "\(name).\(suffix ?? "")" : name
            return MobileSharedInbox.validName(full) ? full : nil
        }
        let fallback = suffix.map { "附件.\($0)" }
        let name = preferred ?? ([filename, fallback ?? "附件"].first(where: MobileSharedInbox.validName) ?? "附件")
        let mimeType = UTType(filenameExtension: (name as NSString).pathExtension)?.preferredMIMEType ?? type?.preferredMIMEType
        _ = try draft.addFile(from: url, name: name, mimeType: mimeType)
    }

    private static func load(_ provider: NSItemProvider, as identifier: String) async throws -> NSSecureCoding? {
        try await withCheckedThrowingContinuation { continuation in
            provider.loadItem(forTypeIdentifier: identifier, options: nil) { result, error in
                if let error { continuation.resume(throwing: error) } else { continuation.resume(returning: result) }
            }
        }
    }

    private static func urlValue(_ value: NSSecureCoding?) -> URL? {
        (value as? URL) ?? stringValue(value).flatMap { URL(string: $0) }
    }

    private static func stringValue(_ value: NSSecureCoding?) -> String? {
        if let text = value as? String { return text }
        if let url = value as? URL, !url.isFileURL { return url.absoluteString }
        if let text = value as? NSAttributedString { return text.string }
        if let data = value as? Data { return String(data: data, encoding: .utf8) ?? String(data: data, encoding: .utf16) }
        return nil
    }

    private static func append(_ value: String?, to values: inout [String]) {
        guard let value, !value.isEmpty, !values.contains(value) else { return }
        values.append(value)
    }
}
