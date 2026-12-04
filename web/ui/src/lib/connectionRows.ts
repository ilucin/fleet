import type { GithubLink, Host, ProductiveLink, Session, SlackLink, VerandaLink } from '@/api/types'
import type { ConnectionKind } from '@/lib/sessions'

/**
 * Connections screen: every connection of every kind as one row shape. A connection is the
 * durable thing (a thread, a PR, a task, a room); its session is the worker that is up (awake),
 * down until the next event wakes it (asleep), or being brought back (waking).
 */
export type ConnectionState = 'awake' | 'waking' | 'asleep' | 'ended'

export interface ConnectionRow {
  kind: ConnectionKind
  id: string
  /** The bridge that holds a GitHub / Productive link, when several do. */
  bridge?: string
  host: string
  session: string
  sessionName: string | null
  /** The live session, when its host lists it. */
  live: Session | null
  /** Where it is: a thread, `owner/repo#12`, `#123`, `room demo`. */
  place: string
  /** The PR / task title, the DM's person, the room title. */
  title: string | null
  href: string | null
  /** The owner's instructions ('' = the work of the session). */
  task: string
  /** Slack: woken when mentioned or proactive. */
  mode?: 'mention' | 'proactive'
  createdAt: number
  /** null: no end (it lasts until disconnected or its PR / task closes). */
  until: number | null
  /** Its own keep (null: the default, 0: never). */
  keep: number | null
  /** What applies: minutes, null = never sleeps. */
  sleepsAfter: number | null
  state: ConnectionState
  /** Why it is waking slowly (a host under heavy load). */
  wakingWhy: string | null
  pending: number
  delivered: number
  replies: number | null
  endedAt: number | null
  endReason: string | null
  raw: SlackLink | GithubLink | ProductiveLink | VerandaLink
}

export interface Sources {
  slack?: { links: SlackLink[]; ended: SlackLink[] } | null
  github?: { links: GithubLink[]; ended: GithubLink[] } | null
  productive?: { links: ProductiveLink[]; ended: ProductiveLink[] } | null
  veranda?: { links: VerandaLink[]; ended: VerandaLink[] } | null
}

/** The live sessions of the hosts that answered (a host that did not: null, so nothing there is called asleep). */
export function liveIndex(hosts: Host[] | undefined): Map<string, Map<string, Session> | null> {
  const m = new Map<string, Map<string, Session> | null>()
  for (const h of hosts ?? []) m.set(h.name, h.ok ? new Map(h.sessions.map((s) => [s.session_id, s])) : null)
  return m
}

function stateOf(
  l: { asleep?: boolean; endedAt: number | null },
  live: Session | null,
  known: boolean,
  waking: boolean,
): ConnectionState {
  if (l.endedAt != null) return 'ended'
  if (live) return 'awake'
  if (waking) return 'waking'
  // Its host answered without it, or its bridge says so: asleep. A host that did not answer: trust the bridge.
  if (l.asleep || known) return 'asleep'
  return 'awake'
}

export function connectionRows(src: Sources, hosts: Host[] | undefined): ConnectionRow[] {
  const idx = liveIndex(hosts)
  const find = (host: string | null, session: string) => {
    const on = idx.get(host ?? '')
    return { live: on?.get(session) ?? null, known: on != null }
  }
  const rows: ConnectionRow[] = []
  const base = <L extends { id: string; host: string | null; session: string; sessionName: string | null; createdAt: number; endedAt: number | null; endReason: string | null; pending: number; delivered: number }>(
    kind: ConnectionKind,
    l: L,
  ) => {
    const { live } = find(l.host, l.session)
    return {
      kind,
      id: l.id,
      host: l.host ?? '',
      session: l.session,
      sessionName: l.sessionName,
      live: l.endedAt == null ? live : null,
      createdAt: l.createdAt,
      pending: l.pending,
      delivered: l.delivered,
      endedAt: l.endedAt,
      endReason: l.endReason,
    }
  }
  for (const l of [...(src.slack?.links ?? []), ...(src.slack?.ended ?? [])]) {
    const b = base('slack', l)
    const { known } = find(l.host, l.session)
    rows.push({
      ...b,
      place: l.dm ? `DM with ${l.dm.name}` : l.threadTs ? 'Thread' : 'Channel',
      title: null,
      href: l.permalink || null,
      task: l.task,
      mode: l.mode,
      until: l.until,
      keep: l.keep ?? null,
      sleepsAfter: l.sleepsAfter ?? null,
      state: stateOf(l, b.live, known, Boolean(l.waking)),
      wakingWhy: l.waking?.why ?? null,
      replies: l.replies,
      raw: l,
    })
  }
  for (const l of [...(src.github?.links ?? []), ...(src.github?.ended ?? [])]) {
    const b = base('github', l)
    const { known } = find(l.host, l.session)
    rows.push({
      ...b,
      bridge: l.bridge,
      place: `${l.repo}#${l.number}`,
      title: l.title,
      href: l.url,
      task: l.task,
      until: null,
      keep: l.keep ?? null,
      sleepsAfter: l.sleepsAfter ?? null,
      state: stateOf(l, b.live, known, l.waking && !b.live),
      wakingWhy: null,
      replies: null,
      raw: l,
    })
  }
  for (const l of [...(src.productive?.links ?? []), ...(src.productive?.ended ?? [])]) {
    const b = base('productive', l)
    const { known } = find(l.host, l.session)
    rows.push({
      ...b,
      bridge: l.bridge,
      place: `#${l.number ?? l.taskId}`,
      title: l.title,
      href: l.url,
      task: l.task,
      until: null,
      keep: l.keep ?? null,
      sleepsAfter: l.sleepsAfter ?? null,
      state: stateOf(l, b.live, known, l.waking && !b.live),
      wakingWhy: null,
      replies: null,
      raw: l,
    })
  }
  for (const l of [...(src.veranda?.links ?? []), ...(src.veranda?.ended ?? [])]) {
    const b = base('veranda', l)
    const { known } = find(l.host, l.session)
    rows.push({
      ...b,
      place: `Room ${l.room}`,
      title: l.title,
      href: l.url,
      task: l.note,
      until: l.until,
      keep: l.keep ?? null,
      sleepsAfter: l.sleepsAfter ?? null,
      state: stateOf(l, b.live, known, Boolean(l.waking)),
      wakingWhy: l.waking?.why ?? null,
      replies: l.replies,
      raw: l,
    })
  }
  return rows
}

const ORDER: Record<ConnectionState, number> = { waking: 0, awake: 1, asleep: 2, ended: 3 }

/** Waking first, then awake, asleep; newest activity first within each; ended last, newest first. */
export function sortRows(rows: ConnectionRow[]): ConnectionRow[] {
  const at = (r: ConnectionRow) => r.endedAt ?? (Number(r.live?.updated_at) || r.createdAt)
  return [...rows].sort((a, b) => ORDER[a.state] - ORDER[b.state] || at(b) - at(a) || b.createdAt - a.createdAt)
}

export function countStates(rows: ConnectionRow[]): Record<ConnectionState, number> {
  const c: Record<ConnectionState, number> = { awake: 0, waking: 0, asleep: 0, ended: 0 }
  for (const r of rows) c[r.state]++
  return c
}
