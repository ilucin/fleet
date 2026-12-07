// What the UI keeps of the fleet while an optional feature is switched off on its server
// (Settings, Features group): pure, unit-tested in featureGate.test.ts.

import type { FleetResponse, Host, Session } from '@/api/types'

export interface FleetGates {
  /** The `stacks` feature: off → no session carries its stack, so every view shows it on its own. */
  stacks: boolean
  /** The `architectures` feature: off → no host offers architecture maps. */
  architectures: boolean
}

/**
 * The fleet as the UI shows it with `gates`: switched off, Session stacks leave no `stack` on a
 * session (no stack column, group, lead mark, bar or sibling action; `stacksKnown` is false) and
 * no host's `stacks`; Architectures leave no host's `architectures`. The same object when every
 * gate is open.
 */
export function gateFleet<F extends FleetResponse | null>(fleet: F, gates: FleetGates): F {
  if (!fleet || (gates.stacks && gates.architectures)) return fleet
  const host = (h: Host & { stacks?: unknown }): Host => {
    const out: Host & { stacks?: unknown } = { ...h }
    if (!gates.architectures) delete out.architectures
    if (!gates.stacks) {
      delete out.stacks
      out.sessions = (h.sessions ?? []).map(withoutStack)
    }
    return out
  }
  return { ...fleet, hosts: fleet.hosts.map(host) }
}

function withoutStack(s: Session): Session {
  if (s.stack === undefined) return s
  const { stack: _stack, ...rest } = s
  return rest as Session
}
