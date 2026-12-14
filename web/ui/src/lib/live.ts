// Live voice (web/lib/live.mjs, plain/internal/features/live.plain): the pure parts of the browser
// side — the talker's streamed answer, the echo filter, the marks of silence and the latency record.
// The hook (hooks/useLive.ts) wires them to the microphone, OpenAI Realtime and the speech player.

/** POST /api/live/token. */
export interface LiveToken {
  value: string
  expiresAt: number | null
  model: string
  language: string | null
  /** When to ask the turn route again, in ms of silence after the last word. */
  pauseMarksMs: number[]
}

/** One line of a called turn's answer (application/x-ndjson). */
export type LiveEvent =
  | { type: 'decision'; rule: string }
  | { type: 'sentence'; text: string }
  | { type: 'done'; rule: string; say: string; task: string | null; queued: boolean; queueError?: string; error?: string; ms: { rule: number; ttft: number | null; firstSentence: number | null; talker: number | null; total: number } }

/** One exchange shown in the Live dock. */
export interface LiveEntry {
  id: number
  role: 'you' | 'live'
  text: string
  /** A task the talker handed to the session's queue. */
  task?: string | null
  /** Speech was off, or switched off, while this reply was read: it was not (all) heard. */
  notRead?: boolean
}

/** Whether Live voice reads replies aloud on this device (on by default). */
export const LIVE_SPEAK_KEY = 'fleet.live.speak'

/** Where OpenAI Realtime takes the browser's WebRTC offer. */
export const REALTIME_CALLS_URL = 'https://api.openai.com/v1/realtime/calls'

/** Complete lines of a stream read so far → parsed events and the unfinished rest. */
export function parseLines(buffer: string): { events: LiveEvent[]; rest: string } {
  const parts = buffer.split('\n')
  const rest = parts.pop() ?? ''
  const events: LiveEvent[] = []
  for (const line of parts) {
    if (!line.trim()) continue
    try {
      events.push(JSON.parse(line) as LiveEvent)
    } catch {
      /* a broken line: skipped */
    }
  }
  return { events, rest }
}

const words = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter(Boolean)

/**
 * Is `heard` the device's own voice coming back through the mic? True when at least 60% of its
 * words (three or more) are in one of the replies read in the last moments.
 */
export function isEcho(heard: string, spoken: string[]): boolean {
  const w = words(heard)
  if (w.length < 3) return false
  return spoken.some((s) => {
    const set = new Set(words(s))
    return w.filter((x) => set.has(x)).length / w.length >= 0.6
  })
}

/** The marks still ahead after `silentMs` of silence. */
export function marksAfter(marks: number[], silentMs: number): number[] {
  return marks.filter((m) => m > silentMs).sort((a, b) => a - b)
}

/** The moments of one called turn, as performance.now()-like ms (null: not reached). */
export interface TurnTimes {
  /** When the speech-to-text said the user stopped speaking. */
  speechStopped: number | null
  /** When the utterance's transcript came. */
  transcript: number | null
  /** When the turn route was called with the call that asked the talker. */
  called: number
  decision: number | null
  firstSentence: number | null
  firstAudio: number | null
}

/** One turn's latency record for POST …/latency (lib/live.mjs logs it, one JSON line each). */
export function latencyRecord(t: TurnTimes, done: LiveEvent & { type: 'done' }, extra: { speak: boolean }): Record<string, number | string | boolean | null> {
  const d = (a: number | null, b: number | null) => (a != null && b != null ? Math.round(b - a) : null)
  return {
    rule: done.rule,
    spoke: Boolean(done.say),
    task: Boolean(done.task),
    speak: extra.speak,
    // The speech-to-text's end of speech → its transcript.
    speechToTranscript: d(t.speechStopped, t.transcript),
    // The transcript → the call that asked the talker (the rules waiting for the pause to grow).
    transcriptToCall: d(t.transcript, t.called),
    callToDecision: d(t.called, t.decision),
    serverRule: done.ms.rule,
    talkerFirstWord: done.ms.ttft,
    serverFirstSentence: done.ms.firstSentence,
    talkerTotal: done.ms.talker,
    callToFirstSentence: d(t.called, t.firstSentence),
    firstSentenceToAudio: d(t.firstSentence, t.firstAudio),
    // The user's end of speech (as the speech-to-text saw it) → the first sound of the reply.
    speechStopToFirstAudio: d(t.speechStopped ?? t.transcript, t.firstAudio),
  }
}
