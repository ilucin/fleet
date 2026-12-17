import AVFoundation
import Observation
import UIKit

/// Records a meeting (web: lib/memoRecorder.ts): AAC segments of about 30 s, each cut at a pause
/// and uploaded as soon as it ends (`PUT /api/memos/recordings/:rec/segments/:n`), so the server
/// transcribes them and pushes the transcript to the linked session. Stopping uploads the last
/// segment and finishes the recording (the server titles and saves the memo, the session gets the
/// end prompt).
///
/// One recording at a time, app-wide: it goes on while the app is in the background (audio
/// background mode) and while another chat is open. An Ask pauses it: the current segment ends,
/// nothing is recorded until `resume` (the question's own recorder has the mic meanwhile).
@MainActor @Observable
final class MeetingRecorder {
    enum Phase: Equatable { case idle, recording }

    private(set) var phase: Phase = .idle
    private(set) var meeting: MeetingSession?
    private(set) var paused = false
    private(set) var recId: String?
    private(set) var startedAt: Date?
    private(set) var level: Float = 0
    /// Uploads waiting or running; the last error while one keeps failing.
    private(set) var pending = 0
    private(set) var uploadError: String?

    /// The app's current server (set once by the app).
    var clientSource: () -> FleetClient? = { nil }
    private var client: FleetClient? { clientSource() }

    private var recorder: AVAudioRecorder?
    private var segURL: URL?
    private var seg = 0
    private var segStartedAt = Date()
    private var quietSince: Date?
    private var timer: Timer?
    private var interruption: NSObjectProtocol?
    /// Uploads run one after another, in segment order; finish runs after the last.
    private var chain: Task<Void, Never>?
    /// Segments uploaded (the numbers stay contiguous: an empty segment is not counted).
    private var uploaded = 0

    var isRecording: Bool { phase == .recording }
    func isMeeting(of s: Session?) -> Bool {
        guard let s, let m = meeting, isRecording else { return false }
        return m.host == s.host && m.id == s.session_id
    }

    // MARK: Start / link

    /// Start recording (nothing is linked yet: `link` makes it a meeting).
    func start() async throws {
        guard phase == .idle else { return }
        if AVAudioApplication.shared.recordPermission != .granted {
            guard await AVAudioApplication.requestRecordPermission() else {
                throw APIError(status: 0, message: "Microphone access is off: Settings → Fleet → Microphone")
            }
        }
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.playAndRecord, mode: .spokenAudio,
                                options: [.defaultToSpeaker, .allowBluetoothHFP, .allowBluetoothA2DP])
        try session.setActive(true)
        let now = Date()
        recId = Meetings.recId(now)
        startedAt = now
        seg = 0
        uploaded = 0
        uploadError = nil
        paused = false
        guard startSegment() else {
            recId = nil
            startedAt = nil
            throw APIError(status: 0, message: "The microphone did not start")
        }
        phase = .recording
        timer = Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.tick() }
        }
        interruption = NotificationCenter.default.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] n in
            // A call or another app took the audio: keep what was recorded and stop (web: watchMic).
            guard let raw = n.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
                  AVAudioSession.InterruptionType(rawValue: raw) == .began else { return }
            MainActor.assumeIsolated { if let self, !self.paused { Task { await self.stop() } } }
        }
        UIApplication.shared.isIdleTimerDisabled = true
        UIImpactFeedbackGenerator(style: .medium).impactOccurred()
    }

    /// Make the recording a meeting of `session` (started first when nothing records): the server
    /// gives the session a brief and the transcript so far, then every segment as it is transcribed.
    func startMeeting(_ session: MeetingSession) async throws {
        if phase == .idle { try await start() }
        try await link(session)
    }

    func link(_ session: MeetingSession) async throws {
        guard let client, let recId else { throw APIError(status: 0, message: "Not recording") }
        try await client.linkMeeting(rec: recId, session: session)
        meeting = session
    }

    /// Link a just-started session: it may take a few seconds to get its session id.
    func linkWhenReady(_ session: MeetingSession, tries: Int = 15) async throws {
        for i in 0..<tries {
            do { return try await link(session) } catch let e as APIError where e.status == 409 && e.message.contains("no session id") && i < tries - 1 {
                try? await Task.sleep(for: .seconds(2))
            }
        }
    }

    // MARK: Ask

    /// Pause for an Ask: the segment being recorded ends (and is uploaded), nothing more is
    /// recorded until `resume`. → the last segment's number, the context the question goes with.
    func pause() -> Int? {
        guard isRecording, meeting != nil, !paused else { return nil }
        paused = true
        let last = endSegment()
        return last ?? max(0, seg - 1)
    }

    /// Answer: end the segment being recorded (it is uploaded) and go on recording; while paused,
    /// the last one. → its number, the transcript the session answers from.
    func cut() -> Int? {
        guard isRecording, meeting != nil else { return nil }
        if paused { return max(0, seg - 1) }
        return cutNow() ?? max(0, seg - 1)
    }

    func resume() {
        guard paused else { return }
        paused = false
        guard isRecording else { return }
        // The question's recorder may have changed the session; take it back.
        try? AVAudioSession.sharedInstance().setActive(true)
        if !startSegment() { Task { await stop() } }
    }

    func ask(segment: Int, question: String) async throws {
        guard let client, let recId, meeting != nil else { throw APIError(status: 0, message: "No meeting is being recorded") }
        try await client.askMeeting(rec: recId, segment: segment, text: question.trimmingCharacters(in: .whitespacesAndNewlines))
    }

    // MARK: Stop

    /// Stop recording; the last upload and the finish go on in the background.
    func stop() async {
        guard isRecording, let recId, let startedAt else { return }
        timer?.invalidate()
        timer = nil
        interruption.map(NotificationCenter.default.removeObserver)
        interruption = nil
        if !paused { _ = endSegment() }
        let durationMs = Int(Date().timeIntervalSince(startedAt) * 1000)
        phase = .idle
        paused = false
        meeting = nil
        level = 0
        self.recId = nil
        self.startedAt = nil
        UIApplication.shared.isIdleTimerDisabled = false
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        enqueue { [weak self] in
            guard let self, let client = self.client else { return }
            guard self.uploaded > 0 else { return }
            let started = Int(startedAt.timeIntervalSince1970 * 1000)
            let body: [String: Any] = ["segments": self.uploaded, "startedAt": started, "durationMs": durationMs]
            await self.retrying { try await client.finishMemo(rec: recId, body: body) }
        }
    }

    /// Drop the recording (a meeting that could not be linked): nothing is uploaded or saved.
    func discard() {
        guard isRecording else { return }
        timer?.invalidate()
        timer = nil
        interruption.map(NotificationCenter.default.removeObserver)
        interruption = nil
        recorder?.stop()
        recorder?.deleteRecording()
        recorder = nil
        segURL = nil
        phase = .idle
        paused = false
        meeting = nil
        level = 0
        recId = nil
        startedAt = nil
        UIApplication.shared.isIdleTimerDisabled = false
    }

    // MARK: Segments

    private func startSegment() -> Bool {
        guard seg < 1000 else { return false }
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("meeting-\(UUID().uuidString).m4a")
        let settings: [String: Any] = [
            AVFormatIDKey: kAudioFormatMPEG4AAC,
            AVSampleRateKey: 24_000,
            AVNumberOfChannelsKey: 1,
            AVEncoderBitRateKey: 48_000,
            AVEncoderAudioQualityKey: AVAudioQuality.high.rawValue,
        ]
        guard let r = try? AVAudioRecorder(url: url, settings: settings) else { return false }
        r.isMeteringEnabled = true
        guard r.record() else { return false }
        recorder = r
        segURL = url
        segStartedAt = Date()
        quietSince = nil
        return true
    }

    /// End the segment being recorded and queue its upload. → its number, nil when there was none.
    private func endSegment() -> Int? {
        guard let r = recorder, let url = segURL, let recId else { return nil }
        let ms = Int(r.currentTime * 1000)
        r.stop()
        recorder = nil
        segURL = nil
        let at = Int(segStartedAt.timeIntervalSince1970 * 1000)
        let end = Int(Date().timeIntervalSince1970 * 1000)
        guard ms >= 400 else { try? FileManager.default.removeItem(at: url); return nil }
        let n = seg
        seg += 1
        pending += 1
        enqueue { [weak self] in
            guard let self else { return }
            defer { self.pending -= 1; try? FileManager.default.removeItem(at: url) }
            guard let client = self.client, let data = try? Data(contentsOf: url) else { return }
            let ok = await self.retrying { try await client.putMemoSegment(rec: recId, n: n, audio: data, at: at, end: end) }
            if ok { self.uploaded = max(self.uploaded, n + 1) }
        }
        return n
    }

    /// Cut the segment now (at a pause after 25 s, at 35 s at the latest) and start the next.
    private func cutNow() -> Int? {
        let n = endSegment()
        if !startSegment() { Task { await stop() } }
        return n
    }

    private func tick() {
        guard isRecording, !paused, let r = recorder else { return }
        r.updateMeters()
        let db = r.averagePower(forChannel: 0)
        let lin = db < -60 ? 0 : pow(10, db / 20)
        level = level * 0.6 + lin * 0.4
        let now = Date()
        if level < Meetings.silenceLevel { quietSince = quietSince ?? now } else { quietSince = nil }
        if Meetings.shouldCut(now: now, startedAt: segStartedAt, quietSince: quietSince) { _ = cutNow() }
    }

    // MARK: Upload queue

    private func enqueue(_ work: @escaping @MainActor () async -> Void) {
        let prev = chain
        chain = Task { @MainActor in
            await prev?.value
            await work()
        }
    }

    /// Retries with a growing wait (2 s … 30 s), for about five minutes. → whether it went through.
    @discardableResult
    private func retrying(_ op: () async throws -> Void) async -> Bool {
        var wait: Double = 2
        for _ in 0..<14 {
            do {
                try await op()
                uploadError = nil
                return true
            } catch let e as APIError where (400..<500).contains(e.status) && e.status != 408 && e.status != 429 {
                uploadError = e.localizedDescription
                return false
            } catch {
                uploadError = error.localizedDescription
                try? await Task.sleep(for: .seconds(wait))
                wait = min(wait * 2, 30)
            }
        }
        return false
    }
}
