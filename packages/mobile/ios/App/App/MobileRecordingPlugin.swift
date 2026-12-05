import AVFoundation
import Capacitor
import UIKit

@objc(MobileRecordingPlugin)
final class MobileRecordingPlugin: CAPPlugin, CAPBridgedPlugin, AVAudioRecorderDelegate {
    let identifier = "MobileRecordingPlugin"
    let jsName = "MobileRecording"
    let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "start", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "status", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stop", returnType: CAPPluginReturnPromise),
    ]

    private struct AudioSettings {
        let category: AVAudioSession.Category
        let mode: AVAudioSession.Mode
        let options: AVAudioSession.CategoryOptions
    }

    private struct Capture {
        let session: MobileRecordingStore.Session
        let recorder: AVAudioRecorder
        let previousAudio: AudioSettings
    }

    private static let io = DispatchQueue(label: "com.codereader.mobile.recording.inbox", qos: .utility)
    private var capture: Capture?
    private var saving: MobileRecordingStore.Session?
    private var starting: CAPPluginCall?
    private var permissionGranted = false
    private var completions: [CAPPluginCall] = []
    private var backgroundSave = UIBackgroundTaskIdentifier.invalid
    private lazy var storage = Result { try MobileRecordingStore.application() }

    override func load() {
        let center = NotificationCenter.default
        center.addObserver(self, selector: #selector(leavingForeground), name: UIApplication.willResignActiveNotification, object: nil)
        center.addObserver(self, selector: #selector(enteredBackground), name: UIApplication.didEnterBackgroundNotification, object: nil)
        center.addObserver(self, selector: #selector(becameActive), name: UIApplication.didBecomeActiveNotification, object: nil)
        center.addObserver(self, selector: #selector(leavingForeground), name: UIApplication.willTerminateNotification, object: nil)
        center.addObserver(self, selector: #selector(interruption(_:)), name: AVAudioSession.interruptionNotification, object: nil)
        center.addObserver(self, selector: #selector(leavingForeground), name: AVAudioSession.mediaServicesWereResetNotification, object: nil)
    }

    deinit { NotificationCenter.default.removeObserver(self) }

    @objc func start(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            do {
                if let existing = try self.current() {
                    call.resolve(["recording": existing])
                    return
                }
                guard self.starting == nil else { throw MobileRecordingError.active }
                guard UIApplication.shared.applicationState == .active else { throw MobileRecordingError.foreground }
                self.starting = call
                let permission: (Bool) -> Void = { [weak self] allowed in
                    DispatchQueue.main.async {
                        guard let self, self.starting === call else { return }
                        guard allowed else {
                            self.rejectStart(.permission)
                            return
                        }
                        self.permissionGranted = true
                        self.resumeStart()
                    }
                }
                if #available(iOS 17, *) {
                    AVAudioApplication.requestRecordPermission(completionHandler: permission)
                } else {
                    AVAudioSession.sharedInstance().requestRecordPermission(permission)
                }
            } catch { Self.reject(call, error) }
        }
    }

    @objc func status(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            do { call.resolve(["recording": try self.current() as Any? ?? NSNull()]) }
            catch { Self.reject(call, error) }
        }
    }

    @objc func stop(_ call: CAPPluginCall) {
        guard let id = call.getString("id"), UUID(uuidString: id)?.uuidString.lowercased() == id else {
            Self.reject(call, MobileRecordingError.missing)
            return
        }
        DispatchQueue.main.async {
            do {
                if let capture = self.capture, capture.session.id == id {
                    self.completions.append(call)
                    self.stopCapture()
                    return
                }
                if self.saving?.id == id {
                    self.completions.append(call)
                    return
                }
                if self.capture == nil, self.saving == nil,
                   let pending = try self.storage.get().recover(), pending.id == id {
                    self.completions.append(call)
                    self.save(pending)
                    return
                }
                Self.io.async {
                    do {
                        guard try MobileSharedInbox.shared().item(id)?.origin == "recording" else {
                            throw MobileRecordingError.missing
                        }
                        call.resolve(["captureId": id])
                    } catch { Self.reject(call, error) }
                }
            } catch { Self.reject(call, error) }
        }
    }

    private func current() throws -> PluginCallResultData? {
        if let capture { return Self.info(capture.session, phase: "recording") }
        if let saving { return Self.info(saving, phase: "pending") }
        let store = try storage.get()
        guard let pending = try store.recover() else { return nil }
        return Self.info(pending, phase: "pending")
    }

    private func resumeStart() {
        guard permissionGranted, let call = starting else { return }
        // 权限系统弹窗关闭后才开始收音。若随后回到桌面，不会再开启麦克风。
        guard UIApplication.shared.applicationState == .active else { return }
        starting = nil
        permissionGranted = false
        do {
            let store = try storage.get()
            let startedAt = Int64(Date().timeIntervalSince1970 * 1_000)
            let session = try store.begin(startedAt: startedAt)
            let audio = AVAudioSession.sharedInstance()
            let previous = AudioSettings(category: audio.category, mode: audio.mode, options: audio.categoryOptions)
            do {
                try audio.setCategory(.record, mode: .default)
                try audio.setActive(true)
                let recorder = try AVAudioRecorder(url: store.audioURL(session), settings: [
                    AVFormatIDKey: kAudioFormatMPEG4AAC,
                    AVSampleRateKey: 44_100,
                    AVNumberOfChannelsKey: 1,
                    AVEncoderBitRateKey: 96_000,
                ])
                recorder.delegate = self
                guard recorder.record() else { throw MobileRecordingError.startFailed }
                capture = Capture(session: session, recorder: recorder, previousAudio: previous)
            } catch {
                Self.restoreAudio(previous)
                try? store.clear(session)
                throw MobileRecordingError.startFailed
            }
            call.resolve(["recording": Self.info(session, phase: "recording")])
            notifyListeners("recordingChanged", data: [:])
        } catch { Self.reject(call, error) }
    }

    private func rejectStart(_ error: MobileRecordingError) {
        guard let call = starting else { return }
        starting = nil
        permissionGranted = false
        Self.reject(call, error)
    }

    private func stopCapture() {
        guard let active = capture else { return }
        capture = nil
        let elapsed = active.recorder.currentTime * 1_000
        let duration = elapsed.isFinite && elapsed >= 1 && elapsed <= 9_007_199_254_740_991 ? Int64(elapsed) : nil
        active.recorder.delegate = nil
        active.recorder.stop()
        Self.restoreAudio(active.previousAudio)
        let finished = (try? storage.get().markStopped(active.session, durationMs: duration)) ?? active.session
        save(finished)
    }

    private func save(_ session: MobileRecordingStore.Session) {
        guard saving == nil else { return }
        saving = session
        // 后台任务只完成已停止的录音文件提交，不保持麦克风活动。
        backgroundSave = UIApplication.shared.beginBackgroundTask(withName: "Save recording") { [weak self] in
            DispatchQueue.main.async {
                guard self?.saving?.id == session.id else { return }
                self?.endBackgroundSave()
            }
        }
        notifyListeners("recordingChanged", data: [:])
        let storage = self.storage
        Self.io.async {
            let outcome = Result { try storage.get().publish(session, into: MobileSharedInbox.shared()) }
            DispatchQueue.main.async {
                self.saving = nil
                self.endBackgroundSave()
                let calls = self.completions
                self.completions.removeAll()
                for call in calls {
                    switch outcome {
                    case .success(let item): call.resolve(["captureId": item.id])
                    case .failure(let error): Self.reject(call, error)
                    }
                }
                self.notifyListeners("recordingChanged", data: [:])
            }
        }
    }

    private func endBackgroundSave() {
        guard backgroundSave != .invalid else { return }
        UIApplication.shared.endBackgroundTask(backgroundSave)
        backgroundSave = .invalid
    }

    @objc private func leavingForeground() {
        // UIApplication 与音频事件通常来自主线程；同步停止，避免进入后台后继续收音。
        if Thread.isMainThread { stopCapture() }
        else { DispatchQueue.main.async { self.stopCapture() } }
    }

    @objc private func enteredBackground() {
        DispatchQueue.main.async { self.rejectStart(.foreground) }
    }

    @objc private func becameActive() {
        DispatchQueue.main.async { self.resumeStart() }
    }

    @objc private func interruption(_ notification: Notification) {
        if (notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? NSNumber)?.uintValue
            == AVAudioSession.InterruptionType.began.rawValue { leavingForeground() }
    }

    func audioRecorderDidFinishRecording(_ recorder: AVAudioRecorder, successfully flag: Bool) {
        DispatchQueue.main.async {
            // 即使编码提前结束，已落盘的原始字节也可保留到收件箱。
            if self.capture?.recorder === recorder { self.stopCapture() }
        }
    }

    func audioRecorderEncodeErrorDidOccur(_ recorder: AVAudioRecorder, error: Error?) {
        audioRecorderDidFinishRecording(recorder, successfully: false)
    }

    private static func restoreAudio(_ previous: AudioSettings) {
        let audio = AVAudioSession.sharedInstance()
        try? audio.setActive(false, options: .notifyOthersOnDeactivation)
        try? audio.setCategory(previous.category, mode: previous.mode, options: previous.options)
    }

    private static func info(_ session: MobileRecordingStore.Session, phase: String) -> PluginCallResultData {
        ["id": session.id, "startedAt": NSNumber(value: session.startedAt), "phase": phase]
    }

    private static func reject(_ call: CAPPluginCall, _ error: Error) {
        call.reject((error as? MobileRecordingError ?? .unavailable).localizedDescription)
    }
}
