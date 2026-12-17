import Foundation

/// Meetings (web: lib/meetings.ts, web/lib/meetings.mjs): a memo recording linked to one session.
/// Pure helpers, the same rules as the web client's.
enum Meetings {
    struct Prompt: Equatable {
        enum Kind: String { case start, transcript, ask, end }
        var kind: Kind
        var rec: String
        /// transcript: the span of its lines (`HH:MM:SS`).
        var from: String?
        var to: String?
        /// ask: the typed question.
        var question: String?
        /// A Live voice's prompt (`[Fleet live …]`), not a meeting's.
        var live = false
    }

    private static let head = try! NSRegularExpression(pattern: #"^\[Fleet (meeting|live) (\S+) · (start|transcript|ask|end)(?: (\S+)–(\S+))?\]"#)

    private static let pastedOpen = try! NSRegularExpression(pattern: #"^\s*<pasted_content(?:\s[^>]*)?>\n?"#)
    private static let pastedClose = try! NSRegularExpression(pattern: #"\n?</pasted_content(?:\s[^>]*)?>\s*$"#)

    /// A prompt's text without the `<pasted_content …>` wrapper Claude Code puts around a long one.
    static func promptText(_ text: String) -> String {
        var t = text
        for re in [pastedOpen, pastedClose] {
            t = re.stringByReplacingMatches(in: t, range: NSRange(t.startIndex..., in: t), withTemplate: "")
        }
        return t
    }

    /// A prompt Fleet typed into a meeting's session, or nil for anything else.
    static func parse(_ raw: String?) -> Prompt? {
        guard let raw else { return nil }
        let text = promptText(raw)
        guard let m = head.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) else { return nil }
        func group(_ i: Int) -> String? { Range(m.range(at: i), in: text).map { String(text[$0]) } }
        guard let rec = group(2), let kind = group(3).flatMap(Prompt.Kind.init(rawValue:)) else { return nil }
        let rest = Range(m.range, in: text).map { String(text[$0.upperBound...]) } ?? ""
        let question = rest.components(separatedBy: "\n").first { $0.hasPrefix("Question: ") }
            .map { String($0.dropFirst("Question: ".count)) }
        return Prompt(kind: kind, rec: rec, from: group(4), to: group(5), question: question, live: group(1) == "live")
    }

    /// The one-line label of a meeting prompt in the chat.
    static func label(_ p: Prompt) -> String {
        if p.live {
            switch p.kind {
            case .start: return "Live voice started"
            case .end: return "Live voice ended"
            case .ask: return "Answer"
            case .transcript: break
            }
        }
        switch p.kind {
        case .start: return "Meeting started · \(p.rec)"
        case .transcript: return "Transcript \(p.from ?? "")–\(p.to ?? "")"
        case .ask: return p.question.map { "Ask · \($0)" } ?? "Ask"
        case .end: return "Meeting ended"
        }
    }

    /// A new meeting's session name: `meeting-HHMM`.
    static func sessionName(_ now: Date = Date()) -> String {
        let c = Calendar.current.dateComponents([.hour, .minute], from: now)
        return String(format: "meeting-%02d%02d", c.hour ?? 0, c.minute ?? 0)
    }

    /// A recording's id: `yyyymmdd-hhmmss-xxxx` (the server's validRecordingId).
    static func recId(_ now: Date = Date()) -> String {
        let c = Calendar.current.dateComponents([.year, .month, .day, .hour, .minute, .second], from: now)
        let chars = Array("abcdefghijklmnopqrstuvwxyz0123456789")
        let tail = String((0..<4).map { _ in chars.randomElement()! })
        return String(format: "%04d%02d%02d-%02d%02d%02d-", c.year ?? 0, c.month ?? 0, c.day ?? 0, c.hour ?? 0, c.minute ?? 0, c.second ?? 0) + tail
    }

    // MARK: Segment cut (web: lib/segmentCut.ts)

    static let minSegment: TimeInterval = 25
    static let maxSegment: TimeInterval = 35
    static let pause: TimeInterval = 0.3
    /// Input below this level (0…1) counts as a pause.
    static let silenceLevel: Float = 0.05

    /// Cut the segment now: at a pause once it is long enough, and always at the longest.
    /// `min` / `max` / `pause`: Live voice's own lengths and pause (its chunk slider, §live.recorder).
    static func shouldCut(now: Date, startedAt: Date, quietSince: Date?,
                          min: TimeInterval = minSegment, max: TimeInterval = maxSegment,
                          pause: TimeInterval = Meetings.pause) -> Bool {
        let age = now.timeIntervalSince(startedAt)
        if age >= max { return true }
        guard age >= min, let q = quietSince else { return false }
        return now.timeIntervalSince(q) >= pause
    }

    // MARK: Ask answer

    private static func isAsk(_ rec: String, _ m: Message) -> Bool {
        m.kind == "user" && m.queued != true
            && (promptText(m.text).hasPrefix("[Fleet meeting \(rec) · ask]") || promptText(m.text).hasPrefix("[Fleet live \(rec) · ask]"))
    }

    /// A Live session's "nothing to say" reply (§live.prompts): never shown, never read.
    static func isSilentReply(_ m: Message) -> Bool {
        m.kind == "assistant" && m.text.trimmingCharacters(in: .whitespacesAndNewlines) == "."
    }

    /// How many ask prompts of `rec` the session has had so far.
    static func askCount(_ rec: String, _ messages: [Message]) -> Int { messages.filter { isAsk(rec, $0) }.count }

    /// The session's answer to an ask sent when it had `before` of them: the last final reply of
    /// the turn that followed the newest ask prompt — once a later prompt (the transcript goes on
    /// after an Answer) is in the chat, or the session is idle; else nil.
    static func askAnswer(_ rec: String, _ messages: [Message], idle: Bool, before: Int) -> String? {
        guard askCount(rec, messages) > before, let last = messages.lastIndex(where: { isAsk(rec, $0) }) else { return nil }
        var reply: String?
        for m in messages[(last + 1)...] {
            if m.kind == "user" { return reply }
            if m.isFinalAssistant, !m.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                reply = m.text.trimmingCharacters(in: .whitespacesAndNewlines)
            }
        }
        return idle ? reply : nil
    }
}

/// The session a meeting recording is linked to.
struct MeetingSession: Equatable, Codable {
    var host: String
    var id: String
}
