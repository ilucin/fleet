import { useCallback, useState } from 'react'

import { api, isAbortError } from '@/api/client'
import type { InboxHorizon, InboxItem, InboxItemInput, InboxResponse } from '@/api/types'
import { usePoller } from '@/hooks/usePoller'
import { reorder } from '@/lib/inbox'

const POLL_MS = 15_000

// Last answer, kept across remounts so reopening the screen paints at once.
let last: InboxResponse | null = null

/** The inbox ledger (GET /api/inbox), polled every 15 s while shown, with its item actions. */
export function useInbox() {
  const [data, setData] = useState<InboxResponse | null>(last)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(last == null)
  const [refreshing, setRefreshing] = useState(false)

  const take = useCallback((d: InboxResponse) => {
    last = d
    setData(d)
    setError(null)
  }, [])

  const reload = usePoller(async (signal) => {
    try {
      take(await api.inbox({ signal }))
    } catch (err) {
      if (isAbortError(err)) throw err
      setError((err as Error)?.message || 'could not load the inbox')
    } finally {
      setLoading(false)
    }
  }, POLL_MS)

  /** Show `items` at once; the server's answer (or the next poll) settles it. */
  const optimistic = useCallback(
    (fn: (items: InboxItem[]) => InboxItem[]) => {
      if (last) take({ ...last, items: fn(last.items) })
    },
    [take],
  )

  /** Run one item action, then re-read the inbox; an error shows and the list reloads. */
  const act = useCallback(
    async (fn: () => Promise<unknown>, fallback: string) => {
      try {
        const r = await fn()
        if (r && typeof r === 'object' && 'enabled' in r) take(r as InboxResponse)
        else reload()
        return true
      } catch (err) {
        setError((err as Error)?.message || fallback)
        reload()
        return false
      }
    },
    [take, reload],
  )

  const refresh = useCallback(async () => {
    setRefreshing(true)
    try {
      take(await api.refreshInbox())
    } catch (err) {
      setError((err as Error)?.message || 'refresh failed')
    } finally {
      setRefreshing(false)
    }
  }, [take])

  // Done: gone from the list at once.
  const dismiss = useCallback(
    (id: number) => {
      optimistic((items) => items.filter((i) => i.id !== id))
      return act(() => api.dismissInbox(id), 'could not mark it done')
    },
    [optimistic, act],
  )

  const move = useCallback(
    (id: number, horizon: InboxHorizon, before: number | null) => {
      optimistic((items) => reorder(items, id, horizon, before))
      return act(() => api.moveInboxItem(id, horizon, before), 'could not move it')
    },
    [optimistic, act],
  )

  const update = useCallback((id: number, body: InboxItemInput) => act(() => api.updateInboxItem(id, body), 'could not save it'), [act])
  const merge = useCallback((id: number, into: number) => act(() => api.mergeInboxItem(id, into), 'could not merge it'), [act])

  return { data, error, setError, loading, refresh, refreshing, reload, take, dismiss, move, update, merge }
}
