import AVFoundation
import Foundation

@main
struct RecordingInboxTests {
    static func main() throws {
        let files = FileManager.default
        let sandbox = files.temporaryDirectory.appendingPathComponent("code-reader-recording-\(UUID().uuidString)")
        try files.createDirectory(at: sandbox, withIntermediateDirectories: true)
        defer { try? files.removeItem(at: sandbox) }
        let pending = sandbox.appendingPathComponent("private", isDirectory: true)
        let inbox = MobileSharedInbox(root: sandbox.appendingPathComponent("inbox", isDirectory: true))
        let store = MobileRecordingStore(root: pending)
        let started = Int64(1_700_000_000_123)

        let first = try store.begin(startedAt: started)
        try check(store.recover() == nil)
        let session = try store.begin(startedAt: started)
        assert(first.id != session.id)
        try generateAudio(at: store.audioURL(session))
        let original = try Data(contentsOf: store.audioURL(session))
        assert(!original.isEmpty)

        let reopened = MobileRecordingStore(root: pending)
        try check(reopened.recover() == session)
        let stopped = try reopened.markStopped(session, durationMs: 120)
        let unavailable = sandbox.appendingPathComponent("file-instead-of-inbox")
        try Data([1]).write(to: unavailable)
        do {
            _ = try reopened.publish(stopped, into: MobileSharedInbox(root: unavailable))
            fatalError("无效收件箱不应接受录音")
        } catch { /* 保留暂存，下一次停止可重试。 */ }
        try check(reopened.recover() == stopped)
        try check(Data(contentsOf: reopened.audioURL(stopped)) == original)

        try files.createDirectory(at: inbox.root.appendingPathComponent(".pending-\(stopped.id)"), withIntermediateDirectories: true)
        let item = try reopened.publish(stopped, into: inbox)
        assert(item.id == stopped.id && item.createdAt == started && item.origin == "recording" && item.durationMs == 120)
        assert(item.files.count == 1 && item.files[0].name.hasSuffix(".m4a") && item.files[0].mimeType == "audio/mp4")
        try inbox.withFile(id: item.id, fileId: item.files[0].id) { input, size in
            try check(size == original.count && input.readToEnd() == original)
        }
        try check(reopened.recover() == nil)
        try check(reopened.publish(stopped, into: inbox) == item)

        // 模拟提交成功后、暂存还未来得及清理的进程终止。
        let interrupted = try reopened.begin(startedAt: started + 1)
        try generateAudio(at: reopened.audioURL(interrupted))
        let draft = try inbox.begin(id: interrupted.id)
        _ = try draft.addFile(from: reopened.audioURL(interrupted), name: "录音.m4a", mimeType: "audio/mp4")
        let existing = try draft.publish(title: "录音", text: nil, url: nil, createdAt: interrupted.startedAt, origin: "recording")
        try check(MobileRecordingStore(root: pending).publish(interrupted, into: inbox) == existing)
        try check(inbox.list().count == 2 && reopened.recover() == nil)

        let imported = try reopened.begin(startedAt: started + 2)
        try generateAudio(at: reopened.audioURL(imported))
        let importedDraft = try inbox.begin(id: imported.id)
        _ = try importedDraft.addFile(from: reopened.audioURL(imported), name: "录音.m4a", mimeType: "audio/mp4")
        let importedItem = try importedDraft.publish(title: "录音", text: nil, url: nil, createdAt: imported.startedAt, origin: "recording")
        try reopened.removePublished(importedItem, from: inbox)
        try check(reopened.recover() == nil && inbox.item(imported.id) == nil)
        print("iOS 合成 AAC 原字节、持久恢复和录音收件箱重试通过")
    }

    static func generateAudio(at url: URL) throws {
        let output = try AVAudioFile(forWriting: url, settings: [
            AVFormatIDKey: kAudioFormatMPEG4AAC,
            AVSampleRateKey: 44_100,
            AVNumberOfChannelsKey: 1,
            AVEncoderBitRateKey: 96_000,
        ])
        let buffer = AVAudioPCMBuffer(pcmFormat: output.processingFormat, frameCapacity: 5_292)!
        buffer.frameLength = buffer.frameCapacity
        for sample in 0..<Int(buffer.frameLength) {
            buffer.floatChannelData![0][sample] = sin(Float(sample) * 0.05) * 0.2
        }
        try output.write(from: buffer)
    }

    static func check(_ requirement: @autoclosure () throws -> Bool) throws {
        guard try requirement() else { fatalError("录音收件箱断言失败") }
    }

}
