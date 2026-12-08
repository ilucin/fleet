import { expect, test } from 'vitest'

import type { InboxItem, InboxPlan } from '@/api/types'
import {
  closedByLabel,
  effortLabel,
  horizonCounts,
  itemTarget,
  itemsIn,
  minutesLabel,
  planBar,
  planRows,
  planSummary,
  proposals,
  reorder,
  sessionChip,
  sourceChips,
  sourceLines,
  stewardLine,
} from './inbox'

const item = (over: Partial<InboxItem>): InboxItem => ({
  id: 1,
  state: 'open',
  title: 'Fix it',
  why: null,
  horizon: 'today',
  rank: 0,
  effort: 'medium',
  minutes: 30,
  due: null,
  confidence: null,
  evidence: [],
  session: null,
  waiting: false,
  createdAt: 1,
  updatedAt: 1,
  closedAt: null,
  closedBy: null,
  closeNote: null,
  mergedInto: null,
  ...over,
})

const ev = (over: Partial<InboxItem['evidence'][number]>): InboxItem['evidence'][number] => ({
  ref: 'x',
  source: 'github',
  title: null,
  url: null,
  href: null,
  from: null,
  at: null,
  live: null,
  ...over,
})

test('§inbox.screen-list: a horizon lists its open items by rank, with counts per tab', () => {
  const items = [
    item({ id: 1, rank: 2 }),
    item({ id: 2, rank: 0 }),
    item({ id: 3, horizon: 'week', rank: 0 }),
    item({ id: 4, state: 'proposed', rank: 1 }),
  ]
  expect(itemsIn(items, 'today').map((i) => i.id)).toEqual([2, 1])
  expect(horizonCounts(items)).toEqual({ today: 2, tomorrow: 0, week: 1, later: 0 })
})

test('§inbox.screen-list: dropping a row before another reorders the horizon at once', () => {
  const items = [item({ id: 1, rank: 0 }), item({ id: 2, rank: 1 }), item({ id: 3, rank: 2 })]
  expect(itemsIn(reorder(items, 3, 'today', 1), 'today').map((i) => i.id)).toEqual([3, 1, 2])
  expect(itemsIn(reorder(items, 1, 'today', null), 'today').map((i) => i.id)).toEqual([2, 3, 1])
  const moved = reorder(items, 2, 'tomorrow', null)
  expect(itemsIn(moved, 'today').map((i) => i.id)).toEqual([1, 3])
  expect(itemsIn(moved, 'tomorrow').map((i) => i.id)).toEqual([2])
})

test('§inbox.screen-list: row labels — effort with minutes, one chip per source, session state', () => {
  expect(effortLabel({ effort: 'quick', minutes: 10 })).toBe('quick · 10m')
  expect(minutesLabel(90)).toBe('1h 30m')
  expect(minutesLabel(120)).toBe('2h')
  expect(sourceChips(item({ evidence: [ev({ source: 'slack' }), ev({ source: 'github' }), ev({ source: 'slack' })] })).map((c) => c.label)).toEqual(['Slack', 'GitHub'])
  expect(sessionChip(item({}))).toBeNull()
  const session = { host: 'workstation', tmuxSession: 'fw-1', id: 'abc', at: 1 }
  expect(sessionChip(item({ session }))).toBe('session running')
  expect(sessionChip(item({ session, waiting: true }))).toBe('session waits')
})

test('§inbox.screen-list: a row opens its first evidence url, else its session chat', () => {
  expect(itemTarget(item({ evidence: [ev({ title: 'x' }), ev({ url: 'https://github.com/a/b/pull/1' })] }))).toEqual({ href: 'https://github.com/a/b/pull/1', external: true })
  expect(itemTarget(item({ session: { host: 'workstation', tmuxSession: 't', id: 'abc', at: 1 } }))).toEqual({ href: '#/s/workstation/abc', external: false })
  expect(itemTarget(item({}))).toBeNull()
})

test('§inbox.screen-proposals: proposed items, newest first', () => {
  const items = [item({ id: 1, state: 'proposed', createdAt: 5 }), item({ id: 2, state: 'proposed', createdAt: 9 }), item({ id: 3 })]
  expect(proposals(items).map((i) => i.id)).toEqual([2, 1])
})

test('§inbox.screen-closed: who closed it', () => {
  expect(closedByLabel('rule')).toBe('by rule')
  expect(closedByLabel('steward')).toBe('by the steward')
  expect(closedByLabel('user')).toBe('by you')
  expect(closedByLabel('session')).toBe('by its session')
})

const H = 3600_000
const T = new Date(2026, 11, 8, 0, 0).getTime()
const plan: InboxPlan = {
  date: '2026-12-08',
  from: T + 9 * H,
  to: T + 18 * H,
  blocks: [
    { kind: 'item', start: T + 9 * H, end: T + 9.25 * H, title: 'A', id: 1 },
    { kind: 'event', start: T + 10 * H, end: T + 10.25 * H, title: 'Standup' },
    { kind: 'event', start: T + 11.5 * H, end: T + 12.5 * H, title: 'Lunch' },
    { kind: 'item', start: T + 12.5 * H, end: T + 14 * H, title: 'B', id: 2 },
  ],
  overflow: [3],
  workMinutes: 585,
  freeMinutes: 465,
  calendarAt: 1,
}

test('§inbox.screen-plan: the summary, what does not fit, and free gaps of 10 minutes or more', () => {
  const s = planSummary(plan, [item({ id: 3, minutes: 480 })])
  expect(s.work).toBe('9h 45m of work · 7h 45m free besides meetings')
  expect(s.fit).toBe("1 don't fit (8h)")
  expect(planSummary({ ...plan, overflow: [] }, []).fit).toBe('everything fits')
  const rows = planRows(plan)
  expect(rows.map((r) => (r.kind === 'free' ? `free ${r.minutes}` : r.title))).toEqual(['A', 'free 45', 'Standup', 'free 75', 'Lunch', 'B'])
  const bar = planBar(plan)
  expect(bar.meetings).toBeCloseTo(75 / 540)
  expect(bar.planned).toBeCloseTo(105 / 540)
})

test('§inbox.screen: a status line per source and the steward state', () => {
  const lines = sourceLines({ github: { at: 1000, ok: true, error: null, count: 1 }, slack: { at: null, ok: false, error: 'token revoked', count: 0 } }, 61_000)
  expect(lines.map((l) => [l.label, l.text, l.warn])).toEqual([
    ['GitHub', '1m ago', false],
    ['Slack', 'token revoked', true],
  ])
  const st = { state: 'failed', host: 'w', tmuxSession: null, sessionId: null, model: 'opus', lastDigestAt: null, pending: 0, reply: null, error: 'no claude' } as const
  expect(stewardLine(st)).toEqual({ text: 'Steward failed — no claude', warn: true })
  expect(stewardLine({ ...st, state: 'running', error: null, pending: 2 })).toEqual({ text: 'Steward running · 2 pending', warn: false })
})
