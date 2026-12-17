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
  /** A Live voice's prompt (`[Fleet live …]`), not a meeting's. */
  live: boolean
}

const HEAD_RE = /^\[Fleet (meeting|live) (\S+) · (start|transcript|ask|end)(?: (\S+)–(\S+))?\]/

/** A prompt's text without the `<pasted_content …>` wrapper Claude Code puts around a long one. */
export function promptText(text: string): string {
  return text.replace(/^\s*<pasted_content(?:\s[^>]*)?>\n?/, '').replace(/\n?<\/pasted_content(?:\s[^>]*)?>\s*$/, '')
}

/** A prompt Fleet typed into a meeting's session, or null for anything else. */
export function parseMeetingPrompt(raw: string | null | undefined): MeetingPrompt | null {
  if (!raw) return null
  const text = promptText(raw)
  const m = HEAD_RE.exec(text)
  if (!m) return null
  const rest = text.slice(m[0].length).split('\n')
  const lines = rest.filter((l) => /^\[\d{2}:\d{2}:\d{2}\] /.test(l))
  const q = rest.find((l) => l.startsWith('Question: '))
  return { kind: m[3] as MeetingPromptKind, rec: m[2], from: m[4] ?? null, to: m[5] ?? null, lines, question: q ? q.slice('Question: '.length) : null, live: m[1] === 'live' }
}

/** The one-line label of a meeting prompt in the chat. */
export function meetingPromptLabel(p: MeetingPrompt): string {
  if (p.live && p.kind === 'start') return 'Live voice started'
  if (p.live && p.kind === 'end') return 'Live voice ended'
  if (p.live && p.kind === 'ask') return 'Answer'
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

interface ChatLike {
  kind: string
  text: string
  final?: boolean
  queued?: boolean
}

const isAsk = (rec: string, m: ChatLike) =>
  m.kind === 'user' && !m.queued && typeof m.text === 'string' && (promptText(m.text).startsWith(`[Fleet meeting ${rec} · ask]`) || promptText(m.text).startsWith(`[Fleet live ${rec} · ask]`))

/** A Live session's "nothing to say" reply (§live.prompts): hidden, never read. */
export const isSilentReply = (m: ChatLike) => m.kind === 'assistant' && typeof m.text === 'string' && m.text.trim() === '.'

/** How many ask prompts of `rec` the session has had so far. */
export function askCount(rec: string, messages: ChatLike[]): number {
  return messages.filter((m) => isAsk(rec, m)).length
}

/**
 * The session's answer to an ask sent when it had `before` of them: the last final reply of the
 * turn that followed the newest ask prompt — once a later prompt (the meeting's transcript goes on
 * after an Answer) is in the chat, or the session is idle; else null.
 */
export function askAnswer(rec: string, messages: ChatLike[], status: string, before: number): string | null {
  if (askCount(rec, messages) <= before) return null
  let last = -1
  messages.forEach((m, i) => isAsk(rec, m) && (last = i))
  let reply: string | null = null
  for (const m of messages.slice(last + 1)) {
    if (m.kind === 'user') return reply
    if (m.kind === 'assistant' && m.final !== false && m.text?.trim()) reply = m.text.trim()
  }
  return status === 'idle' ? reply : null
}
