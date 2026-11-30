import { useCallback, useRef, useState } from 'react'

import { ApiError, api, sessionErrorMessage } from '@/api/client'
import type { SpecMapResponse } from '@/api/types'
import { usePoller } from '@/hooks/usePoller'

/** The map follows the change and its agent layer: an unchanged answer is a few bytes, and the server reuses the diff poll’s snapshot. */
export const SPEC_MAP_POLL_MS = 3_000

function mapError(err: unknown): string {
  if (err instanceof ApiError && err.status === 404 && err.message === 'not found') return 'This host’s fleet web server predates the spec map — update and restart it'
  if (err instanceof ApiError && err.status === 501) return err.message
  return sessionErrorMessage(err)
}

/** A session's spec map (scoped like its diff), polled with `since` while `enabled`. */
export function useSpecMap(host: string, id: string, root: string | null = null, enabled = true) {
  const [data, setData] = useState<{ key: string; map: SpecMapResponse } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const last = useRef<{ key: string; fingerprint: string } | null>(null)
  const key = `${host}/${id}/${root ?? ''}`

  const poll = useCallback(
    async (signal: AbortSignal) => {
      const since = last.current?.key === key ? last.current.fingerprint : null
      try {
        const r = await api.specMap(host, id, since, { signal }, root)
        setError(null)
        if (r.unchanged && since) return
        last.current = { key, fingerprint: r.fingerprint }
        setData({ key, map: r })
      } catch (err) {
        if (signal.aborted) throw err
        setError(mapError(err))
      }
    },
    [host, id, key, root],
  )
  const refresh = usePoller(poll, SPEC_MAP_POLL_MS, { enabled })
  return { data: data?.key === key ? data.map : null, error, refresh }
}
