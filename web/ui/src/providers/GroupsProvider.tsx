import { useCallback, useMemo, useState, type ReactNode } from 'react'

import { GroupsContext, useGroupsSource } from '@/hooks/useGroups'
import { useSettings } from '@/hooks/useSettings'
import { gateLanes } from '@/lib/groups'

/**
 * /api/groups (smart groups and lanes), shared app-wide: read once at start (whether lanes exist
 * decides what Group by offers), then polled only while some view claims it (`useGroups(true)`:
 * the Board, a grouped list, the session header's lane picker). With the Lanes feature off (here
 * or on the grouping host) the lanes are dropped, so no lane UI shows; it counts as loaded only
 * once the settings are, so a stored Group by Lane never flashes.
 */
export function GroupsProvider({ children }: { children: ReactNode }) {
  const [claims, setClaims] = useState(0)
  const [primed, setPrimed] = useState(false)
  const source = useGroupsSource(claims > 0 || !primed)
  if (source.loaded && !primed) setPrimed(true)
  const settings = useSettings()
  const lanesOn = settings.lanes
  const state = useMemo(
    () => ({ ...source, groups: gateLanes(source.groups, lanesOn), loaded: source.loaded && settings.loaded }),
    [source, lanesOn, settings.loaded],
  )
  const claim = useCallback(() => {
    setClaims((n) => n + 1)
    return () => setClaims((n) => n - 1)
  }, [])
  const value = useMemo(() => ({ state, claim }), [state, claim])
  return <GroupsContext.Provider value={value}>{children}</GroupsContext.Provider>
}
