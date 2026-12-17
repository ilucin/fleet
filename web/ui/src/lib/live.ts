// Live voice (plain/internal/features/live.plain): pure helpers — the chunk slider, and which of the
// session's replies are new since Live started (to read them aloud).
import { isSilentReply } from '@/lib/meetings'

/** The chunk slider (§live.recorder): 10–60 s in steps of 5, 20 at first, kept on the device. */
export const CHUNK_KEY = 'fleet.live.chunkSec'
export const CHUNK_MIN = 10
export const CHUNK_MAX = 60
export const CHUNK_STEP = 5
export const CHUNK_DEFAULT = 20
/** A chunk ends at the first pause after its length, at its length plus this at the latest. */
export const CHUNK_GRACE_MS = 10_000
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
 * `seen`, oldest first: what is read aloud next (§live.read-aloud).
 */
export function newReplies(rec: string, messages: ChatLike[], seen: Set<string>): { key: string; text: string }[] {
  const start = messages.findIndex((m) => m.kind === 'user' && !m.queued && typeof m.text === 'string' && m.text.startsWith(`[Fleet live ${rec} · start]`))
  if (start < 0) return []
  const out: { key: string; text: string }[] = []
  // The brief's own reply (`.`, or a greeting) is not read.
  let afterBrief = true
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
