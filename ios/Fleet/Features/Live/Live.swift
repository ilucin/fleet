import Foundation

/// Live voice (plain/internal/clients/ios-live.plain, web: lib/live.ts): pure helpers — the chunk
/// slider, the status line, and which of the session's replies are new since Live started (to read
/// them aloud). The same rules as the web client's.
enum Live {
    /// The chunk slider (§iosliv.segments): 10–60 s in steps of 5, 20 at first, kept on the device.
    static let chunkKey = "fleet.live.chunkSec"
    static let chunkMin = 10
    static let chunkMax = 60
    static let chunkStep = 5
    static let chunkDefault = 20
    /// A chunk ends at the first `pause` after its length, at its length plus this at the latest.
    static let chunkGrace: TimeInterval = 30
    /// The pause that ends a chunk, and the quiet a reply waits for before it is read (§live.read-aloud).
    static let pause: TimeInterval = 1.5
    /// A segment with less speech than this is sent as silent: not transcribed.
    static let minVoiced: TimeInterval = 0.2
    /// While a reply is read the mic stays on (§live.read-aloud): only this level counts as the
    /// user's voice, so the speaker's own sound (mostly removed by the voice-chat echo cancelling)
    /// does not; the user talking over the reading for `bargeTime` stops it.
    static let bargeLevel: Float = 0.2
    static let bargeTime: TimeInterval = 0.4

    /// The level that counts as speech now.
    static func voiceLevel(reading: Bool) -> Float { reading ? bargeLevel : Meetings.silenceLevel }

    /// Send now may go (§live.hold-answer): not while the last answer is awaited and the user has
    /// said nothing since, so a second tap does not send an empty ask.
    static func maySend(answering: Bool, spokeSinceAsk: Bool) -> Bool { !answering || spokeSinceAsk }

    /// The read-aloud switch (§iosliv.read-aloud): on at first on iOS.
    static let speakKey = "fleet.live.speak"
    /// `…/beat` while a Live runs (§live.abandoned).
    static let beatInterval: TimeInterval = 60
    /// How often the session's chat is looked at for replies and the Answer.
    static let pollInterval: TimeInterval = 2.5

    static func clampChunk(_ v: Double?) -> Int {
        guard let v, v.isFinite else { return chunkDefault }
        let stepped = Int((v / Double(chunkStep)).rounded()) * chunkStep
        return min(chunkMax, max(chunkMin, stepped))
    }

    /// The status line of the bar (§live.bar).
    struct State: Equatable {
        var starting = false
        var ending = false
        var reading = false
        var answering = false
        var held = false
        var micOn = true
    }

    static func status(_ s: State) -> String {
        if s.starting { return "Connecting…" }
        if s.ending { return "Ending…" }
        if s.reading { return "Reading the reply" }
        if s.answering { return "Fleet is answering…" }
        if s.held { return "Holding — not sent yet" }
        if !s.micOn { return "Mic paused" }
        return "Listening"
    }

    /// A reply may be read aloud now (§live.read-aloud): the mic is off (nothing to interrupt), or the
    /// user has been quiet for `pause`. `quietSince`: since when the input is below the silence
    /// level, nil while the user talks.
    static func mayRead(micOn: Bool, quietSince: Date?, now: Date) -> Bool {
        guard micOn else { return true }
        guard let q = quietSince else { return false }
        return now.timeIntervalSince(q) >= pause
    }

    /// Hold while not held and the mic is on; Answer while held or the mic is paused (§live.hold-answer).
    static func showsAnswer(held: Bool, micOn: Bool) -> Bool { held || !micOn }

    /// A reply's identity across polls: its time and text.
    static func replyKey(_ m: Message) -> String {
        "\(m.ts.map { String(format: "%.0f", $0) } ?? ""):\(m.text.count):\(m.text.prefix(40))"
    }

    /// The final replies of the session after the Live's brief went in, minus `.` and those already
    /// `seen`, oldest first: what is read aloud next (§live.read-aloud). The brief's own reply is not read.
    /// The brief may be wrapped as pasted text, or scrolled out of the messages fetched: then the
    /// first of this Live's prompts that is there starts it.
    static func newReplies(_ rec: String, _ messages: [Message], seen: Set<String>) -> [(key: String, text: String)] {
        func ours(_ m: Message) -> Meetings.Prompt? {
            guard m.kind == "user", m.queued != true, let p = Meetings.parse(m.text), p.live, p.rec == rec else { return nil }
            return p
        }
        guard let start = messages.firstIndex(where: { ours($0) != nil }) else { return [] }
        var out: [(key: String, text: String)] = []
        var afterBrief = ours(messages[start])?.kind == .start
        for m in messages[(start + 1)...] {
            if m.kind == "user" { afterBrief = false; continue }
            let text = m.text.trimmingCharacters(in: .whitespacesAndNewlines)
            if afterBrief || !m.isFinalAssistant || text.isEmpty || Meetings.isSilentReply(m) { continue }
            let key = replyKey(m)
            if !seen.contains(key) { out.append((key, text)) }
        }
        return out
    }
}
