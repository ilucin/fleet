import { useState } from 'react'
import { AudioLinesIcon, Loader2Icon, SendIcon, SquareIcon } from 'lucide-react'
import { toast } from 'sonner'

import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { useMemoRecorder } from '@/hooks/useMemos'
import { useNow } from '@/hooks/useNow'
import { sameSession } from '@/lib/meetings'
import { askMeeting, stopRecording } from '@/lib/memoRecorder'
import { formatDuration } from '@/lib/memos'
import { cn } from '@/lib/utils'

/**
 * The session screen's meeting bar, above the message box, while this browser records a meeting
 * of this session: the elapsed time, a question field, Ask and End.
 */
export function MeetingBar({ host, id, gone = false, desktop = false }: { host: string; id: string; gone?: boolean; desktop?: boolean }) {
  const { phase, startedAt, meeting } = useMemoRecorder()
  const now = useNow(1000)
  const [text, setText] = useState('')
  const [asking, setAsking] = useState(false)
  if (phase !== 'recording' || !startedAt || !sameSession(meeting, host, id)) return null

  const ask = async () => {
    if (asking) return
    setAsking(true)
    try {
      await askMeeting(text)
      setText('')
      toast.success('Asked', { description: 'The question goes in as soon as its words are transcribed.' })
    } catch (err) {
      toast.error('Could not ask', { description: (err as Error)?.message })
    } finally {
      setAsking(false)
    }
  }

  return (
    <div className={cn('shrink-0 border-t border-destructive/30 bg-destructive/5 px-3 py-2', desktop ? '' : 'px-safe')} aria-label="Meeting">
      <div className="mx-auto flex max-w-3xl items-center gap-2">
        <span className="flex shrink-0 items-center gap-1.5 text-sm font-semibold tabular-nums">
          <span className="size-2.5 animate-pulse rounded-full bg-destructive" />
          {formatDuration((now - startedAt) / 1000)}
        </span>
        {gone ? (
          <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">Session ended — recording continues</span>
        ) : (
          <form
            className="flex min-w-0 flex-1 items-center gap-1.5"
            onSubmit={(e) => {
              e.preventDefault()
              void ask()
            }}
          >
            <Input value={text} onChange={(e) => setText(e.target.value)} placeholder="Say it, or type a question" aria-label="Question" className="h-9 min-w-0 flex-1 rounded-lg bg-card text-sm" />
            <Button type="submit" size="sm" disabled={asking} title="Ask: what was just said (and the text) goes to the session now">
              {asking ? <Loader2Icon className="animate-spin" /> : text.trim() ? <SendIcon /> : <AudioLinesIcon />}
              Ask
            </Button>
          </form>
        )}
        <Button variant="outline" size="sm" onClick={() => void stopRecording()} title="End the meeting: save it, the session writes the summary">
          <SquareIcon className="fill-current" />
          End
        </Button>
      </div>
    </div>
  )
}
