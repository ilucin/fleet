import { useEffect, useMemo, useState } from 'react'
import { AudioLinesIcon, BotIcon, PlayIcon, PlusIcon, UserPlusIcon } from 'lucide-react'
import { Link, useLocation } from 'wouter'

import { api } from '@/api/client'
import type { MeetingRecording } from '@/api/types'
import { NewSessionDialog, NewSessionDrawer } from '@/components/NewSessionDrawer'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { useFleet } from '@/hooks/useFleet'
import { useIsDesktop } from '@/hooks/useMediaQuery'
import { startMeetingFor, useMeetingSession } from '@/hooks/useMeetings'
import { useMemoRecorder } from '@/hooks/useMemos'
import { useSettings } from '@/hooks/useSettings'
import { resumeMeeting } from '@/lib/memoRecorder'
import { allSessions } from '@/lib/sessions'
import { sessionTitle } from '@/lib/title'
import { cn } from '@/lib/utils'

/** `New meeting`: the New session form that starts recording and links the new session (`#/meetings`). */
export function NewMeetingForm({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const { self } = useSettings()
  const desktop = useIsDesktop()
  const [, navigate] = useLocation()
  if (!self) return null
  const Form = desktop ? NewSessionDialog : NewSessionDrawer
  return <Form open={open} onOpenChange={onOpenChange} onOpenSession={(href) => navigate(href.replace(/^#/, ''))} prefill={{ host: self, meeting: true, title: 'New meeting' }} />
}

/**
 * The recording this browser records, on the Meetings screen: its session (or `Add session`) and
 * the transcript so far, one line per segment, refreshed every few seconds.
 */
export function LiveMeeting() {
  const { phase, recId, meeting, paused } = useMemoRecorder()
  const [rec, setRec] = useState<MeetingRecording | null>(null)
  const [adding, setAdding] = useState(false)
  const session = useMeetingSession(meeting)

  useEffect(() => {
    if (phase !== 'recording' || !recId) return
    let stop = false
    const load = () =>
      api
        .meetingRecording(recId)
        .then((r) => !stop && setRec(r))
        .catch(() => {})
    void load()
    const t = window.setInterval(load, 4000)
    return () => {
      stop = true
      window.clearInterval(t)
    }
  }, [phase, recId])

  if (phase !== 'recording' || !recId) return null
  const segments = rec?.rec === recId ? rec.segments : []
  const gone = !!meeting && !session?.href

  return (
    <section className="space-y-2 rounded-2xl border p-3" aria-label="This meeting">
      <div className="flex items-center gap-2 text-sm">
        <AudioLinesIcon className="size-4 shrink-0 text-muted-foreground" />
        {meeting && session && !gone ? (
          <span className="min-w-0 flex-1 truncate">
            {paused ? 'Paused, asking: ' : 'Listening: '}
            <Link href={session.href!.replace(/^#/, '')} className="font-medium underline-offset-2 hover:underline">
              {session.title}
            </Link>
          </span>
        ) : (
          <span className="min-w-0 flex-1 truncate text-muted-foreground">{gone ? 'Session ended — recording continues' : 'No session listens to this recording'}</span>
        )}
        {paused ? (
          <Button size="sm" onClick={resumeMeeting} title="Record the meeting again">
            <PlayIcon /> Back to meeting
          </Button>
        ) : null}
        {!meeting || gone ? (
          <Button size="sm" variant="outline" onClick={() => setAdding(true)}>
            <UserPlusIcon /> Add session
          </Button>
        ) : null}
      </div>
      <ol className="max-h-72 space-y-1 overflow-y-auto border-t pt-2 text-sm" aria-label="Transcript so far">
        {segments.length ? (
          segments.map((s) => (
            <li key={s.n} className="flex gap-2">
              <span className="shrink-0 text-xs leading-5 text-dimmer tabular-nums">{clock(s.at)}</span>
              {s.text != null ? (
                <span className={cn('min-w-0 [overflow-wrap:anywhere]', !s.text && 'text-dimmer')}>{s.text || '(silence)'}</span>
              ) : s.error ? (
                <span className="min-w-0 text-destructive">Not transcribed: {s.error} (tried again when the meeting ends)</span>
              ) : (
                <span className="text-dimmer">…</span>
              )}
            </li>
          ))
        ) : (
          <li className="text-xs text-dimmer">The transcript appears here, about every 30 seconds.</li>
        )}
      </ol>
      <AddSessionDialog open={adding} onOpenChange={setAdding} />
    </section>
  )
}

/** `Add session`: one of the live sessions (newest first), or a new one, joins the recording. */
function AddSessionDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const { fleet } = useFleet()
  const [newOpen, setNewOpen] = useState(false)
  const sessions = useMemo(
    () =>
      allSessions(fleet)
        .filter((s) => s.session_id && !s.session_id.startsWith('pid-'))
        .sort((a, b) => (Number(b.updated_at) || 0) - (Number(a.updated_at) || 0)),
    [fleet],
  )
  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className="max-h-[80dvh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Add a session to this meeting</DialogTitle>
            <DialogDescription>It gets the transcript so far, then listens and answers on Ask.</DialogDescription>
          </DialogHeader>
          <Button
            variant="outline"
            onClick={() => {
              onOpenChange(false)
              setNewOpen(true)
            }}
          >
            <PlusIcon /> New session
          </Button>
          <ul className="divide-y">
            {sessions.map((s) => (
              <li key={`${s.host}/${s.session_id}`}>
                <button
                  type="button"
                  className="flex w-full items-center gap-2 py-2 text-left text-sm hover:bg-muted/50"
                  onClick={() => {
                    onOpenChange(false)
                    void startMeetingFor({ host: s.host, id: s.session_id }, sessionTitle(s))
                  }}
                >
                  <BotIcon className="size-4 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1 truncate">{sessionTitle(s)}</span>
                  <span className="shrink-0 text-xs text-dimmer">{s.host}</span>
                </button>
              </li>
            ))}
          </ul>
        </DialogContent>
      </Dialog>
      <NewMeetingForm open={newOpen} onOpenChange={setNewOpen} />
    </>
  )
}

const clock = (ms: number) => {
  const d = new Date(ms)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}
