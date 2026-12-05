import Capacitor
import CoreFoundation
import UIKit
import UniformTypeIdentifiers

@objc(MobileVaultPlugin)
final class MobileVaultPlugin: CAPPlugin, CAPBridgedPlugin, UIDocumentPickerDelegate, UIAdaptivePresentationControllerDelegate {
    let identifier = "MobileVaultPlugin"
    let jsName = "MobileVault"
    let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "selectFolder", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "currentFolder", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "list", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "createDirectory", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "directoryIdentity", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "relocateDirectory", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "listTrash", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "trashItem", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "restoreTrashItem", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "relocate", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "fileRevision", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "read", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "listObsidianProfiles", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "readObsidianDailyNotes", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "readObsidianBookmarks", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "readObsidianAppearance", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "readSearchBatch", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "write", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "prepareAttachment", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "readAttachmentChunk", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "releaseAttachment", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "shareList", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "shareRead", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "shareCopyFile", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "shareRemove", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "selectSyncFolder", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "currentSyncFolder", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "readSyncCredentials", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "saveSyncCredentials", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "clearSyncCredentials", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "syncList", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "syncStat", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "syncOpenRead", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "syncReadChunk", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "syncOpenWrite", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "syncWriteChunk", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "syncCommitWrite", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "syncRelease", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "syncRemove", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "openExternal", returnType: CAPPluginReturnPromise)
    ]

    private enum PickerPurpose {
        case vault
        case sync(String)
    }

    private static let ioQueue = DispatchQueue(label: "com.codereader.mobile.vault", qos: .userInitiated)
    private static let attachments = MobileVaultAttachments()
    private static let syncTransfers = MobileVaultSyncTransfers()
    private static let syncCredentials = MobileVaultSyncCredentials()
    private let selections = MobileVaultSelection()
    private weak var picker: UIDocumentPickerViewController?
    private var pickerRequest: (call: CAPPluginCall, purpose: PickerPurpose)?

    @objc func selectFolder(_ call: CAPPluginCall) {
        presentFolderPicker(call, purpose: .vault)
    }

    @objc func selectSyncFolder(_ call: CAPPluginCall) {
        guard let folderId = call.getString("folderId") else {
            Self.reject(call, MobileVaultError.folderChanged)
            return
        }
        presentFolderPicker(call, purpose: .sync(folderId))
    }

    @objc func currentSyncFolder(_ call: CAPPluginCall) {
        guard let folderId = call.getString("folderId") else {
            Self.reject(call, MobileVaultError.folderChanged)
            return
        }
        run(call) { Self.folderResult(try self.selections.currentSync(folderId)) }
    }

    @objc func readSyncCredentials(_ call: CAPPluginCall) {
        withSyncCredentialScope(call) { scope in
            let target = try Self.syncCredentialTarget(call, scope: scope)
            guard let credentials = try Self.syncCredentials.read(target) else { return ["credentials": NSNull()] }
            var payload = ["passphrase": credentials.passphrase]
            payload["token"] = credentials.token
            return ["credentials": payload]
        }
    }

    @objc func saveSyncCredentials(_ call: CAPPluginCall) {
        withSyncCredentialScope(call) { scope in
            let target = try Self.syncCredentialTarget(call, scope: scope)
            let token = call.getString("token")
            guard let passphrase = call.getString("passphrase"), call.options["token"] == nil || token != nil else {
                throw MobileVaultSyncCredentials.Failure.invalid
            }
            try Self.syncCredentials.save(.init(passphrase: passphrase, token: token), for: target)
            return [:]
        }
    }

    @objc func clearSyncCredentials(_ call: CAPPluginCall) {
        withSyncCredentialScope(call) { scope in
            try Self.syncCredentials.clear(scope)
            return [:]
        }
    }

    @objc func syncList(_ call: CAPPluginCall) {
        withSyncFiles(call) { address, files in
            ["entries": try files.list(address.path).map(Self.entryResult)]
        }
    }

    @objc func syncStat(_ call: CAPPluginCall) {
        withSyncFiles(call) { address, files in
            let entry = try files.stat(address.path).map(Self.entryResult)
            return ["entry": entry as Any? ?? NSNull()]
        }
    }

    @objc func syncOpenRead(_ call: CAPPluginCall) {
        guard call.options["expected"] == nil || call.getString("expected") != nil else {
            Self.reject(call, MobileVaultSyncError.changed)
            return
        }
        let expected = call.getString("expected")
        withSyncFiles(call) { address, files in
            let read = try Self.syncTransfers.openRead(address, files: files, expected: expected)
            return ["token": read.token, "size": NSNumber(value: read.size)]
        }
    }

    @objc func syncReadChunk(_ call: CAPPluginCall) {
        guard let offset = Self.byteInteger(call.options["offset"]),
              let length = Self.byteInteger(call.options["length"]), let count = Int(exactly: length) else {
            Self.reject(call, MobileVaultSyncError.invalidRange)
            return
        }
        withSyncToken(call) { token in
            ["base64": try Self.syncTransfers.readChunk(token, offset: offset, length: count).base64EncodedString()]
        }
    }

    @objc func syncOpenWrite(_ call: CAPPluginCall) {
        let expected: MobileVaultSyncExpectation
        switch call.options["expected"] {
        case nil: expected = .any
        case is NSNull: expected = .missing
        case let stamp as String: expected = .matching(stamp)
        default:
            Self.reject(call, MobileVaultSyncError.changed)
            return
        }
        withSyncFiles(call) { address, files in
            ["token": try Self.syncTransfers.openWrite(address, files: files, expected: expected)]
        }
    }

    @objc func syncWriteChunk(_ call: CAPPluginCall) {
        let maxEncodedLength = (MobileVaultSyncTransfers.maxChunkSize + 2) / 3 * 4
        guard let offset = Self.byteInteger(call.options["offset"]), let base64 = call.getString("base64"),
              base64.utf8.count <= maxEncodedLength, let data = Data(base64Encoded: base64) else {
            Self.reject(call, MobileVaultSyncError.invalidRange)
            return
        }
        withSyncToken(call) { token in
            try Self.syncTransfers.writeChunk(token, offset: offset, data: data)
            return [:]
        }
    }

    @objc func syncCommitWrite(_ call: CAPPluginCall) {
        withSyncToken(call) { token in
            try Self.syncTransfers.commit(token) { address, publish in
                try self.selections.withSyncFiles(address, publish)
            }
            return [:]
        }
    }

    @objc func syncRelease(_ call: CAPPluginCall) {
        withSyncToken(call) { token in
            Self.syncTransfers.release(token)
            return [:]
        }
    }

    @objc func syncRemove(_ call: CAPPluginCall) {
        guard call.options["expected"] == nil || call.getString("expected") != nil else {
            Self.reject(call, MobileVaultSyncError.changed)
            return
        }
        let expected = call.getString("expected")
        withSyncFiles(call) { address, files in
            try files.remove(address.path, role: address.role, expected: expected)
            return [:]
        }
    }

    private func presentFolderPicker(_ call: CAPPluginCall, purpose: PickerPurpose) {
        DispatchQueue.main.async {
            guard self.pickerRequest == nil, let presenter = self.bridge?.viewController,
                  presenter.viewIfLoaded?.window != nil, presenter.presentedViewController == nil else {
                call.reject("当前无法打开文件夹选择器。")
                return
            }

            let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.folder], asCopy: false)
            picker.allowsMultipleSelection = false
            picker.delegate = self
            picker.presentationController?.delegate = self
            self.picker = picker
            self.pickerRequest = (call, purpose)
            presenter.present(picker, animated: true)
        }
    }

    @objc func currentFolder(_ call: CAPPluginCall) {
        run(call) { Self.folderResult(try self.selections.current()) }
    }

    @objc func list(_ call: CAPPluginCall) {
        withFiles(call) { files in
            let listing = try files.list()
            let entries = listing.files.map { entry -> [String: Any] in
                var file: [String: Any] = ["path": entry.path, "modified": entry.modified, "size": entry.size]
                if let created = entry.created { file["created"] = created }
                return file
            }
            return ["files": entries, "folders": listing.folders]
        }
    }

    @objc func createDirectory(_ call: CAPPluginCall) {
        guard let path = call.getString("path") else {
            Self.reject(call, MobileVaultError.invalidPath)
            return
        }
        withFiles(call) { files in
            try files.createDirectory(path)
            return [:]
        }
    }

    @objc func directoryIdentity(_ call: CAPPluginCall) {
        guard let path = call.getString("path") else {
            Self.reject(call, MobileVaultError.invalidPath)
            return
        }
        withFiles(call) { files in ["identity": try files.directoryIdentity(path)] }
    }

    @objc func relocateDirectory(_ call: CAPPluginCall) {
        guard let path = call.getString("path"), let target = call.getString("target"),
              let expectedIdentity = call.getString("expectedIdentity"), !expectedIdentity.isEmpty else {
            Self.reject(call, MobileVaultError.invalidPath)
            return
        }
        withFiles(call) { files in
            let outcome = try files.relocateDirectory(path, target: target, expectedIdentity: expectedIdentity)
            return ["outcome": outcome.rawValue]
        }
    }

    @objc func relocate(_ call: CAPPluginCall) {
        guard let path = call.getString("path"), let target = call.getString("target"),
              call.options["expectedRevision"] == nil || call.getString("expectedRevision") != nil else {
            Self.reject(call, MobileVaultError.invalidPath)
            return
        }
        let expected = call.getString("expectedRevision")
        withFiles(call) { files in
            let outcome = try files.relocate(path, target: target, expectedRevision: expected)
            return ["outcome": outcome.rawValue]
        }
    }

    @objc func listTrash(_ call: CAPPluginCall) {
        withFiles(call) { files in
            let items = try files.listTrash().map { item -> [String: Any] in
                ["id": item.id, "name": item.name, "kind": item.kind.rawValue,
                 "originalPath": item.originalPath as Any? ?? NSNull(), "deletedAt": item.deletedAt]
            }
            return ["items": items]
        }
    }

    @objc func trashItem(_ call: CAPPluginCall) {
        guard let path = call.getString("path"), let expected = call.getString("expected"),
              let kind = call.getString("kind").flatMap(MobileVaultTrash.Kind.init) else {
            Self.reject(call, MobileVaultError.invalidPath)
            return
        }
        withFiles(call) { files in
            ["outcome": try files.trashItem(path, kind: kind, expected: expected).rawValue]
        }
    }

    @objc func restoreTrashItem(_ call: CAPPluginCall) {
        guard let id = call.getString("id"), call.options["directory"] == nil || call.getString("directory") != nil else {
            Self.reject(call, MobileVaultError.invalidPath)
            return
        }
        let directory = call.getString("directory")
        withFiles(call) { files in
            switch try files.restoreTrashItem(id, directory: directory) {
            case .restored(let path): return ["outcome": "restored", "path": path]
            case .conflict: return ["outcome": "conflict"]
            case .missing: return ["outcome": "missing"]
            }
        }
    }

    @objc func read(_ call: CAPPluginCall) {
        guard let path = call.getString("path") else {
            call.reject(MobileVaultError.invalidPath.localizedDescription)
            return
        }
        withFiles(call) { files in Self.snapshotResult(try files.read(path)) }
    }

    @objc func listObsidianProfiles(_ call: CAPPluginCall) {
        withFiles(call) { files in ["profiles": try files.listObsidianProfiles()] }
    }

    @objc func readObsidianDailyNotes(_ call: CAPPluginCall) {
        let profile = call.getString("profile")
        withFiles(call) { files in
            ["text": try files.readObsidianDailyNotes(profile) as Any? ?? NSNull()]
        }
    }

    @objc func readObsidianBookmarks(_ call: CAPPluginCall) {
        let profile = call.getString("profile")
        withFiles(call) { files in
            ["text": try files.readObsidianBookmarks(profile) as Any? ?? NSNull()]
        }
    }

    @objc func readObsidianAppearance(_ call: CAPPluginCall) {
        let profile = call.getString("profile")
        withFiles(call) { files in
            ["text": try files.readObsidianAppearance(profile) as Any? ?? NSNull()]
        }
    }

    @objc func fileRevision(_ call: CAPPluginCall) {
        guard let path = call.getString("path") else {
            Self.reject(call, MobileVaultError.invalidPath)
            return
        }
        withFiles(call) { files in ["revision": try files.fileRevision(path)] }
    }

    @objc func readSearchBatch(_ call: CAPPluginCall) {
        guard let paths = call.options["paths"] as? [String], !paths.isEmpty, paths.count <= 20 else {
            call.reject("搜索读取批次无效。")
            return
        }
        withFiles(call) { files in
            ["documents": paths.compactMap { path -> [String: Any]? in
                guard let document = try? files.read(path) else { return nil }
                return ["path": path, "content": document.content]
            }]
        }
    }

    @objc func write(_ call: CAPPluginCall) {
        guard let path = call.getString("path"), let content = call.getString("content"),
              let expected = call.options["expected"], expected is NSNull || expected is String else {
            call.reject("缺少文件路径、内容或修订号。")
            return
        }
        withFiles(call) { files in
            switch try files.write(path, content: content, expected: expected as? String) {
            case .saved(let revision):
                return ["outcome": "saved", "revision": revision]
            case .conflict(let current):
                return ["outcome": "conflict", "current": current.map(Self.snapshotResult) as Any? ?? NSNull()]
            }
        }
    }

    @objc func prepareAttachment(_ call: CAPPluginCall) {
        guard let path = call.getString("path") else {
            call.reject(MobileVaultError.invalidPath.localizedDescription)
            return
        }
        guard let folderId = call.getString("folderId") else {
            Self.reject(call, MobileVaultError.folderChanged)
            return
        }
        withFiles(call) { files in
            let lease = try Self.attachments.prepare(in: files, folderId: folderId, path: path)
            return ["token": lease.token, "uri": lease.url.absoluteString, "size": NSNumber(value: lease.size)]
        }
    }

    static func openTranscriptionAttachment(_ token: String, allowed: @escaping () -> Bool,
                                            completion: @escaping (Result<MobileAiAudioSource, MobileAiFailure>) -> Void) {
        ioQueue.async {
            do {
                let source = try attachments.openAudio(token, allowed: allowed) { folderId in
                    try MobileVaultSelection().withFiles(folderId) { try $0.verifyFolder() }
                }
                completion(.success(source))
            } catch {
                completion(.failure(error as? MobileAiFailure ?? .attachment))
            }
        }
    }

    @objc func readAttachmentChunk(_ call: CAPPluginCall) {
        guard let token = call.getString("token"),
              let offset = Self.byteInteger(call.options["offset"]), let length = Self.byteInteger(call.options["length"]),
              let count = Int(exactly: length) else {
            call.reject(MobileVaultError.invalidAttachmentRange.localizedDescription)
            return
        }
        run(call) {
            ["base64": try Self.attachments.readChunk(token, offset: offset, length: count)]
        }
    }

    @objc func releaseAttachment(_ call: CAPPluginCall) {
        guard let token = call.getString("token") else {
            call.reject(MobileVaultError.attachmentUnavailable.localizedDescription)
            return
        }
        run(call) {
            Self.attachments.release(token)
            return [:]
        }
    }

    @objc func shareList(_ call: CAPPluginCall) {
        run(call) {
            let items = try MobileSharedInbox.shared().list()
            return ["items": items.map(Self.shareResult)]
        }
    }

    @objc func shareRead(_ call: CAPPluginCall) {
        guard let id = call.getString("id") else {
            Self.reject(call, ShareInboxError.invalid)
            return
        }
        run(call) {
            let item = try MobileSharedInbox.shared().item(id)
            return ["item": item.map(Self.shareResult) as Any? ?? NSNull()]
        }
    }

    private static func shareResult(_ item: MobileSharedInbox.Item) -> PluginCallResultData {
        var result: PluginCallResultData = ["id": item.id, "createdAt": NSNumber(value: item.createdAt)]
        result["title"] = item.title
        result["text"] = item.text
        result["url"] = item.url
        result["origin"] = item.origin
        result["durationMs"] = item.durationMs.map(NSNumber.init(value:))
        result["clipMode"] = item.clipMode
        result["clipDestination"] = item.clipDestination?.fields
        result["textTruncated"] = item.textTruncated
        result["files"] = item.files.map { file -> PluginCallResultData in
            var info: PluginCallResultData = ["id": file.id, "name": file.name, "size": NSNumber(value: file.size)]
            info["mimeType"] = file.mimeType
            return info
        }
        return result
    }

    @objc func shareCopyFile(_ call: CAPPluginCall) {
        guard let id = call.getString("id"), let fileId = call.getString("fileId"), let path = call.getString("path") else {
            Self.reject(call, ShareInboxError.invalid)
            return
        }
        withFiles(call) { files in
            try MobileSharedInbox.shared().withFile(id: id, fileId: fileId) { source, size in
                try files.importSharedFile(path, source: source, size: size)
            }
            return [:]
        }
    }

    @objc func shareRemove(_ call: CAPPluginCall) {
        guard let id = call.getString("id") else {
            Self.reject(call, ShareInboxError.invalid)
            return
        }
        run(call) {
            let inbox = try MobileSharedInbox.shared()
            if let item = try? inbox.item(id), item.origin == "recording" {
                try MobileRecordingStore.application().removePublished(item, from: inbox)
            } else {
                try inbox.remove(id)
            }
            return [:]
        }
    }

    @objc func openExternal(_ call: CAPPluginCall) {
        guard let address = call.getString("url"), let components = URLComponents(string: address),
              let scheme = components.scheme?.lowercased(), ["http", "https"].contains(scheme),
              let host = components.host, !host.isEmpty, let url = components.url else {
            call.reject("仅支持打开 HTTP 和 HTTPS 链接。")
            return
        }
        DispatchQueue.main.async {
            UIApplication.shared.open(url) { opened in
                if opened { call.resolve() } else { call.reject("无法打开链接。") }
            }
        }
    }

    func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        guard let (call, purpose) = takePickerRequest(controller) else { return }
        guard let url = urls.first else {
            call.resolve(Self.folderResult(nil))
            return
        }
        run(call) {
            let selected: MobileVaultSelection.Folder
            switch purpose {
            case .vault:
                selected = try self.selections.select(url)
                Self.attachments.invalidate()
            case .sync(let folderId):
                selected = try self.selections.chooseSync(folderId, url: url)
            }
            Self.syncTransfers.invalidate()
            return Self.folderResult(selected)
        }
    }

    func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
        takePickerRequest(controller)?.call.resolve(Self.folderResult(nil))
    }

    func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
        takePickerRequest(presentationController.presentedViewController)?.call.resolve(Self.folderResult(nil))
    }

    private func takePickerRequest(_ controller: UIViewController) -> (call: CAPPluginCall, purpose: PickerPurpose)? {
        guard controller === picker else { return nil }
        defer {
            picker = nil
            pickerRequest = nil
        }
        return pickerRequest
    }

    private func withSyncFiles(_ call: CAPPluginCall,
                               _ action: @escaping (MobileVaultSyncAddress, MobileVaultSyncFiles) throws -> PluginCallResultData) {
        guard let folderId = call.getString("folderId") else {
            Self.reject(call, MobileVaultError.folderChanged)
            return
        }
        guard let path = call.getString("path"), let role = call.getString("role").flatMap(MobileVaultSyncRole.init) else {
            Self.reject(call, MobileVaultError.invalidPath)
            return
        }
        let address = MobileVaultSyncAddress(folderId: folderId, role: role, path: path)
        run(call) { try self.selections.withSyncFiles(address) { try action(address, $0) } }
    }

    private func withSyncToken(_ call: CAPPluginCall, _ action: @escaping (String) throws -> PluginCallResultData) {
        guard let token = call.getString("token") else {
            Self.reject(call, MobileVaultSyncError.missing)
            return
        }
        run(call) { try action(token) }
    }

    private func withSyncCredentialScope(_ call: CAPPluginCall,
                                         _ action: @escaping (MobileVaultSyncCredentials.Scope) throws -> PluginCallResultData) {
        guard let folderId = call.getString("folderId") else {
            Self.reject(call, MobileVaultError.folderChanged)
            return
        }
        guard let transport = call.getString("transport").flatMap(MobileVaultSyncCredentials.Transport.init) else {
            Self.reject(call, MobileVaultSyncCredentials.Failure.invalid)
            return
        }
        let scope = MobileVaultSyncCredentials.Scope(folderId: folderId, transport: transport)
        if transport == .preferences {
            guard folderId == MobileVaultSyncCredentials.profileScope else {
                Self.reject(call, MobileVaultSyncCredentials.Failure.invalid)
                return
            }
            run(call) { try action(scope) }
            return
        }
        // 选择目录与凭据操作共用原生队列。访问钥匙串前复用当前知识库的授权检查。
        withFiles(call) { _ in try action(scope) }
    }

    private static func syncCredentialTarget(_ call: CAPPluginCall,
                                             scope: MobileVaultSyncCredentials.Scope) throws -> MobileVaultSyncCredentials.Target {
        let endpoint = call.getString("endpoint")
        guard let remoteId = call.getString("remoteId"), call.options["endpoint"] == nil || endpoint != nil else {
            throw MobileVaultSyncCredentials.Failure.invalid
        }
        return try MobileVaultSyncCredentials.Target(scope: scope, remoteId: remoteId, endpoint: endpoint)
    }

    private func withFiles(_ call: CAPPluginCall, _ action: @escaping (MobileVaultFiles) throws -> PluginCallResultData) {
        guard let folderId = call.getString("folderId") else {
            call.reject(MobileVaultError.folderChanged.localizedDescription)
            return
        }
        run(call) { try self.selections.withFiles(folderId, action) }
    }

    private func run(_ call: CAPPluginCall, _ action: @escaping () throws -> PluginCallResultData) {
        Self.ioQueue.async {
            do {
                call.resolve(try action())
            } catch {
                Self.reject(call, error)
            }
        }
    }

    private static func folderResult(_ folder: MobileVaultSelection.Folder?) -> PluginCallResultData {
        ["folder": folder.map { ["id": $0.id, "name": $0.name] } as Any? ?? NSNull()]
    }

    private static func snapshotResult(_ current: MobileVaultFiles.Snapshot) -> PluginCallResultData {
        ["content": current.content, "revision": current.revision]
    }

    private static func entryResult(_ entry: MobileVaultSyncFiles.Entry) -> PluginCallResultData {
        ["name": entry.name, "kind": entry.kind, "stamp": entry.stamp, "size": NSNumber(value: entry.size)]
    }

    private static func reject(_ call: CAPPluginCall, _ error: Error) {
        var code = (error as? MobileVaultSyncError)?.code
        if case MobileVaultError.folderChanged = error { code = MobileVaultSyncError.changed.code }
        call.reject(error.localizedDescription, code, error)
    }

    private static func byteInteger(_ value: Any?) -> UInt64? {
        // JS 数值只能精确表达安全整数；原生偏移仍使用 64 位。
        guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
              let integer = UInt64(exactly: number.doubleValue), integer <= 9_007_199_254_740_991 else { return nil }
        return integer
    }
}
