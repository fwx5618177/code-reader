import Foundation

struct MobileVaultSelection {
    struct Folder {
        let id: String
        let name: String
    }

    private struct Selection: Codable {
        let id: String
        var bookmark: Data

        func resolve() throws -> (url: URL, stale: Bool) {
            var stale = false
            let url = try URL(resolvingBookmarkData: bookmark, options: [.withoutUI, .withoutImplicitStartAccessing],
                              relativeTo: nil, bookmarkDataIsStale: &stale)
            return (url, stale)
        }
    }

    func select(_ url: URL) throws -> Folder {
        try withScope(url) {
            try MobileVaultFiles(root: url).verifyFolder()
            let bookmark = try url.bookmarkData(options: .minimalBookmark,
                                                includingResourceValuesForKeys: nil, relativeTo: nil)
            var selections = try load([Selection]())
            let path = url.standardizedFileURL.path
            let previous = selections.firstIndex {
                (try? $0.resolve().url.standardizedFileURL.path) == path
            }
            let id = previous.map { selections.remove(at: $0).id } ?? UUID().uuidString
            selections.insert(Selection(id: id, bookmark: bookmark), at: 0)
            try save(selections)
            return Folder(id: id, name: url.lastPathComponent)
        }
    }

    func current() throws -> Folder? {
        let selections = try load([Selection]())
        guard let selected = selections.first else { return nil }
        return try? withAccess(selections) { url in
            try MobileVaultFiles(root: url).verifyFolder()
            return Folder(id: selected.id, name: url.lastPathComponent)
        }
    }

    func withFiles<T>(_ folderId: String, _ action: (MobileVaultFiles) throws -> T) throws -> T {
        let selections = try load([Selection]())
        guard selections.first?.id == folderId else { throw MobileVaultError.folderChanged }
        return try withAccess(selections) { try action(MobileVaultFiles(root: $0)) }
    }

    func chooseSync(_ folderId: String, url: URL) throws -> Folder {
        try withFiles(folderId) { vault in
            try withScope(url) {
                try MobileVaultFiles(root: url).verifyFolder()
                try MobileVaultSyncFiles.verifyDisjoint(vault.root, url)
                var selections = try load([String: Selection](), sync: true)
                let previous = selections[folderId]
                let previousPath = try? previous?.resolve().url.standardizedFileURL.path
                let id = previousPath == url.standardizedFileURL.path ? previous?.id ?? UUID().uuidString : UUID().uuidString
                let bookmark = try url.bookmarkData(options: .minimalBookmark,
                                                    includingResourceValuesForKeys: nil, relativeTo: nil)
                selections[folderId] = Selection(id: id, bookmark: bookmark)
                try save(selections, sync: true)
                return Folder(id: id, name: url.lastPathComponent)
            }
        }
    }

    func currentSync(_ folderId: String) throws -> Folder? {
        let current = try load([Selection]())
        guard current.first?.id == folderId else { throw MobileVaultError.folderChanged }
        do {
            return try withSyncRoots(folderId) { _, exchange, selection in
                Folder(id: selection.id, name: exchange.lastPathComponent)
            }
        } catch MobileVaultSyncError.missing {
            return nil
        } catch MobileVaultError.folderUnavailable {
            return nil
        } catch let error as CocoaError where error.code == .fileReadNoSuchFile || error.code == .fileNoSuchFile {
            return nil
        }
    }

    func withSyncFiles<T>(_ address: MobileVaultSyncAddress, _ action: (MobileVaultSyncFiles) throws -> T) throws -> T {
        switch address.role {
        case .vault:
            // 网络同步只使用已获得授权的知识库目录。
            return try withFiles(address.folderId) { try action(MobileVaultSyncFiles(root: $0.root)) }
        case .exchange:
            return try withSyncRoots(address.folderId) { vault, exchange, _ in
                try action(MobileVaultSyncFiles(root: exchange, counterpart: vault))
            }
        }
    }

    private func withSyncRoots<T>(_ folderId: String,
                                  _ action: (URL, URL, Selection) throws -> T) throws -> T {
        try withFiles(folderId) { vault in
            var selections = try load([String: Selection](), sync: true)
            guard var selection = selections[folderId] else { throw MobileVaultSyncError.missing }
            let (url, stale) = try selection.resolve()
            return try withScope(url) {
                try MobileVaultSyncFiles.verifyDisjoint(vault.root, url)
                if stale {
                    selection.bookmark = try url.bookmarkData(options: .minimalBookmark,
                                                              includingResourceValuesForKeys: nil, relativeTo: nil)
                    selections[folderId] = selection
                    try save(selections, sync: true)
                }
                return try action(vault.root, url, selection)
            }
        }
    }

    private func withAccess<T>(_ selections: [Selection], _ action: (URL) throws -> T) throws -> T {
        guard let selection = selections.first else { throw MobileVaultError.folderUnavailable }
        let (url, stale) = try selection.resolve()
        return try withScope(url) {
            if stale {
                var refreshed = selections
                refreshed[0].bookmark = try url.bookmarkData(options: .minimalBookmark,
                                                             includingResourceValuesForKeys: nil, relativeTo: nil)
                try save(refreshed)
            }
            return try action(url)
        }
    }

    private func withScope<T>(_ url: URL, _ action: () throws -> T) throws -> T {
        guard url.startAccessingSecurityScopedResource() else { throw MobileVaultError.folderUnavailable }
        defer { url.stopAccessingSecurityScopedResource() }
        return try action()
    }

    private func storageURL(sync: Bool) throws -> URL {
        try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                    appropriateFor: nil, create: true)
            .appendingPathComponent(sync ? "MobileVaultSyncSelections.plist" : "MobileVaultSelections.plist")
    }

    // 首项是当前目录，保留其他目录的书签以便再次选择时复用原 ID。
    private func load<T: Decodable>(_ empty: T, sync: Bool = false) throws -> T {
        let location = try storageURL(sync: sync)
        do {
            return try PropertyListDecoder().decode(T.self, from: Data(contentsOf: location))
        } catch let error as CocoaError where error.code == .fileReadNoSuchFile || error.code == .fileNoSuchFile {
            return empty
        }
    }

    private func save<T: Encodable>(_ selections: T, sync: Bool = false) throws {
        try PropertyListEncoder().encode(selections).write(to: storageURL(sync: sync), options: .atomic)
    }
}
