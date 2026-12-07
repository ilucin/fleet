import { useCallback, useMemo, useState, type ReactNode } from 'react'

import { GroupsContext, useGroupsSource } from '@/hooks/useGroups'

/**
 * /api/groups (smart groups and lanes), shared app-wide: read once at start (whether lanes exist
 * decides what Group by offers), then polled only while some view claims it (`useGroups(true)`:
 * the Board, a grouped list, the session header's lane picker).
 */
export function GroupsProvider({ children }: { children: ReactNode }) {
  const [claims, setClaims] = useState(0)
  const [primed, setPrimed] = useState(false)
  const state = useGroupsSource(claims > 0 || !primed)
  if (state.loaded && !primed) setPrimed(true)
  const claim = useCallback(() => {
    setClaims((n) => n + 1)
    return () => setClaims((n) => n - 1)
  }, [])
  const value = useMemo(() => ({ state, claim }), [state, claim])
  return <GroupsContext.Provider value={value}>{children}</GroupsContext.Provider>
}
