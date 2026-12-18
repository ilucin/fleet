// Live voice's bar (plain: §live.bar): full on its session's screen, compact at the top of every
// other screen, and the host that keeps the Live going between screens — it polls the session's
// chat, reads new replies aloud once the user is quiet, with the mic on so talking over a reply
// stops it (§live.read-aloud), and sees Answer through.
import { useEffect, useRef } from 'react'
import { Loader2Icon, MicIcon, MicOffIcon, PauseCircleIcon, SendIcon, Volume2Icon, VolumeOffIcon, XIcon } from 'lucide-react'
import { useLocation } from 'wouter'
import { api } from '@/api/client'
import type { Message } from '@/api/types'
import { Button } from '@/components/ui/button'
import { useLive } from '@/hooks/useLive'
import { useNow } from '@/hooks/useNow'
import { useSpeechPlayer } from '@/hooks/useSpeechPlayer'
import { CHUNK_MAX, CHUNK_MIN, CHUNK_STEP, maySend, newReplies } from '@/lib/live'
import { answerLive, answered, endLive, holdLive, pauseMic, resumeMic, setBargeIn, setChunkSec, setReading, setSpeakOn, userQuiet, type LiveSnapshot } from '@/lib/liveRecorder'
import { askAnswer, askCount } from '@/lib/meetings'
import { formatDuration } from '@/lib/memos'
import { cn } from '@/lib/utils'

const POLL_MS = 2500
/** How often a waiting reply looks whether the user is quiet yet. */
const QUIET_CHECK_MS = 200

function liveStatus(l: LiveSnapshot): string {
  if (l.phase === 'starting') return 'Connecting…'
  if (l.phase === 'ending') return 'Ending…'
  if (l.reading) return 'Reading the reply'
  if (l.answering) return 'Fleet is answering…'
  if (l.held) return 'Holding — not sent yet'
  if (!l.micOn) return 'Mic paused'
  return 'Listening'
}

/** Hold and Send now (§live.hold-answer): Hold makes the server gather and send nothing (pressed
 *  while held); Send now, always there while the Live runs, cuts the segment and asks at once. */
function HoldSend({ live }: { live: LiveSnapshot }) {
  const speech = useSpeechPlayer()
  const running = live.phase === 'running'
  const canSend = maySend(live)
  return (
    <>
      <Button
        size="sm"
        variant={live.held ? 'outline' : 'secondary'}
        disabled={!running || live.held}
        aria-pressed={live.held}
        onClick={() => {
          speech.unlock()
          void holdLive()
        }}
        title={live.held ? 'Holding: nothing is sent until Send now' : 'Hold: keep talking, nothing is sent until Send now'}
      >
        <PauseCircleIcon />
        {live.held ? 'Holding' : 'Hold'}
      </Button>
      <Button
        size="sm"
        disabled={!running || !canSend}
        onClick={() => {
          speech.unlock()
          void answerLive()
        }}
        title={canSend ? 'Send now: send what you said and get the answer now' : 'Fleet is answering: say more to send again'}
      >
        <SendIcon />
        Send now
      </Button>
    </>
  )
}

export function LiveBar({ compact = false, desktop = false }: { compact?: boolean; desktop?: boolean }) {
  const live = useLive()
  const now = useNow(1000)
  const speech = useSpeechPlayer()
  const [, navigate] = useLocation()
  if (live.phase === 'idle' || !live.session) return null
  const status = liveStatus(live)
  const title = live.session.title || live.session.id.slice(0, 8)
  return (
    <div
      className={cn(
        'px-3 py-2',
        live.held ? 'border-primary/30 bg-accent' : 'border-destructive/30 bg-card',
        compact ? 'fixed top-[calc(env(safe-area-inset-top)+0.5rem)] left-1/2 z-50 w-[min(42rem,calc(100vw-1rem))] -translate-x-1/2 rounded-2xl border shadow-lg' : 'shrink-0 border-t',
        !compact && (live.held ? 'bg-accent/40' : 'bg-destructive/5'),
        !compact && !desktop && 'px-safe',
      )}
      aria-label="Live voice"
    >
      <div className="mx-auto flex max-w-3xl flex-wrap items-center gap-2">
        <span className="flex shrink-0 items-center gap-1.5 text-sm font-semibold tabular-nums">
          <span className={cn('size-2.5 rounded-full', live.micOn ? 'animate-pulse bg-destructive' : 'bg-muted-foreground')} />
          {formatDuration((now - (live.startedAt ?? now)) / 1000)}
        </span>
        {compact ? (
          <button type="button" className="min-w-0 truncate text-sm font-medium underline-offset-2 hover:underline" onClick={() => navigate(`/s/${encodeURIComponent(live.session!.host)}/${encodeURIComponent(live.session!.id)}`)}>
            Live · {title}
          </button>
        ) : null}
        <button
          type="button"
          className="flex min-w-0 flex-1 items-center gap-1.5 truncate text-left text-sm text-muted-foreground"
          onClick={() => live.reading && speech.stop()}
          title={live.reading ? 'Stop reading' : undefined}
        >
          {live.answering || live.phase !== 'running' ? <Loader2Icon className="size-4 shrink-0 animate-spin" /> : null}
          <span className="truncate">{status}</span>
          {live.error ? <span className="truncate text-xs text-destructive">· {live.error}</span> : null}
        </button>
        {!compact ? (
          <>
            <Button
              variant="ghost"
              size="icon-sm"
              disabled={live.phase !== 'running'}
              aria-label={live.micOn ? 'Pause the mic' : 'Turn the mic on'}
              title={live.micOn ? 'Pause the mic' : 'Turn the mic on'}
              onClick={() => void (live.micOn ? pauseMic() : resumeMic())}
            >
              {live.micOn ? <MicIcon /> : <MicOffIcon />}
            </Button>
            <label className="flex items-center gap-1.5 text-xs text-muted-foreground tabular-nums" title="How much speech is gathered before it is sent: shorter answers sooner, longer interrupts less">
              <input
                type="range"
                min={CHUNK_MIN}
                max={CHUNK_MAX}
                step={CHUNK_STEP}
                value={live.chunkSec}
                onChange={(e) => setChunkSec(Number(e.target.value))}
                className="w-20 accent-primary"
                aria-label="Chunk length"
              />
              Chunk: {live.chunkSec} s
            </label>
            {speech.available ? (
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={live.speakOn ? 'Replies are read aloud' : 'Replies are not read aloud'}
                title={live.speakOn ? 'Replies are read aloud (tap to turn off)' : 'Replies are not read aloud (tap to turn on)'}
                onClick={() => {
                  if (live.speakOn) speech.stop()
                  else speech.unlock()
                  setSpeakOn(!live.speakOn)
                }}
              >
                {live.speakOn ? <Volume2Icon /> : <VolumeOffIcon />}
              </Button>
            ) : null}
          </>
        ) : null}
        <HoldSend live={live} />
        <Button
          variant="outline"
          size="icon-sm"
          aria-label="End Live voice"
          title="End Live voice"
          onClick={() => {
            speech.stop()
            void endLive()
          }}
        >
          <XIcon />
        </Button>
      </div>
    </div>
  )
}

/**
 * Mounted once in the app: the compact bar on every screen but the Live's session, and the loop
 * that reads replies aloud and sees an Answer through, whichever screen is shown.
 */
export function LiveHost({ desktop = false }: { desktop?: boolean }) {
  const live = useLive()
  const speech = useSpeechPlayer()
  const [location] = useLocation()
  const seen = useRef(new Set<string>())
  const asksBefore = useRef<number | null>(null)
  const reading = useRef(false)
  const liveRef = useRef(live)
  useEffect(() => {
    liveRef.current = live
  }, [live])
  // The player changes with every reading; the loop reads it from here, so a reading does not
  // restart the loop (and forget which replies were read).
  const speechRef = useRef(speech)
  useEffect(() => {
    speechRef.current = speech
  }, [speech])

  const rec = live.phase === 'running' ? live.rec : null
  const host = live.session?.host
  const id = live.session?.id
  useEffect(() => {
    if (!rec || !host || !id) return
    seen.current = new Set()
    asksBefore.current = null
    let stop = false
    const tick = async () => {
      let r: { messages?: Message[]; status?: string }
      try {
        r = await api.messages(host, id, 80)
      } catch {
        return
      }
      if (stop) return
      const messages = r.messages ?? []
      const status = r.status ?? ''
      const l = liveRef.current
      // Answer: done once the session replied to an ask newer than the ones before the tap.
      if (l.answering) {
        if (askAnswer(rec, messages, status, asksBefore.current ?? 0) != null) answered()
      } else asksBefore.current = askCount(rec, messages)
      const fresh = newReplies(rec, messages, seen.current)
      if (!fresh.length) return
      const speech = speechRef.current
      if (!l.speakOn || !speech.available) {
        fresh.forEach((f) => seen.current.add(f.key))
        return
      }
      if (reading.current) return
      reading.current = true
      // Every reply is taken now: a stopped reading drops what waits.
      fresh.forEach((f) => seen.current.add(f.key))
      try {
        for (const f of fresh) {
          if (stop || !liveRef.current.speakOn) break
          // A reply waits while the user talks; it is read once they have been quiet for 1.5 s.
          while (!stop && liveRef.current.speakOn && liveRef.current.phase === 'running' && !userQuiet()) await new Promise((r) => setTimeout(r, QUIET_CHECK_MS))
          if (stop || !liveRef.current.speakOn || liveRef.current.phase !== 'running') break
          // The mic stays on: the user talking over the reply stops it (§live.read-aloud).
          setBargeIn(() => speechRef.current.stop())
          setReading(true)
          const outcome = await speechRef.current.speak(f.text, `live:${f.key}`)
          setBargeIn(null)
          setReading(false)
          if (outcome === 'stopped') break
        }
      } finally {
        setBargeIn(null)
        setReading(false)
        reading.current = false
      }
    }
    void tick()
    const t = window.setInterval(() => void tick(), POLL_MS)
    return () => {
      stop = true
      window.clearInterval(t)
    }
  }, [rec, host, id])

  if (live.phase === 'idle' || !live.session) return null
  const onItsScreen = location === `/s/${encodeURIComponent(live.session.host)}/${encodeURIComponent(live.session.id)}` || location === `/s/${live.session.host}/${live.session.id}`
  if (onItsScreen) return null
  return <LiveBar compact desktop={desktop} />
}
