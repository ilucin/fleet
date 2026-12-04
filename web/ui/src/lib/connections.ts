import type { ConnectionKind } from '@/lib/sessions'

/** The connection kinds in the order Details → Connections shows them. */
export const CONNECTION_KINDS: readonly ConnectionKind[] = ['slack', 'github', 'productive', 'veranda']

export const CONNECTION_LABEL: Record<ConnectionKind, string> = { slack: 'Slack', github: 'GitHub', productive: 'Productive', veranda: 'Veranda' }

/** As the bridges check them (web/lib/github.mjs `parsePrUrl`, productive.mjs `parseTaskRef`, veranda.mjs `validRoom`). */
const PR_URL_RE = /^https?:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+(?:[/?#].*)?$/
const PR_SHORT_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#\d+$/
const TASK_URL_RE = /^https?:\/\/app\.productive\.io\/[^/]+\/(?:[^/]+\/)*tasks?\/\d+(?:[/?#].*)?$/
const SLACK_URL_RE = /^https?:\/\/[a-z0-9-]+\.slack\.com\//i
export const ROOM_RE = /^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/

/**
 * What a pasted link points at, among the kinds this session can be connected to: a Slack thread or
 * channel (or `@person`, a DM), a GitHub pull request, a Productive task, or a Veranda room name.
 * Null when it is none of them (or that kind is not available here).
 */
export function detectConnectionKind(input: string, available: readonly ConnectionKind[]): ConnectionKind | null {
  const s = input.trim()
  if (!s) return null
  const kind: ConnectionKind | null =
    PR_URL_RE.test(s) || PR_SHORT_RE.test(s)
      ? 'github'
      : TASK_URL_RE.test(s)
        ? 'productive'
        : SLACK_URL_RE.test(s) || /^@\S/.test(s)
          ? 'slack'
          : ROOM_RE.test(s)
            ? 'veranda'
            : null
  return kind && available.includes(kind) ? kind : null
}

/**
 * "Sleep after idle" for every connection (the bridges' `keep`): `default` follows
 * `connections.keep` (Connections → Settings), `never` never sleeps, else a duration.
 * Asleep is not disconnected: the next event on the connection wakes the session.
 */
export const KEEP_OPTIONS: { label: string; value: string }[] = [
  { label: 'Default', value: 'default' },
  { label: '15m', value: '15m' },
  { label: '30m', value: '30m' },
  { label: '1h', value: '60m' },
  { label: '4h', value: '240m' },
  { label: '1d', value: '1440m' },
  { label: 'Never', value: 'never' },
]

/** The settings' choices for `connections.keep` (minutes; 0 = never). */
export const DEFAULT_KEEP_OPTIONS: { label: string; minutes: number }[] = [
  { label: '15m', minutes: 15 },
  { label: '30m', minutes: 30 },
  { label: '1h', minutes: 60 },
  { label: '2h', minutes: 120 },
  { label: '4h', minutes: 240 },
  { label: '1d', minutes: 1440 },
  { label: 'Never', minutes: 0 },
]

/** A link's own `keep` (null: the default, 0: never, minutes) → the option value it matches, or minutes as a duration. */
export function keepValue(keep: number | null | undefined): string {
  if (keep == null) return 'default'
  if (keep === 0) return 'never'
  return `${keep}m`
}

/** Minutes → `45m`, `2h`, `1d`, `1d 6h`. */
export function minutesLabel(m: number): string {
  if (m % 1440 === 0) return `${m / 1440}d`
  if (m >= 1440) return `${Math.floor(m / 1440)}d ${Math.round((m % 1440) / 60)}h`
  if (m % 60 === 0) return `${m / 60}h`
  return `${m}m`
}

/** What applies now (`sleepsAfter`: minutes, null = never). */
export function keepLabel(sleepsAfter: number | null | undefined): string {
  if (sleepsAfter == null) return 'never sleeps'
  return `sleeps after ${minutesLabel(sleepsAfter)} idle`
}
