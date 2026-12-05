import Foundation

// Voice mode's reading queue for one session (pure; a port of web/ui/src/lib/voiceQueue.ts, same
// rules and tests). The store and the player that drives it are in VoiceQueues.swift.
//
// Every poll hands over the session's final replies in chat order. The track remembers each reply
// it has seen (`known`) and queues the new ones, so a reply is read once, in order, each to its end:
// a newer reply waits for the one being read instead of cutting it.
//
// Identity across polls: a reply's text and transcript time. The chat window slides and can grow
// backwards ("Load older"), so a reply counts as new only after the last one already known.
// Claude glues the blocks of one API message into one reply as they are written: a reply that
// starts with the latest known reply's text and is longer is that reply grown, not a new one. Its
// queued item takes the longer text; once its reading has started, only the added text is queued
// after it.

struct VoiceReply: Equatable {
    var text: String
    var ts: Double?
}

/// One reading: a whole reply, or (`from` > 0) the text a reply grew by after its reading began.
struct VoiceItem: Equatable {
    var id: String
    /// The known reply it reads.
    var of: String
    /// Where in that reply's text it starts (in characters).
    var from: Int
    var text: String
}

struct VoiceTrack: Equatable {
    struct Known: Equatable { var id: String; var text: String; var ts: Double? }

    var known: [Known] = []
    /// Waiting to be read, oldest first; the one being read stays at its place until it ends.
    var queue: [VoiceItem] = []
    /// The item being read, or nil.
    var reading: String?
    var seq = 0

    static let knownMax = 200

    /// Replies waiting after the one being read.
    var more: Int { max(0, queue.count - (reading == nil ? 0 : 1)) }

    private static func item(_ k: Known, from: Int, text: String) -> VoiceItem {
        VoiceItem(id: "\(k.id):\(from)", of: k.id, from: from, text: text)
    }

    private static func blank(_ s: String) -> Bool { s.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

    /// A track for a session whose voice mode starts reading now: every reply is known, and only
    /// replies newer than `since` (a `replied_at` the user had already heard through) are queued.
    /// `read: false` (replies not read aloud) queues nothing.
    init(replies: [VoiceReply], since: Double? = nil, read: Bool = true) {
        for r in replies {
            let k = Known(id: "r\(seq)", text: r.text, ts: r.ts)
            seq += 1
            known.append(k)
            if read, let since, let ts = r.ts, ts > since, !Self.blank(r.text) {
                queue.append(Self.item(k, from: 0, text: r.text))
            }
        }
        known = Array(known.suffix(Self.knownMax))
    }

    /// The track after a poll: new replies queued in order, a grown reply's text taken in.
    func adding(_ replies: [VoiceReply], read: Bool = true) -> VoiceTrack {
        var used = Set<Int>()
        var last = -1 // index in `replies` of the last reply already known
        for (i, r) in replies.enumerated() {
            guard let j = known.indices.first(where: { !used.contains($0) && known[$0].text == r.text && known[$0].ts == r.ts }) else { continue }
            used.insert(j)
            last = i
        }

        var next = self
        var changed = false

        // The latest known reply, grown: it is the first reply after the last exact match.
        if let li = known.indices.last, !used.contains(li), last + 1 < replies.count {
            let lk = known[li], r = replies[last + 1]
            if r.text.count > lk.text.count, r.text.hasPrefix(lk.text), r.ts == nil || lk.ts == nil || r.ts! >= lk.ts! {
                let grown = Known(id: lk.id, text: r.text, ts: r.ts)
                next.known[li] = grown
                if read {
                    if let qi = next.queue.firstIndex(where: { $0.of == lk.id && $0.id != reading }) {
                        next.queue[qi].text = String(r.text.dropFirst(next.queue[qi].from)).trimmingCharacters(in: .whitespacesAndNewlines)
                    } else {
                        let rest = String(r.text.dropFirst(lk.text.count)).trimmingCharacters(in: .whitespacesAndNewlines)
                        if !rest.isEmpty { next.queue.append(Self.item(grown, from: lk.text.count, text: rest)) }
                    }
                }
                last += 1
                changed = true
            }
        }

        // Nothing matched (the window moved past every known reply): what is newer than all of them.
        let maxTs = next.known.compactMap(\.ts).max()
        let fresh: [VoiceReply]
        if last >= 0 {
            fresh = Array(replies.dropFirst(last + 1))
        } else if let maxTs {
            fresh = replies.filter { ($0.ts ?? -.infinity) > maxTs }
        } else {
            fresh = next.known.isEmpty ? replies : []
        }
        for r in fresh {
            let k = Known(id: "r\(next.seq)", text: r.text, ts: r.ts)
            next.seq += 1
            next.known.append(k)
            if read, !Self.blank(r.text) { next.queue.append(Self.item(k, from: 0, text: r.text)) }
            changed = true
        }
        guard changed else { return self }
        next.known = Array(next.known.suffix(Self.knownMax))
        return next
    }

    /// `id` starts being read.
    func starting(_ id: String) -> VoiceTrack {
        guard queue.contains(where: { $0.id == id }) else { return self }
        var t = self
        t.reading = id
        return t
    }

    /// `id` was read to its end, or skipped: it leaves the queue.
    func finishing(_ id: String) -> VoiceTrack {
        guard reading == id || queue.contains(where: { $0.id == id }) else { return self }
        var t = self
        t.queue.removeAll { $0.id == id }
        if t.reading == id { t.reading = nil }
        return t
    }

    /// `id`'s reading was cut from outside (the user left the session, another reading took over):
    /// it stays first, to be read again.
    func interrupting(_ id: String) -> VoiceTrack {
        guard reading == id else { return self }
        var t = self
        t.reading = nil
        return t
    }

    /// Stop: nothing waits any more (the replies stay known, so none is read later).
    func cleared() -> VoiceTrack {
        guard !queue.isEmpty || reading != nil else { return self }
        var t = self
        t.queue = []
        t.reading = nil
        return t
    }
}
