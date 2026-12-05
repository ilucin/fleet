// Voice mode across sessions: only the session on screen speaks. When another session in voice
// mode (on this device) replies while the user is elsewhere, nothing is read; a notice offers it
// instead, and opening it reads its waiting replies in order (screens/SessionScreen.tsx). The
// notice never marks the session read: opening it does, as any open does.
import { useEffect } from 'react'
import { AudioLinesIcon, XIcon } from 'lucide-react'
import { useLocation } from 'wouter'

import type { Session } from '@/api/types'
import { useFleet } from '@/hooks/useFleet'
import { useSpeechPlayer } from '@/hooks/useSpeechPlayer'
import { useSessionTitle } from '@/hooks/useTitles'
import { useVoiceQueues, voiceQueues } from '@/hooks/useVoiceQueue'
import { allSessions, sessionHref } from '@/lib/sessions'
import { storage } from '@/lib/storage'
import { voiceModeKey } from '@/lib/voiceMode'

const keyOf = (s: Session) => `${s.host}/${s.session_id}`
const inVoiceMode = (s: Session) => storage.get(voiceModeKey(s.host, s.session_id)) === '1'

export function VoiceNotice() {
  const { fleet } = useFleet()
  const { tracks, seen, onScreen } = useVoiceQueues()
  const voiced = allSessions(fleet).filter(inVoiceMode)

  // The `replied_at` the user has seen of each voice-mode session: kept current while it is on
  // screen; for one not opened yet on this page, what it was when first listed.
  useEffect(() => {
    for (const s of voiced) {
      const key = keyOf(s)
      if (key === onScreen || voiceQueues.seen(key) === undefined) voiceQueues.setSeen(key, s.replied_at ?? null)
    }
  })

  const waiting = voiced.filter((s) => {
    const key = keyOf(s)
    if (key === onScreen) return false
    const at = seen.has(key) ? seen.get(key) : undefined
    const replied = at !== undefined && s.replied_at != null && s.replied_at > (at ?? 0)
    return replied || Boolean(tracks.get(key)?.queue.length)
  })
  if (!waiting.length) return null
  return (
    <div className="pointer-events-none fixed inset-x-0 top-0 z-50 flex flex-col items-center gap-1.5 px-3 pt-[calc(env(safe-area-inset-top,0px)+3.75rem)]">
      {waiting.slice(0, 3).map((s) => (
        <Notice key={keyOf(s)} session={s} />
      ))}
    </div>
  )
}

function Notice({ session }: { session: Session }) {
  const key = keyOf(session)
  const { title } = useSessionTitle(session, key)
  const [, navigate] = useLocation()
  const speech = useSpeechPlayer()
  return (
    <div className="pointer-events-auto flex max-w-md items-center gap-1 rounded-full border border-primary/40 bg-background/95 py-1 pr-1 pl-1 shadow-lg backdrop-blur">
      <button
        type="button"
        onClick={() => {
          // The tap lets its replies play once the screen is open (iOS).
          speech.unlock()
          navigate(sessionHref(session))
        }}
        className="flex min-w-0 items-center gap-2 rounded-full py-1 pr-2 pl-2 text-sm"
        aria-label={`${title} replied — tap to listen`}
      >
        <span className="grid size-7 shrink-0 place-items-center rounded-full bg-primary text-primary-foreground">
          <AudioLinesIcon className="size-4" />
        </span>
        <span className="min-w-0 truncate">
          <span className="font-semibold">{title}</span> replied — tap to listen
        </span>
      </button>
      <button
        type="button"
        aria-label="Dismiss"
        title="Dismiss (its replies are not read)"
        onClick={() => {
          // Its queue goes too: opening it later reads only what comes after now.
          voiceQueues.setSeen(key, session.replied_at ?? null)
          voiceQueues.setTrack(key, null)
        }}
        className="grid size-7 shrink-0 place-items-center rounded-full text-muted-foreground hover:bg-muted"
      >
        <XIcon className="size-4" />
      </button>
    </div>
  )
}
