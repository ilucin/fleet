import AVFoundation
import Observation
import UIKit

/// Live voice for one session (plain/internal/clients/ios-live.plain), the iOS side of the web's
/// hooks/useLive.ts on the same server routes (§live.routes): the mic streams to OpenAI Realtime
/// transcription over its WebSocket; each finished utterance, and the silence after it at the
/// server's marks, goes to the turn route; a called turn's sentences are read aloud one after the
/// other while Speak replies is on; talking over a reply stops it.
@MainActor @Observable
final class LiveSession {
    enum State: Equatable { case off, connecting, listening, hearing, thinking, speaking, error }

    var state: State = .off
    var error: String?
    var entries: [LiveEntry] = []
    /// What the speech-to-text hears of the utterance under way.
    var partial = ""
    /// The mic's level (0…1), for the meter.
    var level: Float = 0
    var speakOn: Bool = (UserDefaults.standard.object(forKey: LiveLogic.speakKey) as? Bool) ?? true {
        didSet {
            UserDefaults.standard.set(speakOn, forKey: LiveLogic.speakKey)
            if !speakOn { silence() }
        }
    }
    var isOn: Bool { on }

    private let client: FleetClient
    private let session: Session
    private var audio: LiveAudio?
    private var ws: URLSessionWebSocketTask?
    private var on = false
    private var marks = LiveLogic.defaultMarks
    private var timers: [Task<Void, Never>] = []
    private var speaking = false
    private var speechStoppedAt: Double?
    private var transcriptAt: Double?
    private var called = false
    private var inflight: Task<Void, Never>?
    private var queue: [(text: String, audio: Task<Data?, Never>)] = []
    private var reading = false
    /// Bumped by every stop of the reading: a reading that is no longer current was stopped.
    private var readGen = 0
    private var replyId: Int?
    private var spoken: [(text: String, at: Double)] = []
    private var times: LiveLogic.TurnTimes?
    private var pendingLatency: [String: Any]?
    private var nextId = 1
    private var partials: [String: String] = [:]
    private var reconnects = 0
    private var feedTask: Task<Void, Never>?
    private let synth = AVSpeechSynthesizer()

    init(client: FleetClient, session: Session) {
        self.client = client
        self.session = session
    }

    private static var now: Double { ProcessInfo.processInfo.systemUptime }

    // MARK: Entries

    @discardableResult
    private func push(_ role: LiveEntry.Role, _ text: String, task: String? = nil, notRead: Bool = false) -> Int {
        let e = LiveEntry(id: nextId, role: role, text: text, task: task, notRead: notRead)
        nextId += 1
        entries = Array((entries + [e]).suffix(LiveLogic.maxEntries))
        return e.id
    }

    private func edit(_ id: Int, _ fn: (inout LiveEntry) -> Void) {
        if let i = entries.firstIndex(where: { $0.id == id }) { fn(&entries[i]) }
    }

    private func idleState() {
        state = on ? (speaking ? .hearing : .listening) : .off
    }

    // MARK: Start and stop

    /// The mic switch on: a token, the talker started, the mic open and streamed.
    func start() async {
        guard !on else { return }
        on = true
        error = nil
        state = .connecting
        let feed = Self.feedFiles
        if feed.isEmpty, AVAudioApplication.shared.recordPermission != .granted {
            guard await AVAudioApplication.requestRecordPermission() else {
                fail("Microphone access is off: Settings → Fleet → Microphone")
                return
            }
        }
        do {
            let c = client, s = session
            async let tok = Self.retrying { try await c.liveToken() }
            async let started: Void = Self.retrying { try await c.liveStart(s) }
            let token = try await tok
            try await started
            guard on else { return }
            if let m = token.pauseMarksMs, !m.isEmpty { marks = m }
            let a = LiveAudio()
            a.rate = (UserDefaults.standard.object(forKey: "speech.rate") as? Float) ?? 1
            a.onFailure = { [weak self] msg in Task { @MainActor in self?.fail(msg) } }
            try a.start(mic: feed.isEmpty)
            audio = a
            try connect(token.value)
            if !feed.isEmpty { startFeed(feed) }
            UIImpactFeedbackGenerator(style: .medium).impactOccurred()
            state = .listening
        } catch {
            fail(error.localizedDescription)
        }
    }

    /// Once more when the connection dropped under the request (a kept-alive connection the
    /// server had just closed: URLSession retries only GETs on its own).
    nonisolated private static func retrying<T: Sendable>(_ fn: @Sendable () async throws -> T) async throws -> T {
        do { return try await fn() } catch let e as URLError where e.code == .networkConnectionLost {
            return try await fn()
        }
    }

    private func fail(_ msg: String) {
        let wasOn = on
        stop()
        error = msg
        state = wasOn ? .error : state
        LiveAudio.log.error("live failed: \(msg, privacy: .public)")
    }

    /// The mic switch off, or leaving Live: nothing is heard any more, the reading stops, the
    /// talker is closed.
    func stop() {
        let was = on
        on = false
        clearTimers()
        inflight?.cancel()
        inflight = nil
        silence()
        feedTask?.cancel()
        feedTask = nil
        ws?.cancel(with: .normalClosure, reason: nil)
        ws = nil
        audio?.onChunk = nil
        audio?.stop()
        audio = nil
        partial = ""
        level = 0
        state = .off
        if was { let c = client, s = session; Task { try? await c.liveStop(s) } }
    }

    // MARK: OpenAI Realtime (WebSocket)

    private func connect(_ token: String) throws {
        var r = URLRequest(url: LiveLogic.realtimeURL)
        r.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        let task = URLSession.shared.webSocketTask(with: r)
        ws = task
        task.resume()
        audio?.onChunk = { [weak task, weak self] pcm, lvl in
            Self.append(pcm, to: task)
            Task { @MainActor in self?.level = lvl }
        }
        receive(task)
    }

    nonisolated private static func append(_ pcm: Data, to task: URLSessionWebSocketTask?) {
        guard let task else { return }
        let msg = "{\"type\":\"input_audio_buffer.append\",\"audio\":\"\(pcm.base64EncodedString())\"}"
        task.send(.string(msg)) { _ in }
    }

    private func receive(_ task: URLSessionWebSocketTask) {
        Task { [weak self] in
            while true {
                let msg: URLSessionWebSocketTask.Message
                do { msg = try await task.receive() } catch {
                    await self?.closed(task, error.localizedDescription)
                    return
                }
                guard case .string(let text) = msg,
                      let obj = (try? JSONSerialization.jsonObject(with: Data(text.utf8))) as? [String: Any] else { continue }
                self?.onEvent(obj)
            }
        }
    }

    /// The transcription connection ended while listening: a new token and connection, a few
    /// times in a row at most (the Realtime session has a time limit).
    private func closed(_ task: URLSessionWebSocketTask, _ reason: String) async {
        guard on, ws === task else { return }
        LiveAudio.log.info("realtime closed: \(reason, privacy: .public)")
        reconnects += 1
        guard reconnects <= 3 else { fail("the transcription connection closed: \(reason)"); return }
        do {
            let token = try await client.liveToken()
            guard on else { return }
            try connect(token.value)
        } catch { fail("the transcription connection closed: \(error.localizedDescription)") }
    }

    private func onEvent(_ ev: [String: Any]) {
        guard on, let type = ev["type"] as? String else { return }
        switch type {
        case "session.created", "transcription_session.created":
            reconnects = 0
        case "input_audio_buffer.speech_started":
            speaking = true
            called = false
            clearTimers()
            state = .hearing
            if reading || inflight != nil {
                // Talking over the reply: after a moment of real speech, the reply stops.
                after(Double(LiveLogic.bargeInMs)) { [weak self] in if self?.speaking == true { self?.bargeIn() } }
            }
        case "input_audio_buffer.speech_stopped":
            speaking = false
            speechStoppedAt = Self.now
            if !reading && inflight == nil { state = .listening }
        case "conversation.item.input_audio_transcription.delta":
            guard let item = ev["item_id"] as? String else { return }
            let text = (partials[item] ?? "") + (ev["delta"] as? String ?? "")
            partials[item] = text
            partial = text
        case "conversation.item.input_audio_transcription.completed":
            if let item = ev["item_id"] as? String { partials[item] = nil }
            partial = ""
            let text = (ev["transcript"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            guard !text.isEmpty else { return }
            // Its own reply heard back through the speaker is not the user.
            let recent = spoken.filter { Self.now - $0.at < LiveLogic.echoWindow }.map(\.text)
            if LiveLogic.isEcho(text, spoken: recent) {
                LiveAudio.log.info("echo ignored")
                return
            }
            transcriptAt = Self.now
            push(.you, text)
            let silent = speechStoppedAt.map { (Self.now - $0) * 1000 } ?? 0
            Task {
                await turn(["text": text, "silentMs": silent])
                if !called && !speaking { scheduleMarks() }
            }
        case "error":
            let msg = (ev["error"] as? [String: Any])?["message"] as? String ?? "transcription error"
            LiveAudio.log.error("realtime error: \(msg, privacy: .public)")
            error = msg
        default: break
        }
    }

    // MARK: Turns

    /// "Answer now": the talker answers whatever was said, without waiting for the rules.
    func answerNow() {
        clearTimers()
        let silent = speechStoppedAt.map { (Self.now - $0) * 1000 } ?? 0
        Task { await turn(["force": true, "silentMs": silent]) }
    }

    private func turn(_ body: [String: Any]) async {
        guard on, inflight == nil else { return }
        let calledAt = Self.now
        let t = Task { [weak self] in
            guard let self else { return }
            await self.runTurn(body, calledAt: calledAt)
        }
        inflight = t
        await t.value
        if inflight == t { inflight = nil }
        if !reading { idleState() }
    }

    private func runTurn(_ body: [String: Any], calledAt: Double) async {
        let stream: AsyncThrowingStream<String, Error>
        do {
            guard let s = try await client.liveTurn(session, body: body) else { return }
            stream = s
        } catch {
            if !Task.isCancelled { self.error = error.localizedDescription }
            return
        }
        // The talker was asked: no more marks for this pause.
        called = true
        clearTimers()
        var t = LiveLogic.TurnTimes(speechStopped: speechStoppedAt, transcript: transcriptAt, called: calledAt)
        times = t
        replyId = nil
        state = .thinking
        var done: LiveDone?
        do {
            for try await line in stream {
                guard !Task.isCancelled else { break }
                switch LiveLogic.parseLine(line) {
                case .decision?: t.decision = Self.now; times?.decision = t.decision
                case .sentence(let text)?:
                    if t.firstSentence == nil { t.firstSentence = Self.now; times?.firstSentence = t.firstSentence }
                    if let id = replyId { edit(id) { $0.text += " " + text } } else { replyId = push(.live, text, notRead: !speakOn) }
                    if speakOn { enqueue(text) }
                case .done(let d)?: done = d
                case nil: break
                }
            }
        } catch { /* cancelled: the user talked over it */ }
        guard let done, !Task.isCancelled else { return }
        if let task = done.task {
            if let id = replyId { edit(id) { $0.task = task } } else { replyId = push(.live, "", task: task) }
        }
        if let e = done.error { error = e }
        if let ft = times?.firstAudio { t.firstAudio = ft }
        pendingLatency = LiveLogic.latencyRecord(t, done: done, speak: speakOn)
        // Nothing to read (silent, speech off): the record is whole now.
        if !reading && queue.isEmpty { postLatency() }
    }

    private func postLatency() {
        guard let rec = pendingLatency else { return }
        pendingLatency = nil
        let c = client, s = session
        Task { try? await c.liveLatency(s, rec) }
    }

    /// Ask again at each mark of silence still ahead, until the talker was asked or speech resumes.
    private func scheduleMarks() {
        clearTimers()
        guard let stopped = speechStoppedAt else { return }
        let silent = (Self.now - stopped) * 1000
        for m in LiveLogic.marksAfter(marks, silentMs: silent) {
            after(m - silent) { [weak self] in
                guard let self, !self.speaking, !self.called, let at = self.speechStoppedAt else { return }
                Task { await self.turn(["silentMs": (Self.now - at) * 1000]) }
            }
        }
    }

    private func after(_ ms: Double, _ fn: @escaping @MainActor () -> Void) {
        timers.append(Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(Int(ms)))
            if !Task.isCancelled { fn() }
        })
    }

    private func clearTimers() {
        timers.forEach { $0.cancel() }
        timers = []
    }

    private func bargeIn() {
        LiveAudio.log.info("barge-in: reading=\(self.reading) turn=\(self.inflight != nil)")
        if let t = inflight {
            t.cancel()
            inflight = nil
            let c = client, s = session
            Task { try? await c.liveInterrupt(s) }
        }
        silence()
        postLatency()
        state = .hearing
    }

    // MARK: Reading aloud

    /// A sentence to read: its audio is asked for now, so it is ready when its turn comes.
    private func enqueue(_ text: String) {
        let c = client
        queue.append((text, Task { try? await c.speak(text) }))
        if !reading { Task { await readNext() } }
    }

    private func readNext() async {
        guard !reading else { return }
        reading = true
        let gen = readGen
        while !queue.isEmpty, on, speakOn, gen == readGen {
            let next = queue.removeFirst()
            spoken = spoken.filter { Self.now - $0.at < LiveLogic.echoWindow } + [(next.text, Self.now)]
            state = .speaking
            let data = await next.audio.value
            guard gen == readGen else { break }
            if let data, let audio, await audio.play(data, onStart: { [weak self] in Task { @MainActor in self?.firstSound() } }) {
                continue
            }
            guard gen == readGen else { break }
            await fallback(next.text)
        }
        reading = false
        postLatency()
        if inflight == nil { idleState() }
    }

    /// The first sound of a turn: the end of its latency.
    private func firstSound() {
        guard times != nil, times?.firstAudio == nil else { return }
        let at = Self.now
        times?.firstAudio = at
        if var rec = pendingLatency, let t = times {
            rec["firstSentenceToAudio"] = t.firstSentence.map { Int(((at - $0) * 1000).rounded()) } ?? NSNull()
            rec["speechStopToFirstAudio"] = (t.speechStopped ?? t.transcript).map { Int(((at - $0) * 1000).rounded()) } ?? NSNull()
            pendingLatency = rec
        }
    }

    /// The server's voice failed: the device's own reads the sentence.
    private func fallback(_ text: String) async {
        firstSound()
        let u = AVSpeechUtterance(string: text)
        u.voice = AVSpeechSynthesisVoice(language: Speaker.looksCroatian(text) ? "hr-HR" : "en-US")
        synth.speak(u)
        let gen = readGen
        try? await Task.sleep(for: .milliseconds(100))
        while synth.isSpeaking && gen == readGen { try? await Task.sleep(for: .milliseconds(100)) }
    }

    /// Stop reading at once (Speak replies went off, talking over it, leaving): the reply stays as
    /// text, marked not read.
    func silence() {
        let wasReading = reading || !queue.isEmpty
        readGen += 1
        queue.forEach { $0.audio.cancel() }
        queue = []
        audio?.stopPlaying()
        synth.stopSpeaking(at: .immediate)
        if wasReading, let id = replyId { edit(id) { $0.notRead = true } }
    }

    // MARK: Debug feed (the Simulator has no mic to talk into)

    /// `-liveFeed a.wav,b.wav` (Debug builds): these files are streamed instead of the mic, each
    /// `-liveFeedGap` seconds (default 6) after the previous one ended, then silence.
    static var feedFiles: [String] {
        #if DEBUG
        (UserDefaults.standard.string(forKey: "liveFeed") ?? "").split(separator: ",").map(String.init)
        #else
        []
        #endif
    }

    private func startFeed(_ files: [String]) {
        let gap = UserDefaults.standard.double(forKey: "liveFeedGap")
        let chunks = files.map { Self.pcm(of: $0) }
        feedTask = Task { [weak self] in
            let silence = Data(count: 4800)   // 100 ms at 24 kHz, 16-bit
            var pending = chunks
            var waitChunks = 10
            while !Task.isCancelled {
                guard let ws = self?.ws else { try? await Task.sleep(for: .milliseconds(100)); continue }
                if waitChunks > 0 || pending.isEmpty {
                    LiveSession.append(silence, to: ws)
                    waitChunks -= 1
                } else {
                    for c in pending.removeFirst() {
                        guard !Task.isCancelled else { return }
                        LiveSession.append(c, to: self?.ws)
                        try? await Task.sleep(for: .milliseconds(100))
                    }
                    waitChunks = Int((gap > 0 ? gap : 6) * 10)
                    continue
                }
                try? await Task.sleep(for: .milliseconds(100))
            }
        }
    }

    /// A sound file → 100 ms chunks of 24 kHz mono PCM16.
    private static func pcm(of path: String) -> [Data] {
        guard let file = try? AVAudioFile(forReading: URL(fileURLWithPath: path)),
              let src = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(file.length)),
              (try? file.read(into: src)) != nil,
              let fmt = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 24_000, channels: 1, interleaved: false),
              let out = LiveAudio.convert(src, to: fmt), let ch = out.floatChannelData?[0] else {
            LiveAudio.log.error("feed: cannot read \(path, privacy: .public)")
            return []
        }
        let all = LiveLogic.pcm16(UnsafeBufferPointer(start: ch, count: Int(out.frameLength)))
        return stride(from: 0, to: all.count, by: 4800).map { all.subdata(in: $0..<min($0 + 4800, all.count)) }
    }
}
