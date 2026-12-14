import { useCallback, useEffect, useRef, useState } from 'react'

import { api, ApiError } from '@/api/client'
import type { SpeechPlayer } from '@/hooks/useSpeechPlayer'
import { REALTIME_CALLS_URL, isEcho, latencyRecord, marksAfter, parseLines, type LiveEntry, type LiveEvent, type TurnTimes } from '@/lib/live'

export type LiveState = 'off' | 'connecting' | 'listening' | 'hearing' | 'thinking' | 'speaking' | 'error'

export interface LiveControls {
  state: LiveState
  error: string | null
  entries: LiveEntry[]
  /** What the speech-to-text hears of the utterance under way. */
  partial: string
  start: () => Promise<void>
  stop: () => void
  /** "Answer now": the talker answers whatever was said, without waiting for the rules. */
  answerNow: () => void
  /** Stop reading at once (the speak switch went off): the reply stays as text, marked not read. */
  silence: () => void
}

const BARGE_IN_MS = 400
const ECHO_WINDOW_MS = 15_000
const MAX_ENTRIES = 40

/**
 * Live voice for one session (plain/internal/features/live.plain): the mic streams to OpenAI
 * Realtime transcription over WebRTC; each finished utterance, and the silence after it at the
 * server's marks, goes to the turn route; a called turn's sentences are read aloud one after the
 * other through the speech player while `speakOn`; talking over a reply stops it.
 */
export function useLive({ host, id, speech, speakOn }: { host: string; id: string; speech: SpeechPlayer; speakOn: boolean }): LiveControls {
  const [state, setState] = useState<LiveState>('off')
  const [error, setError] = useState<string | null>(null)
  const [entries, setEntries] = useState<LiveEntry[]>([])
  const [partial, setPartial] = useState('')

  const r = useRef({
    pc: null as RTCPeerConnection | null,
    mic: null as MediaStream | null,
    on: false,
    marks: [800, 1200, 2500] as number[],
    timers: [] as number[],
    speaking: false,
    speechStoppedAt: null as number | null,
    transcriptAt: null as number | null,
    called: false,
    inflight: null as AbortController | null,
    queue: [] as string[],
    reading: false,
    replyId: null as number | null,
    spoken: [] as { text: string; at: number }[],
    times: null as TurnTimes | null,
    pendingLatency: null as Record<string, number | string | boolean | null> | null,
    nextId: 1,
    partials: new Map<string, string>(),
  })
  const speakRef = useRef(speakOn)
  const speechRef = useRef(speech)
  useEffect(() => {
    speakRef.current = speakOn
    speechRef.current = speech
  })

  const push = useCallback((e: Omit<LiveEntry, 'id'>) => {
    const entry = { ...e, id: r.current.nextId++ }
    setEntries((xs) => [...xs, entry].slice(-MAX_ENTRIES))
    return entry.id
  }, [])
  const edit = useCallback((entryId: number, fn: (e: LiveEntry) => LiveEntry) => setEntries((xs) => xs.map((e) => (e.id === entryId ? fn(e) : e))), [])

  const postLatency = useCallback(() => {
    const rec = r.current.pendingLatency
    if (!rec) return
    r.current.pendingLatency = null
    void api.liveLatency(host, id, rec).catch(() => {})
  }, [host, id])

  const idleState = useCallback(() => setState(r.current.on ? (r.current.speaking ? 'hearing' : 'listening') : 'off'), [])

  // Read the queued sentences one after the other; the first sound of a turn is its latency's end.
  const readNext = useCallback(async () => {
    const s = r.current
    if (s.reading) return
    s.reading = true
    while (s.queue.length && s.on && speakRef.current) {
      const text = s.queue.shift()!
      s.spoken = [...s.spoken.filter((x) => performance.now() - x.at < ECHO_WINDOW_MS), { text, at: performance.now() }]
      setState('speaking')
      const outcome = await speechRef.current.speak(text, `live:${host}/${id}`)
      if (outcome !== 'done') {
        s.queue = []
        break
      }
    }
    s.reading = false
    postLatency()
    if (!s.inflight) idleState()
  }, [host, id, postLatency, idleState])

  // The speech player's state: the first 'playing' of a turn is when its first sound came.
  useEffect(() => {
    const t = r.current.times
    if (speech.state === 'playing' && t && t.firstAudio == null && r.current.reading) {
      t.firstAudio = performance.now()
      if (r.current.pendingLatency) {
        r.current.pendingLatency = { ...r.current.pendingLatency, ...rebuild(t) }
        postLatency()
      }
    }
  }, [speech.state, postLatency])

  const clearTimers = () => {
    for (const t of r.current.timers) window.clearTimeout(t)
    r.current.timers = []
  }

  const silence = useCallback(() => {
    const s = r.current
    const reading = s.reading || s.queue.length > 0
    s.queue = []
    if (reading) speechRef.current.stop()
    if (reading && s.replyId != null) edit(s.replyId, (e) => ({ ...e, notRead: true }))
  }, [edit])

  const turn = useCallback(
    async (body: { text?: string; silentMs: number; force?: boolean }) => {
      const s = r.current
      if (!s.on || s.inflight) return
      const ctrl = new AbortController()
      s.inflight = ctrl
      const calledAt = performance.now()
      let res: Response
      try {
        res = await fetch(`/api/live/${encodeURIComponent(host)}/${encodeURIComponent(id)}/turn`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: ctrl.signal })
      } catch {
        s.inflight = null
        return
      }
      if (!res.ok) {
        s.inflight = null
        const data = (await res.json().catch(() => null)) as { error?: string } | null
        setError(data?.error ?? `HTTP ${res.status}`)
        return
      }
      if (!(res.headers.get('content-type') ?? '').includes('ndjson')) {
        s.inflight = null
        await res.json().catch(() => null)
        return
      }
      // The talker was asked: no more marks for this pause.
      s.called = true
      clearTimers()
      const times: TurnTimes = { speechStopped: s.speechStoppedAt, transcript: s.transcriptAt, called: calledAt, decision: null, firstSentence: null, firstAudio: null }
      s.times = times
      s.replyId = null
      setState('thinking')
      const reader = res.body!.getReader()
      const dec = new TextDecoder()
      let buf = ''
      let done: (LiveEvent & { type: 'done' }) | null = null
      try {
        for (;;) {
          const { value, done: end } = await reader.read()
          if (end) break
          const parsed = parseLines(buf + dec.decode(value, { stream: true }))
          buf = parsed.rest
          for (const ev of parsed.events) {
            if (ev.type === 'decision') times.decision = performance.now()
            else if (ev.type === 'sentence') {
              times.firstSentence ??= performance.now()
              if (s.replyId == null) s.replyId = push({ role: 'live', text: ev.text, notRead: !speakRef.current })
              else {
                const rid = s.replyId
                edit(rid, (e) => ({ ...e, text: `${e.text} ${ev.text}` }))
              }
              if (speakRef.current) {
                s.queue.push(ev.text)
                void readNext()
              }
            } else if (ev.type === 'done') done = ev
          }
        }
      } catch {
        /* aborted: the user talked over it */
      } finally {
        s.inflight = null
      }
      if (done) {
        if (done.task) {
          if (s.replyId == null) s.replyId = push({ role: 'live', text: '', task: done.task })
          else edit(s.replyId, (e) => ({ ...e, task: done!.task }))
        }
        if (done.error || done.queueError) setError(done.error ?? done.queueError ?? null)
        s.pendingLatency = latencyRecord(times, done, { speak: speakRef.current })
        // Nothing to read (silent, speech off): the record is whole now.
        if (!s.reading && !s.queue.length) postLatency()
      }
      if (!s.reading) idleState()
    },
    [host, id, push, edit, readNext, postLatency, idleState],
  )

  // Ask again at each mark of silence still ahead, until the talker was asked or speech resumes.
  const scheduleMarks = useCallback(() => {
    const s = r.current
    clearTimers()
    if (s.speechStoppedAt == null) return
    const silent = performance.now() - s.speechStoppedAt
    for (const m of marksAfter(s.marks, silent)) {
      s.timers.push(
        window.setTimeout(() => {
          if (!s.speaking && !s.called && s.speechStoppedAt != null) void turn({ silentMs: performance.now() - s.speechStoppedAt })
        }, m - silent),
      )
    }
  }, [turn])

  const bargeIn = useCallback(() => {
    const s = r.current
    if (s.inflight) {
      s.inflight.abort()
      void api.liveInterrupt(host, id).catch(() => {})
    }
    silence()
    postLatency()
  }, [host, id, silence, postLatency])

  const onEvent = useCallback(
    (ev: { type: string; item_id?: string; delta?: string; transcript?: string }) => {
      const s = r.current
      if (ev.type === 'input_audio_buffer.speech_started') {
        s.speaking = true
        s.called = false
        clearTimers()
        setState('hearing')
        if (s.reading || s.inflight) {
          // Talking over the reply: after a moment of real speech, the reply stops.
          s.timers.push(window.setTimeout(() => s.speaking && bargeIn(), BARGE_IN_MS))
        }
      } else if (ev.type === 'input_audio_buffer.speech_stopped') {
        s.speaking = false
        s.speechStoppedAt = performance.now()
        if (!s.reading && !s.inflight) setState('listening')
      } else if (ev.type === 'conversation.item.input_audio_transcription.delta' && ev.item_id) {
        const text = (s.partials.get(ev.item_id) ?? '') + (ev.delta ?? '')
        s.partials.set(ev.item_id, text)
        setPartial(text)
      } else if (ev.type === 'conversation.item.input_audio_transcription.completed') {
        if (ev.item_id) s.partials.delete(ev.item_id)
        setPartial('')
        const text = (ev.transcript ?? '').trim()
        if (!text) return
        // Its own reply heard back through the speaker is not the user.
        if (isEcho(text, s.spoken.filter((x) => performance.now() - x.at < ECHO_WINDOW_MS).map((x) => x.text))) return
        s.transcriptAt = performance.now()
        push({ role: 'you', text })
        const silentMs = s.speechStoppedAt != null ? performance.now() - s.speechStoppedAt : 0
        void turn({ text, silentMs }).then(() => {
          if (!s.called && !s.speaking) scheduleMarks()
        })
      }
    },
    [push, turn, scheduleMarks, bargeIn],
  )

  const stop = useCallback(() => {
    const s = r.current
    const was = s.on
    s.on = false
    clearTimers()
    s.inflight?.abort()
    silence()
    s.pc?.close()
    s.pc = null
    s.mic?.getTracks().forEach((t) => t.stop())
    s.mic = null
    setPartial('')
    setState('off')
    if (was) void api.liveStop(host, id).catch(() => {})
  }, [host, id, silence])

  const start = useCallback(async () => {
    const s = r.current
    if (s.on) return
    s.on = true
    setError(null)
    setState('connecting')
    speechRef.current.unlock()
    try {
      const [token, mic] = await Promise.all([
        api.liveToken(),
        navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } }),
        api.liveStart(host, id),
      ])
      if (!s.on) {
        mic.getTracks().forEach((t) => t.stop())
        return
      }
      s.marks = token.pauseMarksMs?.length ? token.pauseMarksMs : s.marks
      s.mic = mic
      const pc = new RTCPeerConnection()
      s.pc = pc
      mic.getTracks().forEach((t) => pc.addTrack(t, mic))
      const dc = pc.createDataChannel('oai-events')
      dc.onmessage = (m) => {
        try {
          onEvent(JSON.parse(String(m.data)))
        } catch {
          /* not JSON */
        }
      }
      pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'failed' && s.on) {
          setError('the transcription connection failed')
          stop()
        }
      }
      const offer = await pc.createOffer()
      await pc.setLocalDescription(offer)
      const answer = await fetch(REALTIME_CALLS_URL, { method: 'POST', headers: { authorization: `Bearer ${token.value}`, 'content-type': 'application/sdp' }, body: offer.sdp })
      if (!answer.ok) throw new Error(`transcription: ${(await answer.text()).slice(0, 200) || `HTTP ${answer.status}`}`)
      await pc.setRemoteDescription({ type: 'answer', sdp: await answer.text() })
      setState('listening')
    } catch (err) {
      setError(err instanceof ApiError || err instanceof Error ? err.message : String(err))
      stop()
      setState('error')
    }
  }, [host, id, onEvent, stop])

  const answerNow = useCallback(() => {
    const s = r.current
    speechRef.current.unlock()
    clearTimers()
    void turn({ force: true, silentMs: s.speechStoppedAt != null ? performance.now() - s.speechStoppedAt : 0 })
  }, [turn])

  // Leaving the session ends Live.
  useEffect(() => () => stop(), [stop])

  return { state, error, entries, partial, start, stop, answerNow, silence }
}

/** The record's fields that depend on the first sound, once it came. */
function rebuild(t: TurnTimes) {
  const d = (a: number | null, b: number | null) => (a != null && b != null ? Math.round(b - a) : null)
  return { firstSentenceToAudio: d(t.firstSentence, t.firstAudio), speechStopToFirstAudio: d(t.speechStopped ?? t.transcript, t.firstAudio) }
}
