import { useEffect, useRef, useState } from 'react'
import { Loader2Icon, MicIcon, PlayIcon, SendIcon, SquareIcon, Volume2Icon, VolumeOffIcon } from 'lucide-react'
import { toast } from 'sonner'

import type { Message } from '@/api/types'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { useMemoRecorder } from '@/hooks/useMemos'
import { useNow } from '@/hooks/useNow'
import { usePersistentState } from '@/hooks/usePersistentState'
import { useSpeechPlayer } from '@/hooks/useSpeechPlayer'
import { useVoice } from '@/hooks/useVoice'
import { askAnswer, askCount, sameSession } from '@/lib/meetings'
import { askMeeting, pauseMeeting, resumeMeeting, stopRecording } from '@/lib/memoRecorder'
import { formatDuration } from '@/lib/memos'
import { cn } from '@/lib/utils'

type AskPhase = 'question' | 'sending' | 'waiting' | 'reading'

/**
 * The session screen's meeting bar, above the message box, while this browser records a meeting
 * of this session. Ask pauses the meeting: the question is said into the voice recorder (or typed),
 * the session answers, the answer is read aloud (when on), and the meeting records again.
 */
export function MeetingBar({
  host,
  id,
  gone = false,
  desktop = false,
  messages,
  status,
}: {
  host: string
  id: string
  gone?: boolean
  desktop?: boolean
  messages: Message[]
  status: string
}) {
  const { phase, startedAt, meeting, recId, paused } = useMemoRecorder()
  const now = useNow(1000)
  const [text, setText] = useState('')
  const [ask, setAsk] = useState<{ phase: AskPhase; segment: number; asks: number } | null>(null)
  const [speakOn, setSpeakOn] = usePersistentState('fleet.meeting.speak', true, (raw) => raw === 'true')
  const speech = useSpeechPlayer()
  const ours = phase === 'recording' && !!startedAt && sameSession(meeting, host, id)

  const back = () => {
    speech.stop()
    setAsk(null)
    resumeMeeting()
  }

  const send = async (segment: number, question: string) => {
    if (!recId || !question.trim()) return back()
    setAsk({ phase: 'sending', segment, asks: askCount(recId, messages) })
    try {
      await askMeeting(segment, question)
      setAsk((a) => (a ? { ...a, phase: 'waiting' } : a))
    } catch (err) {
      toast.error('Could not ask', { description: (err as Error)?.message })
      back()
    }
  }

  const voice = useVoice({
    label: 'Ask the meeting',
    hint: 'Fleet',
    onText: (t) => {
      if (ask) void send(ask.segment, t)
    },
  })

  // The voice recorder closed without a question (cancelled): back to the meeting.
  const sawVoice = useRef(false)
  useEffect(() => {
    if (ask?.phase !== 'question') return
    if (voice.state !== 'idle') sawVoice.current = true
    else if (sawVoice.current) {
      sawVoice.current = false
      const t = window.setTimeout(() => setAsk((a) => (a?.phase === 'question' ? (resumeMeeting(), null) : a)), 300)
      return () => window.clearTimeout(t)
    }
  }, [voice.state, ask?.phase])

  // The answer: once the session has replied to the ask and is idle, read it, then record again.
  const answer = ask?.phase === 'waiting' && recId ? askAnswer(recId, messages, status, ask.asks) : null
  const handled = useRef(-1)
  useEffect(() => {
    if (!answer || ask?.phase !== 'waiting' || handled.current === ask.asks) return
    handled.current = ask.asks
    const key = `meeting:${ask.asks}`
    void (async () => {
      await Promise.resolve()
      if (speakOn && speech.available) {
        setAsk((a) => (a?.phase === 'waiting' ? { ...a, phase: 'reading' } : a))
        await speech.speak(answer, key)
      }
      // Back to meeting was pressed meanwhile: it already resumed.
      setAsk((a) => (a?.phase === 'waiting' || a?.phase === 'reading' ? null : a))
      resumeMeeting()
    })()
  }, [answer, ask, speakOn, speech])

  if (!ours) return null

  const begin = () => {
    speech.unlock()
    const segment = pauseMeeting()
    if (segment == null) return
    const typed = text.trim()
    setText('')
    if (typed) return void send(segment, typed)
    setAsk({ phase: 'question', segment, asks: 0 })
    sawVoice.current = false
    voice.start()
  }

  const label =
    ask?.phase === 'question'
      ? 'Paused — say your question'
      : ask?.phase === 'sending' || ask?.phase === 'waiting'
        ? 'Paused — asking Fleet…'
        : ask?.phase === 'reading'
          ? 'Paused — reading the answer'
          : paused
            ? 'Paused'
            : null

  return (
    <div className={cn('shrink-0 border-t px-3 py-2', paused ? 'border-primary/30 bg-accent/40' : 'border-destructive/30 bg-destructive/5', desktop ? '' : 'px-safe')} aria-label="Meeting">
      <div className="mx-auto flex max-w-3xl items-center gap-2">
        <span className="flex shrink-0 items-center gap-1.5 text-sm font-semibold tabular-nums">
          <span className={cn('size-2.5 rounded-full', paused ? 'bg-muted-foreground' : 'animate-pulse bg-destructive')} />
          {formatDuration((now - startedAt!) / 1000)}
        </span>
        {gone ? (
          <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">Session ended — recording continues</span>
        ) : label ? (
          <>
            <span className="flex min-w-0 flex-1 items-center gap-1.5 truncate text-sm text-muted-foreground">
              {ask?.phase === 'sending' || ask?.phase === 'waiting' ? <Loader2Icon className="size-4 shrink-0 animate-spin" /> : null}
              {label}
            </span>
            <Button size="sm" onClick={back} title="Record the meeting again">
              <PlayIcon /> Back to meeting
            </Button>
          </>
        ) : (
          <form
            className="flex min-w-0 flex-1 items-center gap-1.5"
            onSubmit={(e) => {
              e.preventDefault()
              begin()
            }}
          >
            <Input value={text} onChange={(e) => setText(e.target.value)} placeholder="Ask by voice, or type a question" aria-label="Question" className="h-9 min-w-0 flex-1 rounded-lg bg-card text-sm" />
            <Button type="submit" size="sm" title="Ask: the meeting pauses, you ask, the answer is read, the meeting records again">
              {text.trim() ? <SendIcon /> : <MicIcon />}
              Ask
            </Button>
          </form>
        )}
        {speech.available ? (
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={speakOn ? 'Answers are read aloud' : 'Answers are not read aloud'}
            title={speakOn ? 'Answers are read aloud (tap to turn off)' : 'Answers are not read aloud (tap to turn on)'}
            onClick={() => {
              if (speakOn) speech.stop()
              setSpeakOn(!speakOn)
            }}
          >
            {speakOn ? <Volume2Icon /> : <VolumeOffIcon />}
          </Button>
        ) : null}
        <Button variant="outline" size="sm" onClick={() => void stopRecording()} title="End the meeting: save it, the session writes the summary">
          <SquareIcon className="fill-current" />
          End
        </Button>
      </div>
    </div>
  )
}
