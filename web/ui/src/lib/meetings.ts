// Meetings: a memo recording linked to one session (web/lib/meetings.mjs). Pure helpers, plus the
// link retry a new meeting's session needs while it has no session id yet.
import { ApiError } from '@/api/client'
import type { MeetingSession } from '@/api/types'
import { startMeeting } from '@/lib/memoRecorder'

export type MeetingPromptKind = 'start' | 'transcript' | 'ask' | 'end'

export interface MeetingPrompt {
  kind: MeetingPromptKind
  rec: string
  /** transcript: the span of its lines (`HH:MM:SS`). */
  from: string | null
  to: string | null
  /** The `[HH:MM:SS] text` lines. */
  lines: string[]
  /** ask: the typed question. */
  question: string | null
}

const HEAD_RE = /^\[Fleet meeting (\S+) · (start|transcript|ask|end)(?: (\S+)–(\S+))?\]/

/** A prompt Fleet typed into a meeting's session, or null for anything else. */
export function parseMeetingPrompt(text: string | null | undefined): MeetingPrompt | null {
  if (!text) return null
  const m = HEAD_RE.exec(text)
  if (!m) return null
  const rest = text.slice(m[0].length).split('\n')
  const lines = rest.filter((l) => /^\[\d{2}:\d{2}:\d{2}\] /.test(l))
  const q = rest.find((l) => l.startsWith('Question: '))
  return { kind: m[2] as MeetingPromptKind, rec: m[1], from: m[3] ?? null, to: m[4] ?? null, lines, question: q ? q.slice('Question: '.length) : null }
}

/** The one-line label of a meeting prompt in the chat. */
export function meetingPromptLabel(p: MeetingPrompt): string {
  if (p.kind === 'start') return `Meeting started · ${p.rec}`
  if (p.kind === 'transcript') return `Transcript ${p.from ?? ''}–${p.to ?? ''}`
  if (p.kind === 'ask') return p.question ? `Ask · ${p.question}` : 'Ask'
  return 'Meeting ended'
}

/** A new meeting's session name: `meeting-HHMM`. */
export function meetingSessionName(now = Date.now()): string {
  const d = new Date(now)
  return `meeting-${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}`
}

export const sameSession = (a: MeetingSession | null | undefined, host: string, id: string) => !!a && a.host === host && a.id === id

const noIdYet = (err: unknown) => err instanceof ApiError && err.status === 409 && /no session id/.test(err.message)

/** Link the recording to a just-started session: it may take a few seconds to get its session id. */
export async function linkMeetingWhenReady(session: MeetingSession, { tries = 15, waitMs = 2000 } = {}): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      return await startMeeting(session)
    } catch (err) {
      if (!noIdYet(err) || i >= tries - 1) throw err
      await new Promise((r) => setTimeout(r, waitMs))
    }
  }
}
