import Foundation

// Live voice (plain/internal/clients/ios-live.plain): the pure parts, the same rules as the web's
// web/ui/src/lib/live.ts — the talker's streamed answer, the echo filter, the marks of silence and
// the latency record. LiveSession wires them to the microphone, OpenAI Realtime and the player.

/// `POST /api/live/token`.
struct LiveToken: Decodable {
    var value: String
    var expiresAt: Double?
    var model: String?
    var language: String?
    /// When to ask the turn route again, in ms of silence after the last word.
    var pauseMarksMs: [Double]?
}

/// One line of a called turn's answer (application/x-ndjson).
enum LiveEvent: Equatable {
    case decision(rule: String)
    case sentence(String)
    case done(LiveDone)
}

struct LiveDone: Equatable {
    var rule: String
    var say: String
    var task: String?
    var error: String?
    var ms: [String: Double?]

    func ms(_ key: String) -> Double? { ms[key] ?? nil }
}

/// One exchange shown in the Live dock.
struct LiveEntry: Identifiable, Equatable {
    enum Role { case you, live }
    var id: Int
    var role: Role
    var text: String
    /// A task the talker handed to the session's queue.
    var task: String?
    /// Speech was off, or switched off, while this reply was read: it was not (all) heard.
    var notRead = false
}

enum LiveLogic {
    /// Whether Live voice reads replies aloud on this device (on by default).
    static let speakKey = "fleet.live.speak"
    static let defaultMarks: [Double] = [800, 1200, 2500]
    /// OpenAI Realtime's WebSocket: the token's session (transcription) is already set up.
    static let realtimeURL = URL(string: "wss://api.openai.com/v1/realtime")!
    static let bargeInMs = 400
    static let echoWindow: TimeInterval = 15
    static let maxEntries = 40

    /// One line of the stream → its event, nil for a blank or broken line.
    static func parseLine(_ line: String) -> LiveEvent? {
        guard let data = line.trimmingCharacters(in: .whitespaces).data(using: .utf8), !data.isEmpty,
              let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let type = obj["type"] as? String else { return nil }
        switch type {
        case "decision": return .decision(rule: obj["rule"] as? String ?? "")
        case "sentence": return (obj["text"] as? String).map { .sentence($0) }
        case "done":
            var ms: [String: Double?] = [:]
            for (k, v) in (obj["ms"] as? [String: Any]) ?? [:] { ms[k] = (v as? NSNumber)?.doubleValue }
            return .done(LiveDone(rule: obj["rule"] as? String ?? "", say: obj["say"] as? String ?? "",
                                  task: obj["task"] as? String, error: (obj["error"] as? String) ?? (obj["queueError"] as? String), ms: ms))
        default: return nil
        }
    }

    private static func words(_ s: String) -> [String] {
        let cleaned = s.lowercased().unicodeScalars.map { CharacterSet.letters.contains($0) || CharacterSet.decimalDigits.contains($0) ? Character($0) : " " }
        return String(cleaned).split(whereSeparator: \.isWhitespace).map(String.init)
    }

    /// Is `heard` the phone's own voice coming back through the mic? True when at least 60% of its
    /// words (three or more) are in one of the replies read in the last moments.
    static func isEcho(_ heard: String, spoken: [String]) -> Bool {
        let w = words(heard)
        guard w.count >= 3 else { return false }
        return spoken.contains { s in
            let set = Set(words(s))
            return Double(w.filter { set.contains($0) }.count) / Double(w.count) >= 0.6
        }
    }

    /// The marks still ahead after `silentMs` of silence.
    static func marksAfter(_ marks: [Double], silentMs: Double) -> [Double] {
        marks.filter { $0 > silentMs }.sorted()
    }

    /// The moments of one called turn, in seconds of a monotonic clock (nil: not reached).
    struct TurnTimes {
        var speechStopped: Double?
        var transcript: Double?
        var called: Double
        var decision: Double?
        var firstSentence: Double?
        var firstAudio: Double?
    }

    private static func d(_ a: Double?, _ b: Double?) -> Any {
        guard let a, let b else { return NSNull() }
        return Int(((b - a) * 1000).rounded())
    }

    /// One turn's latency record for `POST …/latency`: the same fields as the web's.
    static func latencyRecord(_ t: TurnTimes, done: LiveDone, speak: Bool) -> [String: Any] {
        let n = { (k: String) -> Any in done.ms(k).map { Int($0) } ?? NSNull() }
        return [
            "rule": done.rule,
            "spoke": !done.say.isEmpty,
            "task": done.task != nil,
            "speak": speak,
            "client": "ios",
            "speechToTranscript": d(t.speechStopped, t.transcript),
            "transcriptToCall": d(t.transcript, t.called),
            "callToDecision": d(t.called, t.decision),
            "serverRule": n("rule"),
            "talkerFirstWord": n("ttft"),
            "serverFirstSentence": n("firstSentence"),
            "talkerTotal": n("talker"),
            "callToFirstSentence": d(t.called, t.firstSentence),
            "firstSentenceToAudio": d(t.firstSentence, t.firstAudio),
            "speechStopToFirstAudio": d(t.speechStopped ?? t.transcript, t.firstAudio),
        ]
    }

    /// 16-bit little-endian PCM from float samples (clipped), as OpenAI Realtime takes it.
    static func pcm16(_ samples: UnsafeBufferPointer<Float>) -> Data {
        var out = Data(count: samples.count * 2)
        out.withUnsafeMutableBytes { raw in
            let p = raw.bindMemory(to: Int16.self)
            for (i, s) in samples.enumerated() {
                p[i] = Int16(max(-1, min(1, s)) * 32767).littleEndian
            }
        }
        return out
    }
}
