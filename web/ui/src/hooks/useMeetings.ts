import { toast } from 'sonner'

import type { MeetingSession } from '@/api/types'
import { useFleet } from '@/hooks/useFleet'
import { useMemoRecorder } from '@/hooks/useMemos'
import { sameSession } from '@/lib/meetings'
import { startMeeting } from '@/lib/memoRecorder'
import { findSession, sessionHref } from '@/lib/sessions'
import { sessionTitle } from '@/lib/title'

/** `Start meeting` from a session (its Details, the palette, Add session): record here and link the recording to it. */
export async function startMeetingFor(session: MeetingSession, label?: string): Promise<void> {
  try {
    await startMeeting(session)
    toast.success(`Meeting started${label ? ` with ${label}` : ''}`, { description: 'Recording — say a question, then tap Ask.' })
  } catch (err) {
    toast.error('Could not start the meeting', { description: (err as Error)?.message })
  }
}

/** Whether `Start meeting` is offered for a session: it has a session id and is not this browser's meeting already. */
export function useCanStartMeeting(host: string, id: string | null | undefined): boolean {
  const { meeting, phase } = useMemoRecorder()
  if (!id || id.startsWith('pid-')) return false
  return !(phase === 'recording' && sameSession(meeting, host, id))
}

/** A meeting's session as a title (the live session's, else `host/id…`) and, while it lives, its link. */
export function useMeetingSession(s: MeetingSession | null | undefined): { title: string; href: string | null } | null {
  const { fleet } = useFleet()
  if (!s) return null
  const live = findSession(fleet, s.host, s.id)
  return live ? { title: sessionTitle(live), href: sessionHref(live) } : { title: `${s.host}/${s.id.slice(0, 8)}`, href: null }
}
