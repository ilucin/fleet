// The mic's level while recording, for the recorder screen (a live meter, "hears nothing") and
// for holding back a silent take (lib/voice.ts emptyRecordingReason).
import { peakOf } from '@/lib/voice'

export interface VoiceMeter {
  /** The loudest sample so far, or null when the level could not be measured (no Web Audio, or the context never ran). */
  peak: () => number | null
  /** The loudest sample in the last block (0–1), for a live meter; 0 when unmeasured. */
  level: () => number
  close: () => void
}

export const NO_METER: VoiceMeter = { peak: () => null, level: () => 0, close: () => {} }

/** Create inside the tap, before any await: a context made later may stay suspended (iOS). */
export function openAudioContext(): AudioContext | null {
  try {
    const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    return Ctx ? new Ctx() : null
  } catch {
    return null
  }
}

/** How long the meter may read nothing (exact zeros, or a context that is not running) before it rebuilds itself. */
export const METER_STALL_MS = 1200
const METER_TICK_MS = 50
const MAX_REBUILDS = 3

type MeterNote = (event: string, data?: Record<string, string | number | boolean | null>) => void

/**
 * A meter that mends itself. On iOS a follow-up take often gets a dead meter while the recorder
 * still gets speech: the track is muted for a moment as the mic opens, and the context is left
 * `interrupted`, or it runs but its source node reads exact zeros (a live mic never does).
 * So: resume a context that stops, reconnect the source when the track unmutes, and when it has
 * read nothing for METER_STALL_MS, start over on a new context (allowed without a tap while the
 * page captures audio).
 */
export function startMeter(first: AudioContext | null, media: MediaStream, note: MeterNote = () => {}): VoiceMeter {
  if (!first) return NO_METER
  let ctx: AudioContext = first
  let source: MediaStreamAudioSourceNode | null = null
  let analyser: AnalyserNode | null = null
  let buf = new Float32Array(2048)
  let max = 0
  let last = 0
  let measured = false
  let heardAt = Date.now() // last time it read a non-zero sample (or when it was (re)built)
  let rebuilds = 0
  let closed = false
  const track = media.getAudioTracks()[0]

  const resume = () => {
    if (!closed && ctx.state !== 'running' && ctx.state !== 'closed') void ctx.resume().catch(() => {})
  }
  const connect = () => {
    try {
      source?.disconnect()
    } catch {
      /* already gone */
    }
    source = null
    try {
      analyser ??= ctx.createAnalyser()
      analyser.fftSize = 2048
      buf = new Float32Array(analyser.fftSize)
      source = ctx.createMediaStreamSource(media)
      source.connect(analyser)
    } catch (err) {
      note('meter-connect-failed', { error: String((err as Error)?.message ?? err).slice(0, 80) })
    }
  }
  const attach = (c: AudioContext) => {
    ctx = c
    analyser = null
    c.onstatechange = () => {
      if (c !== ctx || closed) return
      if (c.state !== 'running') note('meter-context', { state: c.state })
      resume()
    }
    resume()
    connect()
    heardAt = Date.now()
  }
  const rebuild = (reason: string) => {
    rebuilds += 1
    const fresh = openAudioContext()
    note('meter-rebuild', { reason, state: ctx.state, attempt: rebuilds, fresh: Boolean(fresh) })
    if (!fresh) {
      connect()
      heardAt = Date.now()
      return
    }
    const old = ctx
    old.onstatechange = null
    void old.close().catch(() => {})
    attach(fresh)
  }

  if (track) track.addEventListener('unmute', () => {
    if (closed) return
    resume()
    connect()
    heardAt = Date.now()
  })

  attach(first)
  const timer = window.setInterval(() => {
    if (closed) return
    const now = Date.now()
    if (ctx.state === 'running' && analyser) {
      analyser.getFloatTimeDomainData(buf)
      measured = true
      last = peakOf(buf)
      max = Math.max(max, last)
      if (last > 0) heardAt = now
    } else {
      last = 0
      resume()
    }
    if (now - heardAt >= METER_STALL_MS && rebuilds < MAX_REBUILDS) {
      rebuild(ctx.state === 'running' ? 'zeros' : ctx.state)
    }
  }, METER_TICK_MS)

  return {
    peak: () => (measured ? max : null),
    level: () => last,
    close: () => {
      closed = true
      window.clearInterval(timer)
      ctx.onstatechange = null
      void ctx.close().catch(() => {})
    },
  }
}

/**
 * "Recording now": a short soft tone and a buzz where the device has one, so speaking can wait
 * for it instead of for the screen (the mic takes a second or more to open, and words said
 * before it are lost). Echo cancellation keeps most of the tone out of the take.
 */
export function cueRecording(ctx: AudioContext | null): void {
  try {
    navigator.vibrate?.(40)
  } catch {
    /* no vibration */
  }
  if (!ctx || ctx.state !== 'running') return
  try {
    const osc = ctx.createOscillator()
    const gain = ctx.createGain()
    const t = ctx.currentTime
    osc.frequency.value = 880
    gain.gain.setValueAtTime(0.0001, t)
    gain.gain.exponentialRampToValueAtTime(0.12, t + 0.01)
    gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.09)
    osc.connect(gain).connect(ctx.destination)
    osc.start(t)
    osc.stop(t + 0.1)
  } catch {
    /* no tone: the screen still says Recording */
  }
}
