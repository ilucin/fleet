import { useCallback, useState } from 'react'

import { ApiError, api, isAbortError, type ArchTarget } from '@/api/client'
import type { ArchitectureBuild } from '@/api/types'
import { usePoller } from '@/hooks/usePoller'

const BUSY_MS = 2_000
const IDLE_MS = 30_000

/**
 * One build of an architecture (its map, or a diff of PRs) on the host that builds it: started
 * when there is none yet (or it is stale: a map older than an hour, a diff of other PR heads),
 * polled every 2 s while it runs, every 30 s after. `rebuild()` builds again now.
 */
export function useArchBuild(host: string | null, id: string | null, target: ArchTarget | null) {
  const key = host && id && target ? `${host}/${id}/${target.kind}/${(target.prs ?? []).join(',')}/${target.rev ?? ''}` : ''
  const [state, setState] = useState<{ key: string; build: ArchitectureBuild | null; error: string | null }>({ key, build: null, error: null })
  if (state.key !== key) setState({ key, build: null, error: null })
  const build = state.key === key ? state.build : null
  const busy = build?.state === 'queued' || build?.state === 'building'
  const refresh = usePoller(
    async (signal) => {
      if (!host || !id || !target) return
      try {
        const b = await api.archBuild(host, id, { ...target, ensure: true }, { signal })
        setState((s) => (s.key === key ? { key, build: b, error: null } : s))
      } catch (err) {
        if (isAbortError(err)) return
        const error = err instanceof ApiError && err.status === 501 ? `${host} does not build architecture maps (an older Fleet)` : (err as Error)?.message || 'could not reach the build'
        setState((s) => (s.key === key ? { ...s, error } : s))
      }
    },
    busy || !build ? BUSY_MS : IDLE_MS,
    { enabled: !!key },
  )
  const rebuild = useCallback(async () => {
    if (!host || !id || !target) return
    try {
      const b = await api.archRebuild(host, id, target)
      setState((s) => (s.key === key ? { key, build: b, error: null } : s))
      refresh()
    } catch (err) {
      setState((s) => (s.key === key ? { ...s, error: (err as Error)?.message || 'could not start a build' } : s))
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, refresh])
  return { build, error: state.key === key ? state.error : null, rebuild }
}
