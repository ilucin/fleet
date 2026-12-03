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

export function startMeter(ctx: AudioContext | null, media: MediaStream): VoiceMeter {
  if (!ctx) return NO_METER
  let max = 0
  let last = 0
  let measured = false
  let timer: number | undefined
  try {
    void ctx.resume().catch(() => {})
    const analyser = ctx.createAnalyser()
    analyser.fftSize = 2048
    ctx.createMediaStreamSource(media).connect(analyser)
    const buf = new Float32Array(analyser.fftSize)
    timer = window.setInterval(() => {
      if (ctx.state !== 'running') return
      analyser.getFloatTimeDomainData(buf)
      measured = true
      last = peakOf(buf)
      max = Math.max(max, last)
    }, 50)
  } catch {
    measured = false
  }
  return {
    peak: () => (measured ? max : null),
    level: () => last,
    close: () => {
      window.clearInterval(timer)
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
