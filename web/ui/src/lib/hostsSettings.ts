// Settings → Hosts, pure: one row per configured host from the fleet poll, the serving server's
// config (GET /api/hosts) and each host's own info (GET /api/hosts/:host/info); which hosts a role
// move writes to; where the hosts' own configs disagree on a role. Unit-tested in hostsSettings.test.ts.

import type { FleetRoles, Host, HostEntry, HostInfo, HostLoad, HostRole, HostsResponse, InboxSettings } from '@/api/types'

/** A host's info as loaded: its answer, or why there is none. */
export type InfoLoad = { state: 'ok'; info: HostInfo } | { state: 'error'; error: string }

export type Reach = 'ok' | 'down' | 'no-web' | 'unknown'

export interface HostRow {
  name: string
  self: boolean
  shared: boolean
  reach: Reach
  error: string | null
  sessions: number
  working: number
  load: HostLoad | null
  commit: string | null
  /** Its commit differs from this server's (both known). */
  otherBuild: boolean
  roles: HostRole[]
}

/** The roles a host's own info adds: what only its own config says (no sessions, a relay). */
export function ownRoles(info: HostInfo | null | undefined, fleetHost?: Pick<Host, 'spawn'>): HostRole[] {
  const out: HostRole[] = []
  if (info?.spawn === false || fleetHost?.spawn === false) out.push({ id: 'no-spawn', label: 'No sessions', detail: 'Runs no agent sessions (spawn: false)' })
  if (info?.relay) out.push({ id: 'relay', label: 'Relay', detail: 'Tunnels for peers that cannot reach a host (web.relay)' })
  return out
}

/**
 * One row per configured host (the config's order), with the fleet poll's reachability and
 * sessions, the host's own commit and its roles. A host without a web URL is `no-web`: it is
 * reached over ssh only, so the poll never lists it.
 */
export function hostRows(view: HostsResponse | null, fleetHosts: Host[], infos: Record<string, InfoLoad>): HostRow[] {
  const byName = new Map(fleetHosts.map((h) => [h.name, h]))
  const entries: Pick<HostEntry, 'name' | 'self' | 'shared' | 'roles' | 'connection'>[] =
    view?.hosts ?? fleetHosts.map((h, i) => ({ name: h.name, self: i === 0, shared: h.shared === true, roles: [], connection: { web: null } as HostEntry['connection'] }))
  const selfName = view?.self ?? fleetHosts[0]?.name
  const selfInfo = selfName ? infos[selfName] : undefined
  const selfCommit = selfInfo?.state === 'ok' ? selfInfo.info.commit : null
  return entries.map((e) => {
    const h = byName.get(e.name)
    const l = infos[e.name]
    const info = l?.state === 'ok' ? l.info : null
    const reach: Reach = h ? (h.ok === false ? 'down' : 'ok') : e.self ? 'unknown' : e.connection.web ? 'unknown' : 'no-web'
    const commit = info?.commit ?? null
    return {
      name: e.name,
      self: e.self,
      shared: e.shared || h?.shared === true,
      reach,
      // The poll's error already reads `unreachable: <why>`.
      error: h?.ok === false ? (h.error ?? 'no response').replace(/^unreachable:\s*/, '') : null,
      sessions: h?.sessions.length ?? 0,
      working: h?.sessions.filter((s) => s.status === 'busy').length ?? 0,
      load: h?.load ?? null,
      commit,
      otherBuild: Boolean(commit && selfCommit && commit !== selfCommit),
      roles: [...e.roles, ...ownRoles(info, h)],
    }
  })
}

/** Config keys of the roles Settings → Hosts moves on every host: a feature page shows them read-only, linking there. */
export const ROLE_SETTING_KEYS: readonly string[] = ['inbox.host']

/** The roles of FleetRoles that name one host, in Settings → Hosts' Roles order, with labels. */
export const ROLE_LABELS: [keyof FleetRoles, string][] = [
  ['grouping', 'Grouping'],
  ['inbox', 'Inbox'],
  ['slack', 'Slack bridge'],
  ['github', 'GitHub bridge'],
  ['productive', 'Productive bridge'],
  ['veranda', 'Veranda bridge'],
  ['focus', 'Focus'],
  ['defaultHost', 'Default host'],
]

/**
 * The hosts a role move writes to: every host of the fleet that is one of the user's own (shared
 * sheds keep their own config) and has a web server; `reachable` the ones that answer now.
 */
export function roleTargets(view: HostsResponse | null, fleetHosts: Host[]): { all: string[]; reachable: string[] } {
  const shared = new Set((view?.hosts ?? []).filter((h) => h.shared).map((h) => h.name))
  const own = fleetHosts.filter((h) => h.shared !== true && !shared.has(h.name))
  return { all: own.map((h) => h.name), reachable: own.filter((h) => h.ok !== false).map((h) => h.name) }
}

/** Where a host's own config names another host for a role than this server's does. */
export interface RoleDisagreement {
  host: string
  role: keyof FleetRoles
  says: string | null
}

/** Each own host whose own config names another host for a one-host role than `roles` (this server's). */
export function roleDisagreements(roles: FleetRoles | null | undefined, infos: Record<string, InfoLoad>, hosts: string[]): RoleDisagreement[] {
  if (!roles) return []
  const out: RoleDisagreement[] = []
  for (const host of hosts) {
    const l = infos[host]
    if (l?.state !== 'ok') continue
    for (const [role] of ROLE_LABELS) {
      if (role === 'defaultHost' || role === 'focus') continue // per machine by design
      const says = (l.info.roles?.[role] as string | null | undefined) ?? null
      if (says !== (roles[role] ?? null)) out.push({ host, role, says })
    }
  }
  return out
}

/** The Inbox settings that move with the Inbox to its new host (the ones the server can check). */
export function carriedInbox(s: (InboxSettings & { defaultScanRules?: string }) | null | undefined): Partial<InboxSettings> | undefined {
  if (!s) return undefined
  const keys = ['scanMinutes', 'workHours', 'workDays', 'model', 'briefModel', 'briefMinutes', 'comms', 'language', 'scanRules', 'slackMinutes', 'slackModel', 'slackRules'] as const
  const out: Record<string, unknown> = {}
  for (const k of keys) if (s[k] !== undefined) out[k] = s[k]
  return Object.keys(out).length ? (out as Partial<InboxSettings>) : undefined
}

/** `<n> sessions[, <k> working]`. */
export function sessionsText(r: Pick<HostRow, 'sessions' | 'working'>): string {
  const n = `${r.sessions} session${r.sessions === 1 ? '' : 's'}`
  return r.working ? `${n}, ${r.working} working` : n
}

/** `3d 4h`, `5h 12m`, `7m`: a server's uptime in seconds, short. */
export function uptimeText(sec: number): string {
  const d = Math.floor(sec / 86400)
  const h = Math.floor((sec % 86400) / 3600)
  const m = Math.floor((sec % 3600) / 60)
  if (d) return `${d}d ${h}h`
  if (h) return `${h}h ${m}m`
  return `${m}m`
}
