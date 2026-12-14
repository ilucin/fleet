import AVFoundation
import Observation
import UIKit

/// Records a voice take as AAC (.m4a), the format the server takes as `audio/mp4`.
///
/// Snappiness is the point of the native app: the audio session is activated and a recorder is
/// prepared *before* the user taps (`prewarm`, when a chat opens), so `start()` only flips
/// `record()` on an already-open file and the first word is not lost.
@MainActor @Observable
final class VoiceRecorder {
    enum Phase: Equatable { case idle, recording, transcribing, failed(String) }

    var phase: Phase = .idle
    var level: Float = 0          // 0…1, for the meter
    var elapsed: TimeInterval = 0
    private(set) var peak: Float = 0

    private var recorder: AVAudioRecorder?
    private var fileURL: URL?
    private var meterTimer: Timer?
    private var startedAt: Date?
    private let maxDuration: TimeInterval = 600
    /// Keeps recording this long after Stop so the last word is not cut (web: TAIL_MS).
    private let tail: Duration = .milliseconds(450)

    static let mime = "audio/mp4"

    func prewarm() {
        guard recorder == nil else { return }
        guard activateSession() else { return }
        guard AVAudioApplication.shared.recordPermission == .granted else { return }
        prepareRecorder()
    }

    /// The audio session for takes and reading aloud (Live voice sets its own, this one comes back after).
    @discardableResult
    func activateSession() -> Bool {
        let session = AVAudioSession.sharedInstance()
        do {
            try session.setCategory(.playAndRecord, mode: .spokenAudio,
                                    options: [.defaultToSpeaker, .allowBluetoothHFP, .allowBluetoothA2DP])
            try session.setActive(true)
            return true
        } catch { return false }
    }

    private func prepareRecorder() {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("take-\(UUID().uuidString).m4a")
        let settings: [String: Any] = [
            AVFormatIDKey: kAudioFormatMPEG4AAC,
            AVSampleRateKey: 24_000,
            AVNumberOfChannelsKey: 1,
            AVEncoderBitRateKey: 48_000,
            AVEncoderAudioQualityKey: AVAudioQuality.high.rawValue,
        ]
        recorder = try? AVAudioRecorder(url: url, settings: settings)
        recorder?.isMeteringEnabled = true
        recorder?.prepareToRecord()
        fileURL = url
    }

    func start() async {
        if AVAudioApplication.shared.recordPermission != .granted {
            let ok = await AVAudioApplication.requestRecordPermission()
            guard ok else { phase = .failed("Microphone access is off: Settings → Fleet → Microphone"); return }
        }
        if recorder == nil { prewarm() }
        if recorder == nil { prepareRecorder() }
        guard let recorder, recorder.record(forDuration: maxDuration) else {
            phase = .failed("The microphone did not start")
            return
        }
        UIImpactFeedbackGenerator(style: .medium).impactOccurred()
        phase = .recording
        peak = 0
        level = 0
        startedAt = Date()
        meterTimer = Timer.scheduledTimer(withTimeInterval: 0.05, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.tick() }
        }
    }

    private func tick() {
        guard let recorder, let startedAt else { return }
        recorder.updateMeters()
        let db = recorder.averagePower(forChannel: 0)
        let lin = db < -60 ? 0 : pow(10, db / 20)
        level = level * 0.6 + lin * 0.4
        peak = max(peak, pow(10, recorder.peakPower(forChannel: 0) / 20))
        elapsed = Date().timeIntervalSince(startedAt)
    }

    /// Stops and returns the take, or nil when it is too short to be speech.
    func stop() async -> (data: Data, ms: Int, peak: Float)? {
        guard phase == .recording, let recorder, let fileURL else { return nil }
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        try? await Task.sleep(for: tail)
        let ms = Int(recorder.currentTime * 1000)
        recorder.stop()
        meterTimer?.invalidate()
        meterTimer = nil
        self.recorder = nil
        defer {
            try? FileManager.default.removeItem(at: fileURL)
            prepareRecorder()   // ready for the next take
        }
        guard ms >= 400, let data = try? Data(contentsOf: fileURL) else {
            phase = .idle
            return nil
        }
        phase = .transcribing
        return (data, ms, peak)
    }

    func cancel() {
        recorder?.stop()
        recorder?.deleteRecording()
        meterTimer?.invalidate()
        meterTimer = nil
        recorder = nil
        phase = .idle
        prepareRecorder()
    }

    func finish(error: String? = nil) {
        phase = error.map { .failed($0) } ?? .idle
    }
}
