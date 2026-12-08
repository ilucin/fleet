// Pure helpers for the inbox screen (no React, no DOM) — unit-tested in inbox.test.ts.
import type { InboxActor, InboxEvidenceSource, InboxHorizon, InboxItem, InboxPlan, InboxResponse, InboxSource, InboxSteward } from '@/api/types'
import { relTime } from '@/lib/format'

export const HORIZONS: { id: InboxHorizon; title: string }[] = [
  { id: 'today', title: 'Today' },
  { id: 'tomorrow', title: 'Tomorrow' },
  { id: 'week', title: 'This week' },
  { id: 'later', title: 'Later' },
]

/** The open items of one horizon, in rank order. */
export function itemsIn(items: InboxItem[], horizon: InboxHorizon): InboxItem[] {
  return items.filter((i) => i.state === 'open' && i.horizon === horizon).sort((a, b) => a.rank - b.rank)
}

/** The count of open items per horizon. */
export function horizonCounts(items: InboxItem[]): Record<InboxHorizon, number> {
  const out: Record<InboxHorizon, number> = { today: 0, tomorrow: 0, week: 0, later: 0 }
  for (const i of items) if (i.state === 'open') out[i.horizon] += 1
  return out
}

/** The proposed items, newest first. */
export function proposals(items: InboxItem[]): InboxItem[] {
  return items.filter((i) => i.state === 'proposed').sort((a, b) => b.createdAt - a.createdAt)
}

/**
 * The list after dropping item `id` just before item `before` (null: last) in `horizon`: the
 * horizon's items get ranks 0, 1, 2… in their new order. For the optimistic reorder; the server's
 * answer settles it.
 */
export function reorder(items: InboxItem[], id: number, horizon: InboxHorizon, before: number | null): InboxItem[] {
  const moving = items.find((i) => i.id === id)
  if (!moving || id === before) return items
  const rest = itemsIn(items, horizon).filter((i) => i.id !== id)
  const at = before == null ? rest.length : rest.findIndex((i) => i.id === before)
  const order = [...rest]
  order.splice(at < 0 ? rest.length : at, 0, { ...moving, horizon })
  const rank = new Map(order.map((i, n) => [i.id, n]))
  return items.map((i) => (rank.has(i.id) ? { ...(i.id === id ? { ...i, horizon } : i), rank: rank.get(i.id)! } : i))
}

/** "10m", "1h", "1h 30m". */
export function minutesLabel(m: number): string {
  const h = Math.floor(m / 60)
  const r = Math.round(m % 60)
  if (!h) return `${r}m`
  return r ? `${h}h ${r}m` : `${h}h`
}

/** "quick · 10m". */
export function effortLabel(item: Pick<InboxItem, 'effort' | 'minutes'>): string {
  return `${item.effort} · ${minutesLabel(item.minutes)}`
}

export const EVIDENCE_LABELS: Record<InboxEvidenceSource, string> = {
  github: 'GitHub',
  productive: 'Productive',
  session: 'Session',
  slack: 'Slack',
  email: 'Mail',
  calendar: 'Calendar',
  meeting: 'Meeting',
  user: 'You',
}

/** One chip per evidence source, in the order they first appear. */
export function sourceChips(item: Pick<InboxItem, 'evidence'>): { source: InboxEvidenceSource; label: string }[] {
  const seen = new Set<InboxEvidenceSource>()
  const out: { source: InboxEvidenceSource; label: string }[] = []
  for (const e of item.evidence) {
    if (seen.has(e.source)) continue
    seen.add(e.source)
    out.push({ source: e.source, label: EVIDENCE_LABELS[e.source] ?? e.source })
  }
  return out
}

/** Where a row goes: the url of its first evidence with one (new tab), else an in-app link, else its session's chat. */
export function itemTarget(item: Pick<InboxItem, 'evidence' | 'session'>): { href: string; external: boolean } | null {
  const withUrl = item.evidence.find((e) => e.url)
  if (withUrl?.url) return { href: withUrl.url, external: true }
  const inApp = item.evidence.find((e) => e.href)
  if (inApp?.href) return { href: inApp.href, external: false }
  if (item.session?.id) return { href: `#/s/${encodeURIComponent(item.session.host)}/${encodeURIComponent(item.session.id)}`, external: false }
  return null
}

/** `session waits` / `session running` / null. */
export function sessionChip(item: Pick<InboxItem, 'session' | 'waiting'>): string | null {
  if (!item.session) return null
  return item.waiting ? 'session waits' : 'session running'
}

const CLOSED_BY: Record<InboxActor, string> = { rule: 'by rule', steward: 'by the steward', user: 'by you', session: 'by its session' }

export function closedByLabel(actor: InboxActor | null): string {
  return actor ? CLOSED_BY[actor] : ''
}

/** "4h 10m of work · 5h 30m free besides meetings" and "2 don't fit (1h 20m)" / "everything fits". */
export function planSummary(plan: InboxPlan, items: InboxItem[]): { work: string; fit: string; overflow: boolean } {
  const over = plan.overflow.reduce((sum, id) => sum + (items.find((i) => i.id === id)?.minutes ?? 0), 0)
  return {
    work: `${minutesLabel(plan.workMinutes)} of work · ${minutesLabel(plan.freeMinutes)} free besides meetings`,
    fit: plan.overflow.length ? `${plan.overflow.length} don't fit (${minutesLabel(over)})` : 'everything fits',
    overflow: plan.overflow.length > 0,
  }
}

/** Shares (0–1) of the working hours taken by meetings and by planned items, for the bar. */
export function planBar(plan: InboxPlan): { meetings: number; planned: number } {
  const span = plan.to - plan.from
  if (span <= 0) return { meetings: 0, planned: 0 }
  const clip = (b: { start: number; end: number }) => Math.max(0, Math.min(b.end, plan.to) - Math.max(b.start, plan.from))
  const sum = (kind: 'event' | 'item') => plan.blocks.filter((b) => b.kind === kind).reduce((s, b) => s + clip(b), 0)
  return { meetings: sum('event') / span, planned: sum('item') / span }
}

export type PlanRow = { kind: 'event' | 'item'; start: number; end: number; title: string; id?: number } | { kind: 'free'; start: number; minutes: number }

/** The blocks by start, with `free <minutes>` rows for gaps of 10 minutes or more between them. */
export function planRows(plan: InboxPlan): PlanRow[] {
  const blocks = [...plan.blocks].sort((a, b) => a.start - b.start)
  const out: PlanRow[] = []
  let prevEnd: number | null = null
  for (const b of blocks) {
    if (prevEnd != null && b.start - prevEnd >= 10 * 60_000) out.push({ kind: 'free', start: prevEnd, minutes: Math.round((b.start - prevEnd) / 60_000) })
    out.push(b)
    prevEnd = prevEnd == null ? b.end : Math.max(prevEnd, b.end)
  }
  return out
}

/** "09:05", local time. */
export function hhmm(ms: number): string {
  const d = new Date(ms)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

const SOURCE_LABELS: Record<string, string> = { github: 'GitHub', productive: 'Productive', sessions: 'Sessions', slack: 'Slack' }

export interface SourceLine {
  key: string
  label: string
  text: string
  warn: boolean
}

/** One short status per source: "GitHub 2m ago", "Productive — error". */
export function sourceLines(sources: InboxResponse['sources'] | undefined, now = Date.now()): SourceLine[] {
  if (!sources) return []
  return (Object.entries(sources) as [string, InboxSource | undefined][])
    .filter((e): e is [string, InboxSource] => e[1] != null)
    .map(([key, s]) => {
      const label = SOURCE_LABELS[key] ?? key
      if (!s.ok || s.error) return { key, label, text: s.error || 'failed', warn: true }
      return { key, label, text: s.at ? `${relTime(s.at, now)} ago` : 'not read yet', warn: false }
    })
}

/** The steward's state for the status line: "Steward running", "Steward failed — <error>". */
export function stewardLine(steward: InboxSteward | null | undefined): { text: string; warn: boolean } | null {
  if (!steward) return null
  if (steward.state === 'failed') return { text: `Steward failed${steward.error ? ` — ${steward.error}` : ''}`, warn: true }
  return { text: `Steward ${steward.state}${steward.pending ? ` · ${steward.pending} pending` : ''}`, warn: false }
}

/** "Tuesday, 8 December" for the title line. */
export function dayLabel(now: number): string {
  return new Date(now).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' })
}

export const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const
