// Read marks this page made, until a poll carries them (lib/unread.ts): a tiny module store so a
// row, a board card and a stack menu showing the same session agree the moment it is opened.
import { useEffect, useSyncExternalStore } from 'react'

import { api } from '@/api/client'
import type { Session } from '@/api/types'
import { sessionKey } from '@/lib/shortcuts'
import { isUnread, localSettled } from '@/lib/unread'

let marks: ReadonlyMap<string, number> = new Map()
const listeners = new Set<() => void>()

function setMark(key: string, at: number | null) {
  const next = new Map(marks)
  if (at == null) next.delete(key)
  else next.set(key, at)
  marks = next
  for (const l of listeners) l()
}
function subscribe(l: () => void) {
  listeners.add(l)
  return () => void listeners.delete(l)
}
const getMarks = () => marks
/** The reply each session was last marked read at: a failed mark is not retried for it. */
const attempted = new Map<string, number>()

/** Every local mark (key `host/session_id` → read through, epoch ms). */
export function useReadMarks(): ReadonlyMap<string, number> {
  return useSyncExternalStore(subscribe, getMarks)
}

/** Is this session unread (the host's stamp, or this page's mark while a poll catches up)? */
export function useUnread(s: Session | null | undefined): boolean {
  const all = useReadMarks()
  return s ? isUnread(s, all.get(sessionKey(s))) : false
}

/**
 * The open session: mark it read whenever it is unread — on open, and again when a reply lands
 * while it is open. One write per reply, never per poll.
 */
export function useMarkRead(s: Session | null | undefined) {
  const unread = useUnread(s)
  const key = s ? sessionKey(s) : null
  const host = s?.host
  const id = s?.session_id
  const replied = s?.replied_at ?? null
  const local = key ? marks.get(key) : undefined
  // Drop a local mark once the row carries it (the store stays small).
  useEffect(() => {
    if (key && local != null && localSettled(s, local)) setMark(key, null)
  }, [key, local, s])
  useEffect(() => {
    if (!unread || !key || !host || !id || replied == null || id.startsWith('pid-')) return
    if (attempted.get(key) === replied) return
    attempted.set(key, replied)
    const before = marks.get(key) ?? null
    setMark(key, replied)
    api.markRead(host, id).then(
      (r) => {
        if (typeof r?.readAt === 'number' && (marks.get(key) ?? 0) <= r.readAt) setMark(key, r.readAt)
      },
      () => setMark(key, before),
    )
  }, [unread, key, host, id, replied])
}
