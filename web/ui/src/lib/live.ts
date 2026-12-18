// Live voice (plain/internal/features/live.plain): pure helpers — the chunk slider, and which of the
// session's replies are new since Live started (to read them aloud).
import { isSilentReply, parseMeetingPrompt } from '@/lib/meetings'

/** The chunk slider (§live.recorder): 10–60 s in steps of 5, 20 at first, kept on the device. */
export const CHUNK_KEY = 'fleet.live.chunkSec'
export const CHUNK_MIN = 10
export const CHUNK_MAX = 60
export const CHUNK_STEP = 5
export const CHUNK_DEFAULT = 20
/** A chunk ends at the first pause of PAUSE_MS after its length, at its length plus this at the latest. */
export const CHUNK_GRACE_MS = 30_000
/** The pause that ends a chunk, and the quiet a reply waits for before it is read (§live.read-aloud). */
export const LIVE_PAUSE_MS = 1500
/** Below this level the mic hears silence (§live.recorder). */
export const SILENCE_LEVEL = 0.05
/** A segment with less speech than this is sent as silent: not transcribed (§live.recorder). */
export const MIN_VOICED_MS = 200
/**
 * While a reply is read the mic stays on (§live.read-aloud): only this level counts as the user's
 * voice, so the speaker's own sound, mostly removed by echo cancellation, does not; the user
 * talking over the reading for BARGE_MS stops it.
 */
export const BARGE_LEVEL = 0.2
export const BARGE_MS = 400

/** The level that counts as speech now. */
export const voiceLevel = (reading: boolean) => (reading ? BARGE_LEVEL : SILENCE_LEVEL)

/**
 * Send now may go (§live.hold-answer): not while the answer to the last one is awaited and the
 * user has said nothing since, so a second tap does not send an empty ask.
 */
export const maySend = ({ answering, spokeSinceAsk }: { answering: boolean; spokeSinceAsk: boolean }) => !answering || spokeSinceAsk

/** The read-aloud switch (§live.read-aloud): off at first on the web. */
export const LIVE_SPEAK_KEY = 'fleet.live.speak'

export function clampChunk(v: unknown): number {
  const n = Number(v)
  if (!Number.isFinite(n)) return CHUNK_DEFAULT
  return Math.min(CHUNK_MAX, Math.max(CHUNK_MIN, Math.round(n / CHUNK_STEP) * CHUNK_STEP))
}

interface ChatLike {
  kind: string
  text: string
  final?: boolean
  queued?: boolean
  ts?: number | null
}

/** A reply's identity across polls: its time and text. */
export const replyKey = (m: ChatLike) => `${m.ts ?? ''}:${m.text.length}:${m.text.slice(0, 40)}`

/**
 * The final replies of the session after the Live's brief went in, minus `.` and those already
 * `seen`, oldest first: what is read aloud next (§live.read-aloud). The brief may be wrapped as
 * pasted text, or scrolled out of the messages fetched: then the first of this Live's prompts
 * that is there starts it.
 */
export function newReplies(rec: string, messages: ChatLike[], seen: Set<string>): { key: string; text: string }[] {
  const ours = (m: ChatLike) => {
    if (m.kind !== 'user' || m.queued || typeof m.text !== 'string') return null
    const p = parseMeetingPrompt(m.text)
    return p?.live && p.rec === rec ? p : null
  }
  const start = messages.findIndex((m) => ours(m) != null)
  if (start < 0) return []
  const out: { key: string; text: string }[] = []
  // The brief's own reply (`.`, or a greeting) is not read.
  let afterBrief = ours(messages[start])?.kind === 'start'
  for (const m of messages.slice(start + 1)) {
    if (m.kind === 'user') {
      afterBrief = false
      continue
    }
    if (afterBrief || m.kind !== 'assistant' || m.final === false || !m.text?.trim() || isSilentReply(m)) continue
    const key = replyKey(m)
    if (!seen.has(key)) out.push({ key, text: m.text.trim() })
  }
  return out
}

/**
 * A reply may be read aloud now (§live.read-aloud): the mic is off (nothing to interrupt), or the
 * user has been quiet for LIVE_PAUSE_MS. `quietSince`: since when the input is below the silence
 * level, null while the user talks.
 */
export function mayRead({ micOn, quietSince, now }: { micOn: boolean; quietSince: number | null; now: number }): boolean {
  return !micOn || (quietSince != null && now - quietSince >= LIVE_PAUSE_MS)
}
