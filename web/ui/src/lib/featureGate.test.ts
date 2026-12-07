import { describe, expect, it } from 'vitest'

import type { FleetResponse, Session } from '@/api/types'
import { gateFleet } from '@/lib/featureGate'
import { laneColumns, withStackColumns } from '@/lib/groups'
import { stacksKnown } from '@/lib/stacks'

const s = (id: string, stack: Session['stack'] = null) => ({ session_id: id, name: id, status: 'idle', stack }) as Session

const fleet: FleetResponse = {
  self: 'laptop',
  hosts: [
    {
      name: 'laptop',
      ok: true,
      architectures: [{ id: 'app', name: 'App', remotes: ['acme/app'], map: true, diff: false }],
      sessions: [s('a1', { id: 'st-1', label: 'Stack', host: 'laptop', lead: 'a1' }), s('a2', { id: 'st-1', label: 'Stack', host: 'laptop', lead: 'a1' }), s('a3')],
    } as FleetResponse['hosts'][number],
  ],
}

describe('gateFleet', () => {
  it('passes the fleet through while both features are on', () => {
    expect(gateFleet(fleet, { stacks: true, architectures: true })).toBe(fleet)
    expect(gateFleet(null, { stacks: false, architectures: false })).toBeNull()
  })

  it('Session stacks off: no session keeps its stack, so no stack column is made', () => {
    const gated = gateFleet(fleet, { stacks: false, architectures: true })
    const sessions = gated.hosts[0].sessions
    expect(sessions.map((x) => 'stack' in x)).toEqual([false, false, false])
    expect(sessions.some(stacksKnown)).toBe(false)
    expect(gated.hosts[0].architectures).toHaveLength(1)
    const cols = withStackColumns([], sessions.map((x) => ({ ...x, host: 'laptop' })))
    expect(cols).toEqual([])
    // Lane columns too: each member on its own, no stack block.
    const lanes = [{ id: 'mine', label: 'My work', description: null, default: true, members: ['a1', 'a2', 'a3'].map((id) => ({ host: 'laptop', id, source: 'rule' })) }]
    const [mine] = laneColumns(sessions.map((x) => ({ ...x, host: 'laptop' })), lanes)
    expect(mine.blocks?.map((b) => b.kind)).toEqual(['session', 'session', 'session'])
    const ungated = laneColumns(fleet.hosts[0].sessions.map((x) => ({ ...x, host: 'laptop' })), lanes)
    expect(ungated[0].blocks?.map((b) => b.kind)).toEqual(['stack', 'session'])
    // The original is untouched (the data comes back when the feature does).
    expect(fleet.hosts[0].sessions[0].stack?.id).toBe('st-1')
  })

  it('Architectures off: no host offers its maps', () => {
    const gated = gateFleet(fleet, { stacks: true, architectures: false })
    expect(gated.hosts[0].architectures).toBeUndefined()
    expect(gated.hosts[0].sessions[0].stack?.id).toBe('st-1')
  })
})
