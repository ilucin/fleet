// Live voice: the one Live of this device (plain/internal/features/live.plain).
//
// The mic is recorded in segments of the chosen chunk length, cut at the first 1.5 s pause after it
// (§live.recorder); each segment is a complete audio file, uploaded at once to the memo segment
// route and given to the session by the server (web/lib/meetings.mjs). Segments are kept only in
// memory until the server stored them, so nothing of a Live is left for the memo recovery. Hold
// stops the server sending, Answer cuts the segment and asks, X ends it and the server deletes it.
// While a reply is read the mic stays on: the user talking over it stops the reading (barge-in).
// It goes on while other screens are shown; the store is read through hooks/useLive.ts.
import { api } from '@/api/client'
import type { MeetingSession } from '@/api/types'
import { BARGE_MS, CHUNK_GRACE_MS, CHUNK_KEY, LIVE_PAUSE_MS, LIVE_SPEAK_KEY, MIN_VOICED_MS, clampChunk, mayRead, maySend, voiceLevel } from '@/lib/live'
import { micError } from '@/lib/memoRecorder'
import { CUT_CHECK_MS, shouldCut } from '@/lib/segmentCut'
import { pickMimeType } from '@/lib/voice'

const BITRATE = 48000
const BEAT_MS = 60_000
const RETRY_MS = [2000, 5000, 15000, 30000, 60000, 60000, 60000, 60000]
/** A segment shorter than this is not sent (a cut right after a resume). */
const MIN_SEGMENT_MS = 400

export interface LiveSession extends MeetingSession {
  title?: string | null
}

export interface LiveSnapshot {
  phase: 'idle' | 'starting' | 'running' | 'ending'
  rec: string | null
  session: LiveSession | null
  startedAt: number | null
  /** The mic records (false: paused by the user). */
  micOn: boolean
  /** Paused by the user (the mic switch), not only for reading. */
  userPaused: boolean
  /** Held: segments are transcribed, nothing reaches the session until Answer. */
  held: boolean
  /** Answer was tapped; waiting for the session's reply. */
  answering: boolean
  /** The user spoke since the last Send now: a second one may go while the answer is awaited. */
  spokeSinceAsk: boolean
  /** A reply is being read aloud. */
  reading: boolean
  chunkSec: number
  /** Replies are read aloud (§live.read-aloud): off at first on the web. */
  speakOn: boolean
  error: string | null
}

type Listener = () => void
const listeners = new Set<Listener>()
const readChunk = () => {
  try {
    return clampChunk(localStorage.getItem(CHUNK_KEY) ?? undefined)
  } catch {
    return clampChunk(undefined)
  }
}
const readSpeak = () => {
  try {
    return localStorage.getItem(LIVE_SPEAK_KEY) === 'true'
  } catch {
    return false
  }
}
let snap: LiveSnapshot = { phase: 'idle', rec: null, session: null, startedAt: null, micOn: false, userPaused: false, held: false, answering: false, spokeSinceAsk: false, reading: false, chunkSec: readChunk(), speakOn: readSpeak(), error: null }

function set(patch: Partial<LiveSnapshot>) {
  snap = { ...snap, ...patch }
  listeners.forEach((l) => l())
}

export const liveStore = {
  subscribe(l: Listener) {
    listeners.add(l)
    return () => listeners.delete(l)
  },
  get: () => snap,
}

// ---------------------------------------------------------------- recording

let stream: MediaStream | null = null
let recorder: MediaRecorder | null = null
let mimeType = ''
let seg = 0
let segStartedAt = 0
let quietSince: number | null = null
// The segment being recorded: how long the level was above silence, and whether it was measured.
let voice = { ms: 0, measured: false, lastAt: 0 }
let cutTimer: number | undefined
let beatTimer: number | undefined
let audioCtx: AudioContext | null = null
let analyser: AnalyserNode | null = null
let uploads: Promise<unknown> = Promise.resolve()
// Barge-in: how long the user has talked over the reading without a break, and what stops it.
let loudMs = 0
let onBargeIn: (() => void) | null = null
// Speech since the last Send now.
let askVoiceMs = 0

function newRecId(now: number): string {
  const d = new Date(now)
  const p = (n: number) => String(n).padStart(2, '0')
  const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
  return `${stamp}-${Math.random().toString(36).slice(2, 6).padEnd(4, '0')}`
}

function level(): number | null {
  if (!analyser) return null
  const buf = new Uint8Array(analyser.fftSize)
  analyser.getByteTimeDomainData(buf)
  let sum = 0
  for (const v of buf) sum += ((v - 128) / 128) ** 2
  return Math.min(1, Math.sqrt(sum / buf.length) * 4)
}

/** Upload one segment, in order after the ones before, retried for about five minutes. */
function upload(rec: string, n: number, blob: Blob, at: number, end: number, silent: boolean) {
  uploads = uploads.then(async () => {
    for (let i = 0; ; i++) {
      if (snap.rec !== rec && snap.phase !== 'ending') return
      try {
        await api.putMemoSegment(rec, n, blob, at, { end, silent })
        if (snap.error?.startsWith('upload failed')) set({ error: null })
        return
      } catch (err) {
        if (i >= RETRY_MS.length) return set({ error: `upload failed: ${(err as Error)?.message ?? err}` })
        set({ error: `upload failed: ${(err as Error)?.message ?? err} — retrying` })
        await new Promise((r) => setTimeout(r, RETRY_MS[i]))
      }
    }
  })
  return uploads
}

/** Start one segment's MediaRecorder on the open stream. */
function startSegment() {
  if (!stream || !snap.rec) return
  const rec = snap.rec
  const n = seg
  const at = Date.now()
  const chunks: Blob[] = []
  const r = new MediaRecorder(stream, { ...(mimeType ? { mimeType } : {}), audioBitsPerSecond: BITRATE })
  segStartedAt = at
  const heard = (voice = { ms: 0, measured: false, lastAt: at })
  r.ondataavailable = (e) => e.data.size && chunks.push(e.data)
  r.onstop = () => {
    if (!chunks.length) return
    const silent = heard.measured && heard.ms < MIN_VOICED_MS
    void upload(rec, n, new Blob(chunks, { type: chunks[0].type || mimeType || 'audio/webm' }), at, Date.now(), silent)
  }
  r.start(1000)
  recorder = r
}

/** End the segment being recorded (it uploads) → its number, or null when none records. */
function endSegment(): number | null {
  if (!recorder || recorder.state === 'inactive') return null
  const n = seg
  recorder.stop()
  recorder = null
  seg += 1
  return n
}

function cutCheck() {
  if (!recorder) return
  const now = Date.now()
  const l = level()
  const speech = voiceLevel(snap.reading)
  const dt = now - voice.lastAt
  if (l != null && l < speech) quietSince ??= now
  else quietSince = null
  if (l != null) {
    voice.measured = true
    if (l >= speech) {
      voice.ms += dt
      askVoiceMs += dt
      if (!snap.spokeSinceAsk && askVoiceMs >= MIN_VOICED_MS) set({ spokeSinceAsk: true })
    }
  }
  voice.lastAt = now
  // The user talks over the reading: it stops (§live.read-aloud).
  loudMs = snap.reading && l != null && l >= speech ? loudMs + dt : 0
  if (loudMs >= BARGE_MS) {
    loudMs = 0
    onBargeIn?.()
  }
  const minMs = snap.chunkSec * 1000
  if (shouldCut({ now, startedAt: segStartedAt, quietSince, minMs, maxMs: minMs + CHUNK_GRACE_MS, pauseMs: LIVE_PAUSE_MS })) {
    endSegment()
    startSegment()
  }
}

async function openMic(): Promise<void> {
  const media = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } })
  stream = media
  // The mic went away (another app, a call): pause, as the mic switch does (§live.recorder).
  media.getAudioTracks().forEach((t) =>
    t.addEventListener('ended', () => {
      if (stream === media) pauseMic()
    }),
  )
  try {
    audioCtx = new AudioContext()
    analyser = audioCtx.createAnalyser()
    analyser.fftSize = 512
    audioCtx.createMediaStreamSource(media).connect(analyser)
  } catch {
    analyser = null
  }
  // The quiet is measured afresh each time the mic opens; a cut does not reset it.
  quietSince = null
  startSegment()
}

function closeMic() {
  endSegment()
  stream?.getTracks().forEach((t) => t.stop())
  stream = null
  void audioCtx?.close().catch(() => {})
  audioCtx = null
  analyser = null
}

// ---------------------------------------------------------------- actions

/** Start a Live for `session` (§live.button); the mic is on at once. */
export async function startLive(session: LiveSession): Promise<void> {
  if (snap.phase !== 'idle') await endLive()
  const startedAt = Date.now()
  const rec = newRecId(startedAt)
  set({ phase: 'starting', rec, session, startedAt, micOn: false, userPaused: false, held: false, answering: false, spokeSinceAsk: false, reading: false, error: null })
  try {
    mimeType = pickMimeType((t) => MediaRecorder.isTypeSupported(t))
    seg = 0
    await api.liveStart(rec, { host: session.host, id: session.id })
    await openMic()
  } catch (err) {
    closeMic()
    const named = (err as DOMException)?.name
    const msg = named === 'NotAllowedError' || named === 'NotFoundError' || named === 'SecurityError' ? micError(err) : (err as Error)?.message || String(err)
    if (snap.rec === rec) void api.liveEnd(rec).catch(() => {})
    set({ phase: 'idle', rec: null, session: null, startedAt: null, error: null })
    throw new Error(msg)
  }
  set({ phase: 'running', micOn: true })
  cutTimer = window.setInterval(cutCheck, CUT_CHECK_MS)
  beatTimer = window.setInterval(() => {
    if (snap.rec) void api.liveBeat(snap.rec).catch(() => {})
  }, BEAT_MS)
}

/** X (§live.bar): stop the mic, let the last segment upload, then end it on the server. */
export async function endLive(): Promise<void> {
  const rec = snap.rec
  if (!rec || snap.phase === 'ending') return
  set({ phase: 'ending' })
  window.clearInterval(cutTimer)
  window.clearInterval(beatTimer)
  closeMic()
  await Promise.race([uploads.catch(() => {}), new Promise((r) => setTimeout(r, 15000))])
  try {
    await api.liveEnd(rec)
  } catch {
    /* gone already (ended for being idle): nothing to end */
  }
  set({ phase: 'idle', rec: null, session: null, startedAt: null, micOn: false, userPaused: false, held: false, answering: false, spokeSinceAsk: false, reading: false, error: null })
}

/** The mic switch (§live.mic). */
export function pauseMic(): void {
  if (snap.phase !== 'running') return
  if (snap.micOn) closeMic()
  set({ micOn: false, userPaused: true })
}

export async function resumeMic(): Promise<void> {
  if (snap.phase !== 'running' || snap.micOn) return
  set({ userPaused: false })
  try {
    await openMic()
    set({ micOn: true, userPaused: false })
  } catch (err) {
    set({ error: micError(err), userPaused: true })
  }
}

/** Hold (§live.hold-answer): the server gathers, sends nothing. */
export async function holdLive(): Promise<void> {
  if (!snap.rec || snap.held) return
  set({ held: true })
  try {
    await api.liveHold(snap.rec, true)
  } catch (err) {
    set({ held: false, error: (err as Error)?.message ?? String(err) })
  }
}

/** Answer: cut the segment (and go on recording while the mic is on), then ask for an answer now. */
export async function answerLive(): Promise<void> {
  const rec = snap.rec
  if (!rec || !maySend(snap)) return
  askVoiceMs = 0
  const short = Date.now() - segStartedAt < MIN_SEGMENT_MS
  let n = endSegment()
  if (n != null && snap.micOn) startSegment()
  // A segment cut right after it began may hold no audio: ask through the one before it.
  if (n == null || short) n = Math.max(0, seg - (n == null ? 1 : 2))
  set({ held: false, answering: true, spokeSinceAsk: false })
  // The cut segment's upload starts at its recorder's stop; the server waits for it (a minute at most).
  try {
    await api.askMeeting(rec, { segment: n })
  } catch (err) {
    set({ answering: false, error: (err as Error)?.message ?? String(err) })
  }
}

/** A reply may be read aloud now: the user has been quiet for 1.5 s, or the mic hears nothing (§live.read-aloud). */
export const userQuiet = (now = Date.now()) => mayRead({ micOn: snap.micOn && !!analyser, quietSince, now })

export const answered = () => set({ answering: false })
export const setReading = (reading: boolean) => {
  loudMs = 0
  set({ reading })
}
/** What the user talking over a reading does (LiveHost: stop it). */
export const setBargeIn = (fn: (() => void) | null) => {
  onBargeIn = fn
}

export function setChunkSec(v: number): void {
  const chunkSec = clampChunk(v)
  try {
    localStorage.setItem(CHUNK_KEY, String(chunkSec))
  } catch {
    /* private mode: kept for this page only */
  }
  set({ chunkSec })
}

export function setSpeakOn(on: boolean): void {
  try {
    localStorage.setItem(LIVE_SPEAK_KEY, String(on))
  } catch {
    /* kept for this page only */
  }
  set({ speakOn: on })
}
