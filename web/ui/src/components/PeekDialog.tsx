import { useCallback, useEffect, useState } from 'react'
import { EyeIcon, PlayIcon, XIcon } from 'lucide-react'

import { api, isAbortError } from '@/api/client'
import type { DormantMessagesResponse, DormantView, Message } from '@/api/types'
import { HostBadge } from '@/components/HostBadge'
import { ReasonBadge } from '@/components/ReasonBadge'
import { ChatView } from '@/components/session/ChatView'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import { useNow } from '@/hooks/useNow'
import { usePoller } from '@/hooks/usePoller'
import { CHAT_LIMITS } from '@/lib/chat'
import { sinceMs } from '@/lib/dormant'
import { relTime, shortCwd } from '@/lib/format'
import { cn } from '@/lib/utils'

/** What Peek opens: one paused (dormant) or recently closed entry of a host. */
export interface PeekTarget {
  host: string
  view: DormantView
  closed: boolean
}

/**
 * Peek: read a dormant or recently closed session's conversation without resuming it — the
 * transcript on its host (GET …/dormant/messages), in the chat view, read-only. A tmux entry
 * with several Claude sessions switches between them. Resume brings it back (and closes this).
 * Desktop: a large dialog; mobile: full screen (like the stack sheet).
 */
export function PeekDialog({ target, onClose, onResume, desktop }: { target: PeekTarget | null; onClose: () => void; onResume: (t: PeekTarget) => void; desktop: boolean }) {
  return (
    <Dialog open={!!target} onOpenChange={(o) => (o ? null : onClose())}>
      <DialogContent
        showCloseButton={false}
        className={cn(
          'flex flex-col gap-0 overflow-hidden p-0 sm:max-w-none',
          desktop
            ? 'h-[min(88vh,56rem)] w-[min(96vw,860px)] max-w-none'
            : 'top-0 left-0 h-app w-full max-w-none translate-x-0 translate-y-0 rounded-none pt-safe pb-safe ring-0',
        )}
      >
        {target ? <PeekBody key={`${target.host}/${target.view.target}`} target={target} onClose={onClose} onResume={onResume} desktop={desktop} /> : null}
      </DialogContent>
    </Dialog>
  )
}

function PeekBody({ target, onClose, onResume, desktop }: { target: PeekTarget; onClose: () => void; onResume: (t: PeekTarget) => void; desktop: boolean }) {
  const { host, view: v, closed } = target
  const sessions = v.sessions ?? []
  const [pick, setPick] = useState(0)
  const session = sessions[pick] ?? null
  const [limit, setLimit] = useState<number>(CHAT_LIMITS[0])
  const [data, setData] = useState<DormantMessagesResponse | null>(null)
  const [messages, setMessages] = useState<Message[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [noTranscript, setNoTranscript] = useState(false)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const now = useNow(60_000)

  const load = useCallback(
    async (signal: AbortSignal) => {
      if (!session) return
      try {
        const r = await api.dormantMessages(host, session.sessionId, limit, { signal })
        setData(r)
        setMessages(Array.isArray(r.messages) ? r.messages : [])
        setError(null)
        setNoTranscript(false)
      } catch (err) {
        if (isAbortError(err)) return
        const status = (err as { status?: number })?.status
        if (status === 404 && /transcript/i.test(String((err as Error)?.message))) setNoTranscript(true)
        else setError(String((err as Error)?.message ?? err))
      } finally {
        if (!signal.aborted) setLoadingOlder(false)
      }
    },
    [host, session, limit],
  )

  // A closed transcript rarely changes: load once, then a slow refresh; a new limit or session polls now.
  const refresh = usePoller(load, 60_000)
  useEffect(() => {
    refresh()
  }, [limit, pick, refresh])

  const choose = (i: number) => {
    if (i === pick) return
    setPick(i)
    setLimit(CHAT_LIMITS[0])
    setData(null)
    setMessages(null)
    setError(null)
    setNoTranscript(false)
  }
  const nextLimit = CHAT_LIMITS.find((l) => l > limit)
  const title = session?.title || session?.name || v.name
  const ago = relTime(sinceMs(data?.since ?? (v as { closedAt?: string | null }).closedAt ?? v.since), now)
  const cwd = data?.cwd ?? session?.cwd ?? null
  const meta = [closed ? 'closed' : 'paused', ago, cwd ? shortCwd(cwd) : null].filter(Boolean).join(' · ')

  return (
    <>
      <header className="flex shrink-0 items-start gap-2 border-b px-4 py-3">
        <EyeIcon className="mt-1 size-4 shrink-0 text-muted-foreground" />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2">
            <DialogTitle className="min-w-0 truncate text-base font-semibold" title={title}>
              {title}
            </DialogTitle>
            <HostBadge host={host} />
          </div>
          <div className="flex min-w-0 items-center gap-1.5">
            <ReasonBadge view={v} closed={closed} className="shrink-0" />
            <DialogDescription className="min-w-0 truncate text-xs text-dimmer tabular-nums">Peek · read-only · {meta}</DialogDescription>
          </div>
          {sessions.length > 1 ? (
            <div className="mt-2 flex flex-wrap gap-1" role="tablist" aria-label="Claude sessions in this tmux session">
              {sessions.map((s, i) => (
                <button
                  key={s.sessionId}
                  type="button"
                  role="tab"
                  aria-selected={i === pick}
                  onClick={() => choose(i)}
                  className={cn(
                    'max-w-56 truncate rounded-full border px-2.5 py-0.5 text-xs outline-none focus-visible:ring-3 focus-visible:ring-ring/50',
                    i === pick ? 'border-primary/50 bg-primary/10 text-foreground' : 'border-border text-muted-foreground hover:bg-accent',
                  )}
                  title={s.title || s.name || s.sessionId}
                >
                  {s.title || s.name || s.sessionId.slice(0, 8)}
                </button>
              ))}
            </div>
          ) : null}
        </div>
        <Button type="button" variant="outline" size="sm" onClick={() => onResume(target)} title={closed ? 'Resume this session' : 'Bring it back and resume its Claude sessions'}>
          <PlayIcon />
          Resume
        </Button>
        <Button type="button" variant="ghost" size="icon-sm" onClick={onClose} aria-label="Close">
          <XIcon />
        </Button>
      </header>
      {error ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center text-sm text-destructive">
          {error}
        </div>
      ) : !session ? (
        <div className="flex flex-1 items-center justify-center px-6 text-sm text-dimmer">No Claude session in this entry</div>
      ) : (
        <div className="relative flex min-h-0 flex-1 flex-col">
          <ChatView
            messages={messages}
            noTranscript={noTranscript}
            hideNotes
            status="unknown"
            canLoadOlder={!!data?.truncated && !!nextLimit}
            loadingOlder={loadingOlder}
            onLoadOlder={() => {
              if (!nextLimit) return
              setLoadingOlder(true)
              setLimit(nextLimit)
            }}
            jumpSignal={0}
            wide={desktop}
          />
        </div>
      )}
    </>
  )
}
