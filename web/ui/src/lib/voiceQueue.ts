// Voice mode's reading queue for one session (pure; the store is hooks/useVoiceQueue.ts).
//
// Every poll hands over the session's final replies in chat order. The track remembers each
// reply it has seen (`known`) and queues the new ones, so a reply is read once, in order, each
// to its end: a newer reply waits for the one being read instead of cutting it.
//
// Identity across polls: a reply's text and transcript time. The chat window slides and can grow
// backwards ("load earlier"), so a reply counts as new only after the last one already known.
// Claude glues the blocks of one API message into one reply as they are written: a reply that
// starts with the latest known reply's text and is longer is that reply grown, not a new one.
// Its queued item takes the longer text; once its reading has started, only the added text is
// queued after it.

export interface Reply {
  text: string
  ts: number | null
}

/** One reading: a whole reply, or (`from` > 0) the text a reply grew by after its reading began. */
export interface VoiceItem {
  id: string
  /** The known reply it reads. */
  of: string
  /** Where in that reply's text it starts. */
  from: number
  text: string
}

interface Known {
  id: string
  text: string
  ts: number | null
}

export interface VoiceTrack {
  known: Known[]
  /** Waiting to be read, oldest first; the one being read stays at its place until it ends. */
  queue: VoiceItem[]
  /** The item being read, or null. */
  reading: string | null
  seq: number
}

const KNOWN_MAX = 200

function item(k: Known, from: number, text: string): VoiceItem {
  return { id: `${k.id}:${from}`, of: k.id, from, text }
}

/**
 * A track for a session whose voice mode starts reading now: every reply is known, and only
 * replies newer than `since` (a `replied_at` the user had already heard through) are queued.
 * `read: false` (replies not read aloud) queues nothing.
 */
export function newTrack(replies: Reply[], since?: number | null, { read = true } = {}): VoiceTrack {
  const known: Known[] = []
  const queue: VoiceItem[] = []
  let seq = 0
  for (const r of replies) {
    const k = { id: `r${seq++}`, text: r.text, ts: r.ts }
    known.push(k)
    if (read && since != null && r.ts != null && r.ts > since && r.text.trim()) queue.push(item(k, 0, r.text))
  }
  return { known: known.slice(-KNOWN_MAX), queue, reading: null, seq }
}

/** The track after a poll: new replies queued in order, a grown reply's text taken in. */
export function addReplies(track: VoiceTrack, replies: Reply[], { read = true } = {}): VoiceTrack {
  const used = new Set<number>()
  let last = -1 // index in `replies` of the last reply already known
  replies.forEach((r, i) => {
    const j = track.known.findIndex((k, n) => !used.has(n) && k.text === r.text && k.ts === r.ts)
    if (j < 0) return
    used.add(j)
    last = i
  })

  const known = [...track.known]
  let queue = track.queue
  let seq = track.seq
  let changed = false

  // The latest known reply, grown: it is the first reply after the last exact match.
  const li = known.length - 1
  const lk = known[li]
  const next = replies[last + 1]
  if (lk && !used.has(li) && next && next.text.length > lk.text.length && next.text.startsWith(lk.text) && (next.ts == null || lk.ts == null || next.ts >= lk.ts)) {
    const grown = { ...lk, text: next.text, ts: next.ts }
    known[li] = grown
    if (read) {
      const qi = queue.findIndex((q) => q.of === lk.id && q.id !== track.reading)
      if (qi >= 0) {
        queue = queue.map((q, n) => (n === qi ? { ...q, text: next.text.slice(q.from).trim() } : q))
      } else {
        const rest = next.text.slice(lk.text.length).trim()
        if (rest) queue = [...queue, item(grown, lk.text.length, rest)]
      }
    }
    last += 1
    changed = true
  }

  // Nothing matched (the window moved past every known reply): what is newer than all of them.
  const maxTs = known.reduce<number | null>((m, k) => (k.ts != null && (m == null || k.ts > m) ? k.ts : m), null)
  const fresh = last >= 0 ? replies.slice(last + 1) : replies.filter((r) => (maxTs == null ? !known.length : r.ts != null && r.ts > maxTs))
  for (const r of fresh) {
    const k = { id: `r${seq++}`, text: r.text, ts: r.ts }
    known.push(k)
    if (read && r.text.trim()) queue = [...queue, item(k, 0, r.text)]
    changed = true
  }
  if (!changed) return track
  return { known: known.slice(-KNOWN_MAX), queue, reading: track.reading, seq }
}

/** `id` starts being read. */
export function startItem(track: VoiceTrack, id: string): VoiceTrack {
  return track.queue.some((q) => q.id === id) ? { ...track, reading: id } : track
}

/** `id` was read to its end, or skipped: it leaves the queue. */
export function finishItem(track: VoiceTrack, id: string): VoiceTrack {
  if (track.reading !== id && !track.queue.some((q) => q.id === id)) return track
  return { ...track, queue: track.queue.filter((q) => q.id !== id), reading: track.reading === id ? null : track.reading }
}

/** `id`'s reading was cut from outside (the user left the session, another reading took over): it stays first, to be read again. */
export function interruptItem(track: VoiceTrack, id: string): VoiceTrack {
  return track.reading === id ? { ...track, reading: null } : track
}

/** Stop: nothing waits any more (the replies stay known, so none is read later). */
export function clearQueue(track: VoiceTrack): VoiceTrack {
  return track.queue.length || track.reading ? { ...track, queue: [], reading: null } : track
}
