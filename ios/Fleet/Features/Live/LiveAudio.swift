import AVFoundation
import os

/// The audio of Live voice: one AVAudioEngine whose input runs Apple's voice processing (echo
/// cancellation, noise suppression, gain) and whose output plays the replies. The replies go
/// through the same engine on purpose: the echo canceller then knows exactly what the speaker
/// plays and takes it out of the mic, so the phone does not hear itself.
///
/// The mic is resampled to 24 kHz mono 16-bit PCM in ~100 ms chunks for OpenAI Realtime.
final class LiveAudio: @unchecked Sendable {
    static let log = Logger(subsystem: "io.productive.fleet", category: "live")

    /// Each chunk of mic audio (24 kHz mono PCM16) and its level (0…1). Called off the main thread.
    var onChunk: ((Data, Float) -> Void)?
    /// The engine stopped on its own (an interruption, a route change it could not survive).
    var onFailure: ((String) -> Void)?

    private let engine = AVAudioEngine()
    private let player = AVAudioPlayerNode()
    private let pitch = AVAudioUnitTimePitch()
    private var converter: AVAudioConverter?
    private let outFormat = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 24_000, channels: 1, interleaved: false)!
    private let playFormat = AVAudioFormat(standardFormatWithSampleRate: 24_000, channels: 1)!
    private(set) var voiceProcessing = false
    private var micOn = false
    private var observers: [NSObjectProtocol] = []

    /// Reading speed, the app's (`speech.rate`).
    var rate: Float {
        get { pitch.rate }
        set { pitch.rate = newValue }
    }

    /// The audio session for talking with the phone in hand or on the table: voice chat (the system's
    /// echo cancellation), loud speaker unless a headset or Bluetooth is on.
    /// Without `mic` (the Debug feed) only playback: no input is opened.
    static func activateSession(mic: Bool = true) throws {
        let s = AVAudioSession.sharedInstance()
        if mic {
            try s.setCategory(.playAndRecord, mode: .voiceChat, options: [.defaultToSpeaker, .allowBluetoothHFP])
        } else {
            try s.setCategory(.playback, mode: .spokenAudio)
        }
        try s.setPreferredIOBufferDuration(0.02)
        try s.setActive(true)
    }

    /// Starts the engine: the player always, the mic tap when `mic` (else `feed` gives the audio).
    func start(mic: Bool) throws {
        try Self.activateSession(mic: mic)
        engine.attach(player)
        engine.attach(pitch)
        engine.connect(player, to: pitch, format: playFormat)
        engine.connect(pitch, to: engine.mainMixerNode, format: playFormat)
        if mic {
            let input = engine.inputNode
            do {
                try input.setVoiceProcessingEnabled(true)
                voiceProcessing = true
                // Keep the replies at full volume: voice processing ducks other audio by default.
                input.voiceProcessingOtherAudioDuckingConfiguration = .init(enableAdvancedDucking: false, duckingLevel: .min)
            } catch {
                Self.log.error("voice processing unavailable: \(error.localizedDescription, privacy: .public)")
            }
            let inFormat = input.outputFormat(forBus: 0)
            guard inFormat.sampleRate > 0, inFormat.channelCount > 0 else { throw LiveAudioError.noInput }
            converter = AVAudioConverter(from: inFormat, to: outFormat)
            input.installTap(onBus: 0, bufferSize: AVAudioFrameCount(inFormat.sampleRate / 10), format: inFormat) { [weak self] buf, _ in
                self?.tap(buf)
            }
            micOn = true
        }
        engine.prepare()
        try engine.start()
        observe()
        Self.log.info("audio started: mic=\(mic) vp=\(self.voiceProcessing) route=\(AVAudioSession.sharedInstance().currentRoute.outputs.first?.portType.rawValue ?? "?", privacy: .public)")
    }

    func stop() {
        observers.forEach(NotificationCenter.default.removeObserver)
        observers = []
        player.stop()
        if micOn { engine.inputNode.removeTap(onBus: 0) }
        micOn = false
        engine.stop()
        if voiceProcessing { try? engine.inputNode.setVoiceProcessingEnabled(false) }
        voiceProcessing = false
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }

    private func tap(_ buf: AVAudioPCMBuffer) {
        // A new route (a headset) can bring a new input format.
        if converter?.inputFormat != buf.format { converter = AVAudioConverter(from: buf.format, to: outFormat) }
        guard let converter else { return }
        let ratio = outFormat.sampleRate / buf.format.sampleRate
        let cap = AVAudioFrameCount(Double(buf.frameLength) * ratio) + 32
        guard let out = AVAudioPCMBuffer(pcmFormat: outFormat, frameCapacity: cap) else { return }
        var given = false
        var err: NSError?
        converter.convert(to: out, error: &err) { _, status in
            if given { status.pointee = .noDataNow; return nil }
            given = true
            status.pointee = .haveData
            return buf
        }
        guard err == nil, out.frameLength > 0, let ch = out.floatChannelData?[0] else { return }
        let samples = UnsafeBufferPointer(start: ch, count: Int(out.frameLength))
        var sum: Float = 0
        for s in samples { sum += s * s }
        let rms = sqrt(sum / Float(max(1, samples.count)))
        onChunk?(LiveLogic.pcm16(samples), min(1, rms * 4))
    }

    // MARK: Playback

    /// Plays one reply's audio (an MP3 from `/api/speak`) and returns when it has been played,
    /// false when it could not be decoded. `onStart` runs when its first sound goes out.
    func play(_ data: Data, onStart: @escaping @Sendable () -> Void) async -> Bool {
        guard let buffer = Self.decode(data, to: playFormat) else { return false }
        if !engine.isRunning { try? engine.start() }
        await withCheckedContinuation { (c: CheckedContinuation<Void, Never>) in
            player.scheduleBuffer(buffer, at: nil, options: [], completionCallbackType: .dataPlayedBack) { _ in c.resume() }
            if !player.isPlaying { player.play() }
            onStart()
        }
        return true
    }

    /// Stops what plays now (talking over it, the speak switch, leaving); a pending `play` returns.
    func stopPlaying() {
        player.stop()
    }

    /// An MP3 (or any file AVAudioFile reads) → one buffer in `format`.
    static func decode(_ data: Data, to format: AVAudioFormat) -> AVAudioPCMBuffer? {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("live-\(UUID().uuidString).mp3")
        defer { try? FileManager.default.removeItem(at: url) }
        guard (try? data.write(to: url)) != nil,
              let file = try? AVAudioFile(forReading: url, commonFormat: .pcmFormatFloat32, interleaved: false),
              file.length > 0,
              let src = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(file.length)),
              (try? file.read(into: src)) != nil else { return nil }
        return convert(src, to: format)
    }

    /// A whole buffer → `format` (rate and channels).
    static func convert(_ src: AVAudioPCMBuffer, to format: AVAudioFormat) -> AVAudioPCMBuffer? {
        if src.format == format { return src }
        guard let conv = AVAudioConverter(from: src.format, to: format),
              let out = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(Double(src.frameLength) * format.sampleRate / src.format.sampleRate) + 64)
        else { return nil }
        var given = false
        var err: NSError?
        conv.convert(to: out, error: &err) { _, status in
            if given { status.pointee = .endOfStream; return nil }
            given = true
            status.pointee = .haveData
            return src
        }
        return err == nil && out.frameLength > 0 ? out : nil
    }

    // MARK: Interruptions

    private func observe() {
        let nc = NotificationCenter.default
        observers.append(nc.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] n in
            guard let raw = n.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
                  AVAudioSession.InterruptionType(rawValue: raw) == .began else { return }
            self?.onFailure?("Live voice stopped: the audio was interrupted (a call?)")
        })
        observers.append(nc.addObserver(forName: .AVAudioEngineConfigurationChange, object: engine, queue: .main) { [weak self] _ in
            // A headset in or out: the engine stops; start it again on the new route.
            guard let self else { return }
            Self.log.info("audio route changed")
            if !self.engine.isRunning {
                do { try self.engine.start() } catch { self.onFailure?("the audio stopped: \(error.localizedDescription)") }
            }
        })
    }
}

enum LiveAudioError: LocalizedError {
    case noInput
    var errorDescription: String? { "no microphone input" }
}
