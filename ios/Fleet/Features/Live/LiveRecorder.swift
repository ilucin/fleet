import AVFoundation
import Observation
import UIKit

/// Live voice: the one Live of this device (plain/internal/clients/ios-live.plain, web:
/// lib/liveRecorder.ts + LiveHost). A meeting without the memo: the mic is recorded in AAC segments
/// of the chosen chunk length, cut at the first 1.5 s pause after it (at the length plus 30 s at the
/// latest), each uploaded at once to the memo segment route; the server gives them to the session as
/// transcript prompts. Hold stops the server sending, Answer cuts the segment and asks, X uploads the
/// last segment and ends it. It polls the session's chat itself, so replies are read aloud once the
/// user is quiet (the mic stays on: talking over a reply stops it) and an Answer is seen through on
/// any screen and in the background.
@MainActor @Observable
final class LiveRecorder {
    enum Phase: Equatable { case idle, starting, running, ending }

    private(set) var phase: Phase = .idle
    private(set) var rec: String?
    private(set) var session: MeetingSession?
    /// The session's title when Live started (the list's current one is preferred).
    private(set) var title: String?
    private(set) var startedAt: Date?
    /// The mic records (false: paused by the user or an interruption).
    private(set) var micOn = false
    /// Paused by the user (the mic switch) or an interruption, not only for reading.
    private(set) var userPaused = false
    /// Held: segments are transcribed, nothing reaches the session until Answer.
    private(set) var held = false
    /// Answer was tapped; waiting for the session's reply.
    private(set) var answering = false
    /// The user spoke since the last Send now: a second one may go while the answer is awaited.
    private(set) var spokeSinceAsk = false
    /// A reply is being read aloud.
    private(set) var reading = false
    private(set) var level: Float = 0
    private(set) var error: String?

    /// The chunk slider (§iosliv.segments); a change applies to the segment being recorded.
    var chunkSec: Int = Live.clampChunk((UserDefaults.standard.object(forKey: Live.chunkKey) as? NSNumber)?.doubleValue) {
        didSet {
            let c = Live.clampChunk(Double(chunkSec))
            if c != chunkSec { chunkSec = c; return }
            UserDefaults.standard.set(chunkSec, forKey: Live.chunkKey)
        }
    }
    /// The read-aloud switch (§iosliv.read-aloud): on at first. Off stops the reading and drops what waits.
    var speakOn: Bool = (UserDefaults.standard.object(forKey: Live.speakKey) as? Bool) ?? true {
        didSet {
            UserDefaults.standard.set(speakOn, forKey: Live.speakKey)
            if !speakOn { stopReading() }
        }
    }

    /// The app's current server and its speaker (set once by the app).
    var clientSource: () -> FleetClient? = { nil }
    weak var speaker: Speaker?
    private var client: FleetClient? { clientSource() }

    private var source: SegmentSource?
    private var feed: LiveFeed?
    private var segURL: URL?
    private var seg = 0
    private var segStartedAt = Date()
    private var quietSince: Date?
    /// The segment being recorded: how long its level was above silence (§live.recorder).
    private var voiced: TimeInterval = 0
    /// Speech since the last Send now, and how long the user has talked over a reading (barge-in).
    private var askVoiced: TimeInterval = 0
    private var loud: TimeInterval = 0
    private var lastTick = Date()
    private var cutTimer: Timer?
    private var beatTimer: Timer?
    private var pollTask: Task<Void, Never>?
    private var readTask: Task<Void, Never>?
    private var interruption: NSObjectProtocol?
    /// Uploads run one after another, in segment order.
    private var chain: Task<Void, Never>?
    private var seen = Set<String>()
    private var asksBefore = 0

    var isRunning: Bool { phase != .idle }
    func isLive(of s: Session?) -> Bool {
        guard let s, let m = session, isRunning else { return false }
        return m.host == s.host && m.id == s.session_id
    }
    var status: String {
        Live.status(.init(starting: phase == .starting, ending: phase == .ending, reading: reading,
                          answering: answering, held: held, micOn: micOn))
    }
    var showsAnswer: Bool { Live.showsAnswer(held: held, micOn: micOn) }
    var maySend: Bool { Live.maySend(answering: answering, spokeSinceAsk: spokeSinceAsk) }
    /// A reply may be read aloud now: the user has been quiet for 1.5 s, or the mic is off (§live.read-aloud).
    var userQuiet: Bool { Live.mayRead(micOn: micOn, quietSince: quietSince, now: Date()) }

    // MARK: Start / end

    /// Start a Live for `s` (§iosliv.button); one runs already: it ends first. The mic is on at once.
    func start(_ s: Session) async throws {
        if phase != .idle { await end() }
        guard let client else { throw APIError(status: 0, message: "No server") }
        let feedFiles = Self.feedFiles
        if feedFiles.isEmpty, AVAudioApplication.shared.recordPermission != .granted {
            guard await AVAudioApplication.requestRecordPermission() else {
                throw APIError(status: 0, message: "Microphone access is off: Settings → Fleet → Microphone")
            }
        }
        let now = Date()
        let rec = Meetings.recId(now)
        let linked = MeetingSession(host: s.host, id: s.session_id)
        self.rec = rec
        session = linked
        title = s.displayTitle
        startedAt = now
        phase = .starting
        micOn = false; userPaused = false; held = false; answering = false; spokeSinceAsk = false; reading = false
        error = nil
        seg = 0
        seen = []
        asksBefore = 0
        feed = feedFiles.isEmpty ? nil : LiveFeed(files: feedFiles)
        do {
            try activateAudio()
            try await client.liveStart(rec: rec, session: linked)
            guard self.rec == rec else { return } // ended meanwhile
            quietSince = nil
            guard startSegment() else { throw APIError(status: 0, message: "The microphone did not start") }
        } catch {
            closeMic()
            Task { try? await client.liveEnd(rec: rec) }
            reset()
            throw error
        }
        phase = .running
        micOn = true
        cutTimer = Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.tick() }
        }
        beatTimer = Timer.scheduledTimer(withTimeInterval: Live.beatInterval, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.beat() }
        }
        interruption = NotificationCenter.default.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] n in
            // A call or another app took the audio: pause the mic, as the mic switch does; Live goes on.
            guard let raw = n.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
                  AVAudioSession.InterruptionType(rawValue: raw) == .began else { return }
            MainActor.assumeIsolated { self?.pauseMic(byUser: true) }
        }
        pollTask = Task { [weak self] in
            while !Task.isCancelled {
                await self?.poll()
                try? await Task.sleep(for: .seconds(Live.pollInterval))
            }
        }
        UIImpactFeedbackGenerator(style: .medium).impactOccurred()
    }

    /// X (§iosliv.bar): stop the mic and the reading, let the last segment upload, then end it on the server.
    func end() async {
        guard let rec, phase != .ending else { return }
        let client = self.client
        phase = .ending
        stopTimers()
        stopReading()
        closeMic()
        let pending = chain
        await withTaskGroup(of: Void.self) { g in
            g.addTask { await pending?.value }
            g.addTask { try? await Task.sleep(for: .seconds(15)) }
            await g.next()
            g.cancelAll()
        }
        // Gone already (ended for being idle): nothing to end.
        try? await client?.liveEnd(rec: rec)
        if self.rec == rec { reset() }
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
    }

    private func stopTimers() {
        cutTimer?.invalidate(); cutTimer = nil
        beatTimer?.invalidate(); beatTimer = nil
        pollTask?.cancel(); pollTask = nil
        interruption.map(NotificationCenter.default.removeObserver)
        interruption = nil
    }

    private func reset() {
        stopTimers()
        phase = .idle
        rec = nil; session = nil; title = nil; startedAt = nil
        micOn = false; userPaused = false; held = false; answering = false; spokeSinceAsk = false; reading = false
        level = 0
        feed = nil
    }

    // MARK: Mic, Hold, Answer

    /// The mic switch (§live.mic), or an interruption. Paused, the segment being recorded ends and is uploaded.
    func pauseMic(byUser: Bool = true) {
        guard phase == .running else { return }
        if micOn { closeMic() }
        micOn = false
        if byUser { userPaused = true }
    }

    func resumeMic(byUser: Bool = true) {
        guard phase == .running, !micOn else { return }
        if !byUser && userPaused { return }
        if byUser {
            userPaused = false
            // The mic on again while a reply is read: the reading stops, so it is not transcribed.
            if reading { stopReading() }
        }
        try? activateAudio()
        // The quiet is measured afresh each time the mic opens; a cut does not reset it.
        quietSince = nil
        if startSegment() {
            micOn = true
        } else {
            error = "The microphone did not start"
            userPaused = true
        }
    }

    /// Hold (§live.hold-answer): the server gathers, sends nothing.
    func hold() async {
        guard let rec, phase == .running, !held, let client else { return }
        held = true
        do { try await client.liveHold(rec: rec, hold: true) } catch {
            held = false
            self.error = error.localizedDescription
        }
    }

    /// Answer: cut the segment (and go on recording while the mic is on), then ask for an answer now.
    func answer() async {
        guard let rec, phase == .running, maySend, let client else { return }
        askVoiced = 0
        spokeSinceAsk = false
        var n = endSegment()
        if micOn, !startSegment() { pauseMic(byUser: true) }
        // A segment cut right after it began holds no audio: ask through the one before it.
        if n == nil { n = max(0, seg - 1) }
        held = false
        answering = true
        // The cut segment's upload is queued; the server waits for it (a minute at most).
        do { try await client.askMeeting(rec: rec, segment: n ?? 0) } catch {
            answering = false
            self.error = error.localizedDescription
        }
    }

    /// Tapping `Reading the reply`: stop it and drop what waits.
    func stopReading() {
        readTask?.cancel()
        readTask = nil
        if reading { speaker?.stop() }
    }

    // MARK: Segments

    private func activateAudio() throws {
        let s = AVAudioSession.sharedInstance()
        if feed != nil {
            // The Debug feed: no input is opened (the Simulator has none).
            try s.setCategory(.playback, mode: .spokenAudio)
        } else {
            // Voice chat: the input is echo-cancelled, so the mic stays on while a reply is read.
            try s.setCategory(.playAndRecord, mode: .voiceChat, options: [.defaultToSpeaker, .allowBluetoothHFP])
        }
        try s.setActive(true)
    }

    private func startSegment() -> Bool {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("live-\(UUID().uuidString).m4a")
        let src: SegmentSource? = feed.map { FeedSource(feed: $0, url: url) as SegmentSource } ?? MicSource(url: url)
        guard let src, src.start() else { return false }
        source = src
        segURL = url
        segStartedAt = Date()
        voiced = 0
        lastTick = segStartedAt
        return true
    }

    /// End the segment being recorded and queue its upload. → its number, nil when there was none
    /// (or it was too short to hold anything).
    @discardableResult
    private func endSegment() -> Int? {
        guard let src = source, let url = segURL, let rec else { return nil }
        let seconds = src.stop()
        source = nil
        segURL = nil
        level = 0
        let at = Int(segStartedAt.timeIntervalSince1970 * 1000)
        let end = Int(Date().timeIntervalSince1970 * 1000)
        // No speech heard: sent as silent, so it is not transcribed (the model makes text up on silence).
        let silent = voiced < Live.minVoiced
        guard seconds >= 0.4 else { try? FileManager.default.removeItem(at: url); return nil }
        let n = seg
        seg += 1
        enqueue { [weak self] in
            defer { try? FileManager.default.removeItem(at: url) }
            guard let self, let client = self.client, let data = try? Data(contentsOf: url) else { return }
            await self.upload(rec: rec) { try await client.putMemoSegment(rec: rec, n: n, audio: data, at: at, end: end, silent: silent) }
        }
        return n
    }

    private func closeMic() { endSegment() }

    private func tick() {
        guard phase == .running, micOn, let src = source else { return }
        let lin = src.level()
        level = level * 0.6 + lin * 0.4
        let now = Date()
        let dt = now.timeIntervalSince(lastTick)
        let speaking = level >= Live.voiceLevel(reading: reading)
        if !speaking { quietSince = quietSince ?? now } else {
            quietSince = nil
            voiced += dt
            askVoiced += dt
            if !spokeSinceAsk, askVoiced >= Live.minVoiced { spokeSinceAsk = true }
        }
        lastTick = now
        // The user talks over the reading: it stops (§live.read-aloud).
        loud = reading && speaking ? loud + dt : 0
        if loud >= Live.bargeTime {
            loud = 0
            stopReading()
        }
        let min = TimeInterval(chunkSec)
        if Meetings.shouldCut(now: now, startedAt: segStartedAt, quietSince: quietSince, min: min, max: min + Live.chunkGrace, pause: Live.pause) {
            endSegment()
            if !startSegment() { pauseMic(byUser: true) }
        }
    }

    private func beat() {
        guard let rec, phase == .running, let client else { return }
        Task {
            do { try await client.liveBeat(rec: rec) } catch let e as APIError where e.status == 404 {
                // The server ended it (nothing kept it alive, e.g. the app was suspended): so does the phone.
                guard self.rec == rec else { return }
                stopReading()
                closeMic()
                reset()
                error = "Live voice ended: \(e.message)"
            } catch {}
        }
    }

    // MARK: Upload queue

    private func enqueue(_ work: @escaping @MainActor () async -> Void) {
        let prev = chain
        chain = Task { @MainActor in
            await prev?.value
            await work()
        }
    }

    /// Retries with a growing wait (2 s … 60 s), for about five minutes, while this Live runs.
    private func upload(rec: String, _ op: () async throws -> Void) async {
        var wait: Double = 2
        for i in 0..<9 {
            guard self.rec == rec else { return }
            do {
                try await op()
                if error?.hasPrefix("upload failed") == true { error = nil }
                return
            } catch let e as APIError where (400..<500).contains(e.status) && e.status != 408 && e.status != 429 {
                error = "upload failed: \(e.localizedDescription)"
                return
            } catch {
                self.error = "upload failed: \(error.localizedDescription)" + (i < 8 ? " — retrying" : "")
                try? await Task.sleep(for: .seconds(wait))
                wait = min(wait * 2, 60)
            }
        }
    }

    // MARK: The session's chat: replies read aloud, the Answer seen through

    private func poll() async {
        guard phase == .running, let rec, let s = session, let client else { return }
        guard let r = try? await client.messages(host: s.host, id: s.id, limit: 80), self.rec == rec, phase == .running else { return }
        let messages = r.messages
        if answering {
            if Meetings.askAnswer(rec, messages, idle: r.status == "idle", before: asksBefore) != nil { answering = false }
        } else {
            asksBefore = Meetings.askCount(rec, messages)
        }
        let fresh = Live.newReplies(rec, messages, seen: seen)
        guard !fresh.isEmpty, readTask == nil else { return }
        // Every reply is taken now: a stopped reading drops what waits.
        fresh.forEach { seen.insert($0.key) }
        guard speakOn, let speaker else { return }
        readTask = Task { [weak self] in
            for f in fresh {
                guard let self, !Task.isCancelled, self.speakOn, self.phase == .running, let client = self.client else { break }
                // A reply waits while the user talks; it is read once they have been quiet for 1.5 s.
                while !Task.isCancelled, self.speakOn, self.phase == .running, !self.userQuiet {
                    try? await Task.sleep(for: .milliseconds(200))
                }
                guard !Task.isCancelled, self.speakOn, self.phase == .running else { break }
                // The mic stays on: the user talking over the reply stops it (§live.read-aloud).
                self.loud = 0
                self.reading = true
                let outcome = await speaker.read(f.text, client: client)
                self.reading = false
                if outcome == .stopped { break }
            }
            self?.readTask = nil
        }
    }

    // MARK: Debug feed (the Simulator has no mic to talk into)

    /// `-liveFeed a.wav,b.wav` (Debug builds): these files are recorded instead of the mic, each
    /// `-liveFeedGap` seconds (default 6) after the one before, silence in between.
    static var feedFiles: [String] {
        #if DEBUG
        (UserDefaults.standard.string(forKey: "liveFeed") ?? "").split(separator: ",").map(String.init).filter { !$0.isEmpty }
        #else
        []
        #endif
    }
}

// MARK: Segment sources

/// Where one segment's audio comes from: the mic, or (Debug) the feed.
@MainActor
private protocol SegmentSource: AnyObject {
    func start() -> Bool
    /// Stops; → the seconds recorded.
    func stop() -> TimeInterval
    /// The level now (0…1); called every 100 ms.
    func level() -> Float
}

/// The mic, as a meeting records it (MeetingRecorder): AAC, 24 kHz mono.
@MainActor
private final class MicSource: SegmentSource {
    private let recorder: AVAudioRecorder?

    init?(url: URL) {
        let settings: [String: Any] = [
            AVFormatIDKey: kAudioFormatMPEG4AAC,
            AVSampleRateKey: 24_000,
            AVNumberOfChannelsKey: 1,
            AVEncoderBitRateKey: 48_000,
            AVEncoderAudioQualityKey: AVAudioQuality.high.rawValue,
        ]
        guard let r = try? AVAudioRecorder(url: url, settings: settings) else { return nil }
        r.isMeteringEnabled = true
        recorder = r
    }

    func start() -> Bool { recorder?.record() ?? false }

    func stop() -> TimeInterval {
        let t = recorder?.currentTime ?? 0
        recorder?.stop()
        return t
    }

    func level() -> Float {
        guard let r = recorder else { return 0 }
        r.updateMeters()
        let db = r.averagePower(forChannel: 0)
        return db < -60 ? 0 : pow(10, db / 20)
    }
}

/// The Debug feed's timeline: the files one after another, `-liveFeedGap` seconds of silence
/// between them (1 s before the first), then silence. It moves only while a segment records.
@MainActor
final class LiveFeed {
    static let rate: Double = 24_000
    let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: LiveFeed.rate, channels: 1, interleaved: false)!
    private var clips: [[Float]]
    private var clip: [Float] = []
    private var pos = 0
    private var silenceLeft: Int
    private let gap: Int

    init(files: [String]) {
        let g = UserDefaults.standard.double(forKey: "liveFeedGap")
        gap = Int((g > 0 ? g : 6) * Self.rate)
        silenceLeft = Int(Self.rate)
        clips = []
        clips = files.map { Self.samples(of: $0, format: format) }
    }

    /// The next `n` samples of the timeline.
    func pull(_ n: Int) -> [Float] {
        var out: [Float] = []
        out.reserveCapacity(n)
        while out.count < n {
            if pos < clip.count {
                let take = min(n - out.count, clip.count - pos)
                out += clip[pos..<(pos + take)]
                pos += take
                if pos == clip.count { silenceLeft = gap }
            } else if silenceLeft > 0 || clips.isEmpty {
                let take = clips.isEmpty ? n - out.count : min(n - out.count, silenceLeft)
                out += repeatElement(0, count: take)
                silenceLeft -= take
            } else {
                clip = clips.removeFirst()
                pos = 0
            }
        }
        return out
    }

    private static func samples(of path: String, format: AVAudioFormat) -> [Float] {
        guard let file = try? AVAudioFile(forReading: URL(fileURLWithPath: path)),
              let src = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(file.length)),
              (try? file.read(into: src)) != nil,
              let conv = AVAudioConverter(from: src.format, to: format),
              let out = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(Double(src.frameLength) * format.sampleRate / src.format.sampleRate) + 64)
        else { return [] }
        var given = false
        var err: NSError?
        conv.convert(to: out, error: &err) { _, status in
            if given { status.pointee = .endOfStream; return nil }
            given = true
            status.pointee = .haveData
            return src
        }
        guard err == nil, let ch = out.floatChannelData?[0] else { return [] }
        return Array(UnsafeBufferPointer(start: ch, count: Int(out.frameLength)))
    }
}

/// One segment of the feed, written as AAC like the mic's.
@MainActor
private final class FeedSource: SegmentSource {
    private let feed: LiveFeed
    private let url: URL
    private var file: AVAudioFile?
    private var written = 0
    private var last: Float = 0

    init(feed: LiveFeed, url: URL) {
        self.feed = feed
        self.url = url
    }

    func start() -> Bool {
        let settings: [String: Any] = [
            AVFormatIDKey: kAudioFormatMPEG4AAC,
            AVSampleRateKey: LiveFeed.rate,
            AVNumberOfChannelsKey: 1,
            AVEncoderBitRateKey: 48_000,
        ]
        file = try? AVAudioFile(forWriting: url, settings: settings, commonFormat: .pcmFormatFloat32, interleaved: false)
        return file != nil
    }

    func stop() -> TimeInterval {
        file = nil // closes it
        return Double(written) / LiveFeed.rate
    }

    func level() -> Float {
        let samples = feed.pull(Int(LiveFeed.rate / 10))
        guard let file, let buf = AVAudioPCMBuffer(pcmFormat: feed.format, frameCapacity: AVAudioFrameCount(samples.count)),
              let ch = buf.floatChannelData?[0] else { return 0 }
        samples.withUnsafeBufferPointer { ch.update(from: $0.baseAddress!, count: samples.count) }
        buf.frameLength = AVAudioFrameCount(samples.count)
        if (try? file.write(from: buf)) != nil { written += samples.count }
        let rms = sqrt(samples.reduce(0) { $0 + $1 * $1 } / Float(max(1, samples.count)))
        return min(1, rms * 4)
    }
}
