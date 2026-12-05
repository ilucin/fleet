// Unread: the model replied since Ivan last opened the session in a Fleet UI. The session's host
// decides (`fleet list --json` → `unread`, from `replied_at` and its read mark, `fleet read`); the
// UI only bridges the seconds between opening a session and the next poll. Pure, unit-tested in
// unread.test.ts.
import type { Session } from '@/api/types'

/**
 * Is `s` unread? `local`: what this page marked read through (the `replied_at` it opened, then
 * the server's `readAt`), which wins until a poll carries the mark; else the row's `unread`.
 */
export function isUnread(s: Session | null | undefined, local?: number | null): boolean {
  if (!s) return false
  if (local != null) return s.replied_at != null && s.replied_at > local
  return s.unread === true
}

/** The row already carries the mark this page made: the local one can go. */
export function localSettled(s: Session | null | undefined, local: number): boolean {
  return s?.read_at != null && s.read_at >= local
}

/** How many of `sessions` are unread (`locals`: key → local mark, see isUnread). */
export function unreadCount(sessions: readonly Session[], locals: ReadonlyMap<string, number>, key: (s: Session) => string): number {
  let n = 0
  for (const s of sessions) if (isUnread(s, locals.get(key(s)))) n += 1
  return n
}
