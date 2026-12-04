import AVFoundation
import Observation

/// Reads replies aloud through the server's `/api/speak` (mp3). The reply is cut into chunks,
/// a short first one so speech starts quickly; all are requested in parallel and played in order
/// (web: lib/operator.ts speechChunks). Falls back to the device's own voice when the server fails.
@MainActor @Observable
final class Speaker: NSObject, AVAudioPlayerDelegate {
    var isSpeaking = false
    /// Reading speed, remembered on the device (1, 1.25, 1.5 or 2×).
    var rate: Float = (UserDefaults.standard.object(forKey: "speech.rate") as? Float) ?? 1.0 {
        didSet {
            UserDefaults.standard.set(rate, forKey: "speech.rate")
            player?.rate = rate
        }
    }
    static let rates: [Float] = [1, 1.25, 1.5, 2]

    func cycleRate() {
        let i = Self.rates.firstIndex(of: rate) ?? 0
        rate = Self.rates[(i + 1) % Self.rates.count]
    }

    static func label(_ r: Float) -> String {
        r == 1 ? "1×" : String(format: "%g×", r)
    }

    private var player: AVAudioPlayer?
    private var queue: [Task<Data?, Never>] = []
    private var runTask: Task<Void, Never>?
    private let synth = AVSpeechSynthesizer()
    private var finished: CheckedContinuation<Void, Never>?

    func speak(_ text: String, client: FleetClient) {
        stop()
        let chunks = Self.chunks(Self.plain(text))
        guard !chunks.isEmpty else { return }
        isSpeaking = true
        queue = chunks.map { chunk in Task { try? await client.speak(chunk) } }
        runTask = Task { [weak self] in
            guard let self else { return }
            for (i, job) in self.queue.enumerated() {
                if Task.isCancelled { break }
                if let data = await job.value {
                    await self.play(data)
                } else {
                    await self.fallback(chunks[i])
                }
            }
            self.isSpeaking = false
        }
    }

    func stop() {
        runTask?.cancel()
        runTask = nil
        queue.forEach { $0.cancel() }
        queue = []
        player?.stop()
        player = nil
        synth.stopSpeaking(at: .immediate)
        finished?.resume()
        finished = nil
        isSpeaking = false
    }

    private func play(_ data: Data) async {
        guard let p = try? AVAudioPlayer(data: data) else { return }
        p.enableRate = true
        p.rate = rate
        p.delegate = self
        player = p
        await withCheckedContinuation { c in
            finished = c
            if !p.play() { finished = nil; c.resume() }
        }
    }

    private func fallback(_ text: String) async {
        let u = AVSpeechUtterance(string: text)
        u.voice = AVSpeechSynthesisVoice(language: Self.looksCroatian(text) ? "hr-HR" : "en-US")
        u.rate = AVSpeechUtteranceDefaultSpeechRate * rate
        synth.speak(u)
        while synth.isSpeaking && !Task.isCancelled { try? await Task.sleep(for: .milliseconds(150)) }
    }

    nonisolated func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
        Task { @MainActor in
            self.finished?.resume()
            self.finished = nil
        }
    }

    // MARK: Text

    static func plain(_ md: String) -> String {
        var out: [String] = []
        var inCode = false
        for line in md.components(separatedBy: "\n") {
            if line.trimmingCharacters(in: .whitespaces).hasPrefix("```") { inCode.toggle(); continue }
            if inCode || line.hasPrefix("|") { continue }
            out.append(line)
        }
        return out.joined(separator: "\n")
    }

    static func chunks(_ text: String) -> [String] {
        let sentences = text.replacingOccurrences(of: "\n", with: " ")
        var parts: [String] = []
        sentences.enumerateSubstrings(in: sentences.startIndex..., options: .bySentences) { s, _, _, _ in
            if let s { parts.append(s.trimmingCharacters(in: .whitespaces)) }
        }
        var chunks: [String] = []
        var current = ""
        for p in parts where !p.isEmpty {
            let limit = chunks.isEmpty ? 200 : 500
            if !current.isEmpty && current.count + p.count + 1 > limit && current.count >= 60 {
                chunks.append(current)
                current = p
            } else {
                current = current.isEmpty ? p : current + " " + p
            }
        }
        if !current.isEmpty { chunks.append(current) }
        return chunks
    }

    static func looksCroatian(_ t: String) -> Bool {
        t.range(of: "[čćžšđČĆŽŠĐ]", options: .regularExpression) != nil
            || [" je ", " da ", " sam ", " što ", " nije "].contains { t.lowercased().contains($0) }
    }
}
