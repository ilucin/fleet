import { describe, expect, test } from 'vitest'

import type { GroupsResponse, Session, SessionGroup, SessionLane } from '@/api/types'
import {
  BOARD_ORDER_MAX,
  applyGroupEdit,
  memberId,
  reorderColumns,
  UNGROUPED_ID,
  type BoardColumn,
  boardColumns,
  boardOrder,
  effectiveGroupBy,
  effectiveGroups,
  gateLanes,
  groupByOptions,
  laneColumns,
  laneOf,
  lanesOf,
  listOrder,
  parseGroupBy,
  fallbackGroups,
  groupsStatusText,
  parseIdList,
  parseViewMode,
  regroupToast,
  repoOf,
  statusSummary,
  stickyColumns,
  withStackColumns,
} from './groups'

const s = (over: Partial<Session>): Session => ({ host: 'laptop', session_id: 'id', status: 'idle', ...over })
const g = (id: string, members: [string, string][], over: Partial<SessionGroup> = {}): SessionGroup => ({
  id,
  label: id,
  description: null,
  source: 'llm',
  members: members.map(([host, id]) => ({ host, id })),
  ...over,
})
const resp = (over: Partial<GroupsResponse>): GroupsResponse => ({
  enabled: true,
  host: 'laptop',
  intervalMinutes: 10,
  running: false,
  updatedAt: null,
  lastRun: null,
  groups: [],
  ...over,
})

describe('repoOf', () => {
  test('basename of the cwd', () => {
    expect(repoOf('~/Code/project')).toEqual({ id: 'repo:~/Code/project', label: 'project' })
    expect(repoOf('/srv/app/')).toEqual({ id: 'repo:/srv/app', label: 'app' })
  })
  test('worktrees group under their repo', () => {
    for (const cwd of ['~/Code/project/.worktrees/fix-a', '~/Code/project/worktrees/b/sub', '~/Code/project/.claude/worktrees/c'])
      expect(repoOf(cwd)?.id).toBe('repo:~/Code/project')
  })
  test('nothing for an empty cwd', () => {
    expect(repoOf(null)).toBeNull()
    expect(repoOf('  ')).toBeNull()
  })
})

test('fallbackGroups: one group per repo, across hosts', () => {
  const groups = fallbackGroups([
    s({ session_id: 'a', cwd: '~/Code/project' }),
    s({ session_id: 'b', host: 'workstation', cwd: '~/Code/project/.worktrees/x' }),
    s({ session_id: 'c', cwd: '~/Code/other' }),
    s({ session_id: 'd', cwd: null }),
  ])
  expect(groups.map((x) => [x.label, x.source, x.members.length])).toEqual([
    ['project', 'fallback', 2],
    ['other', 'fallback', 1],
  ])
})

test('effectiveGroups: server groups when enabled, else the fallback', () => {
  const sessions = [s({ session_id: 'a', cwd: '~/Code/project' })]
  expect(effectiveGroups(resp({ groups: [g('g1', [])] }), sessions)).toEqual({ groups: [g('g1', [])], fallback: false })
  expect(effectiveGroups(resp({ enabled: false }), sessions).fallback).toBe(true)
  expect(effectiveGroups(null, sessions).groups[0].label).toBe('project')
})

describe('boardColumns', () => {
  const sessions = [
    s({ session_id: 'a', status: 'idle', updated_at: 1 }),
    s({ session_id: 'b', status: 'busy', updated_at: 2 }),
    s({ session_id: 'c', status: 'waiting', updated_at: 3 }),
    s({ session_id: 'd', host: 'workstation', status: 'idle', updated_at: 5 }),
    s({ session_id: 'e', status: 'idle', updated_at: 4 }),
  ]

  test('joins, drops dead members and empty groups, puts the rest in Ungrouped (last)', () => {
    const cols = boardColumns(sessions, [
      g('quiet', [['laptop', 'a'], ['laptop', 'gone']]),
      g('empty', [['laptop', 'gone2']]),
      g('hot', [['laptop', 'b'], ['laptop', 'c'], ['workstation', 'd']]),
    ])
    expect(cols.map((c) => c.id)).toEqual(['hot', 'quiet', UNGROUPED_ID])
    expect(cols[0].sessions.map((x) => x.session_id)).toEqual(['c', 'd', 'b']) // waiting first, then recency
    expect(cols[0].summary).toEqual({ waiting: 1, busy: 1, idle: 1, unknown: 0 })
    expect(cols[2]).toMatchObject({ label: 'Ungrouped', ungrouped: true })
    expect(cols[2].sessions.map((x) => x.session_id)).toEqual(['e'])
  })

  test('a session claimed twice lands in the first group only', () => {
    const cols = boardColumns([sessions[0]], [g('one', [['laptop', 'a']]), g('two', [['laptop', 'a']])])
    expect(cols.map((c) => c.id)).toEqual(['one'])
  })

  test('members match by host too, and by pid when that is the id', () => {
    const cols = boardColumns(
      [s({ session_id: 'x', pid: 42 }), s({ session_id: 'y', host: 'workstation' })],
      [g('pid', [['laptop', '42']]), g('wrong-host', [['laptop', 'y']])],
    )
    expect(cols.map((c) => [c.id, c.sessions.map((x) => x.session_id)])).toEqual([
      ['pid', ['x']],
      [UNGROUPED_ID, ['y']],
    ])
  })

  test('ordering: waiting > busy > size > label', () => {
    const cols = boardColumns(
      [
        s({ session_id: 'a' }),
        s({ session_id: 'b' }),
        s({ session_id: 'c' }),
        s({ session_id: 'd', status: 'busy' }),
        s({ session_id: 'e', status: 'waiting' }),
        s({ session_id: 'f' }),
      ],
      [g('big', [['laptop', 'a'], ['laptop', 'b']]), g('busy', [['laptop', 'd']]), g('beta', [['laptop', 'c']]), g('alpha', [['laptop', 'f']]), g('wait', [['laptop', 'e']])],
    )
    expect(cols.map((c) => c.id)).toEqual(['wait', 'busy', 'big', 'alpha', 'beta'])
    expect(boardOrder(cols).map((x) => x.session_id)).toEqual(['e', 'd', 'a', 'b', 'f', 'c'])
  })

  test('filtered-out sessions simply do not appear', () => {
    expect(boardColumns([], [g('g', [['laptop', 'a']])])).toEqual([])
  })

  test('dormant members: dimmed cards after the live ones; a dormant-only group stays; live wins; claimed once', () => {
    const dormantOf = (m: { host: string; id: string; dormant?: boolean }) =>
      m.dormant || m.id.startsWith('z') ? { host: m.host, id: m.id, title: `T ${m.id}`, since: null } : null
    const cols = boardColumns(
      [sessions[0]],
      [
        g('mixed', [['laptop', 'a'], ['laptop', 'z1'], ['laptop', 'gone']]),
        g('asleep', [['laptop', 'z2'], ['laptop', 'z1']]),
        { ...g('flagged', []), members: [{ host: 'laptop', id: 'q', dormant: true }] },
        g('dead', [['laptop', 'gone']]),
      ],
      dormantOf,
    )
    expect(cols.map((c) => [c.id, c.sessions.map((x) => x.session_id), (c.dormant ?? []).map((d) => d.id)])).toEqual([
      ['mixed', ['a'], ['z1']],
      ['asleep', [], ['z2']],
      ['flagged', [], ['q']],
    ])
    expect(withStackColumns(cols, [sessions[0]]).map((c) => c.id)).toEqual(['mixed', 'asleep', 'flagged'])
  })
})

test('statusSummary counts unknown statuses as unknown', () => {
  expect(statusSummary([s({ status: 'weird' }), s({ status: 'busy' })])).toEqual({ waiting: 0, busy: 1, idle: 0, unknown: 1 })
})

describe('groupsStatusText', () => {
  const now = 1_000_000
  test('disabled / missing → fallback', () => {
    expect(groupsStatusText(null, now)).toBe('fallback: by repo')
    expect(groupsStatusText(resp({ enabled: false }), now)).toBe('fallback: by repo')
  })
  test('running, never run, ok, failed', () => {
    expect(groupsStatusText(resp({ running: true }), now)).toBe('grouping…')
    expect(groupsStatusText(resp({}), now)).toBe('not grouped yet')
    expect(groupsStatusText(resp({ lastRun: { at: now - 180_000, ms: 1, ok: true, mode: 'incremental', modelCalls: 1 } }), now)).toBe(
      'grouped 3m ago · 1 model call',
    )
    expect(groupsStatusText(resp({ lastRun: { at: now - 60_000, ms: 1, ok: true, mode: 'noop', modelCalls: 0 } }), now)).toBe(
      'grouped 1m ago · 0 model calls',
    )
    expect(groupsStatusText(resp({ lastRun: { at: now - 60_000, ms: 1, ok: true, mode: 'fallback' } }), now)).toBe('grouped 1m ago · fallback')
    expect(groupsStatusText(resp({ lastRun: { at: now - 120_000, ms: 1, ok: false, error: 'x' } }), now)).toBe('grouping failed 2m ago')
  })
})

test('regroupToast', () => {
  expect(regroupToast(resp({ lastRun: { at: 1, ms: 1, ok: false, error: 'claude missing' } }))).toBe('Grouping failed: claude missing')
  expect(regroupToast(resp({ groups: [g('a', [])], lastRun: { at: 1, ms: 1, ok: true, mode: 'noop', modelCalls: 0 } }))).toBe(
    'No changes · 1 group',
  )
  expect(
    regroupToast(resp({ groups: [g('a', []), g('b', [])], lastRun: { at: 1, ms: 1, ok: true, mode: 'incremental', modelCalls: 2, classified: 3 } })),
  ).toBe('Grouped 3 sessions into 2 groups · 2 model calls')
})

test('parseIdList / parseViewMode', () => {
  expect(parseIdList(['a', 1, 'b'])).toEqual(['a', 'b'])
  expect(parseIdList('nope')).toEqual([])
  expect(parseViewMode('board')).toBe('board')
  expect(parseViewMode('grid')).toBeUndefined()
})

describe('stickyColumns', () => {
  const col = (id: string, over: Partial<BoardColumn> = {}): BoardColumn => ({
    id,
    label: id,
    description: null,
    source: 'llm',
    ungrouped: id === UNGROUPED_ID,
    sessions: [],
    summary: { waiting: 0, busy: 0, idle: 0, unknown: 0 },
    ...over,
  })
  const ids = (cols: BoardColumn[]) => cols.map((c) => c.id)

  test('first run keeps the incoming order and remembers it (Ungrouped not remembered, always last)', () => {
    const r = stickyColumns([col('b'), col('a'), col(UNGROUPED_ID)], [])
    expect(ids(r.columns)).toEqual(['b', 'a', UNGROUPED_ID])
    expect(r.order).toEqual(['b', 'a'])
  })

  test('known columns keep their place when the incoming order changes; new ones are appended', () => {
    const r = stickyColumns([col(UNGROUPED_ID), col('new'), col('a'), col('b')], ['b', 'a'])
    expect(ids(r.columns)).toEqual(['b', 'a', 'new', UNGROUPED_ID])
    expect(r.order).toEqual(['b', 'a', 'new'])
  })

  test('a column that disappears keeps its slot for when it comes back', () => {
    const gone = stickyColumns([col('c'), col('a')], ['a', 'b', 'c'])
    expect(ids(gone.columns)).toEqual(['a', 'c'])
    expect(gone.order).toEqual(['a', 'b', 'c'])
    expect(ids(stickyColumns([col('c'), col('b'), col('a')], gone.order).columns)).toEqual(['a', 'b', 'c'])
  })

  test('a new stack column goes first; a remembered one keeps its slot', () => {
    const r = stickyColumns([col('a'), col('stack:st-1', { source: 'stack' }), col('b')], ['a', 'b'])
    expect(ids(r.columns)).toEqual(['stack:st-1', 'a', 'b'])
    expect(r.order).toEqual(['stack:st-1', 'a', 'b'])
    expect(ids(stickyColumns([col('stack:st-1', { source: 'stack' }), col('a'), col('b')], ['a', 'stack:st-1', 'b']).columns)).toEqual([
      'a',
      'stack:st-1',
      'b',
    ])
  })

  test('over the cap, absent ids are forgotten first', () => {
    const prev = Array.from({ length: BOARD_ORDER_MAX }, (_, i) => `old${i}`)
    const r = stickyColumns([col('old50'), col('new')], prev)
    expect(r.order).toHaveLength(BOARD_ORDER_MAX)
    expect(r.order).toContain('old50')
    expect(r.order).not.toContain('old0')
    expect(r.order.at(-1)).toBe('new')
  })
})

describe('applyGroupEdit', () => {
  const base = resp({ groups: [g('g-1', [['laptop', 'a'], ['laptop', 'b']]), g('g-2', [['workstation', 'c']], { label: 'Reviews' })] })

  test('rename changes only that label', () => {
    const r = applyGroupEdit(base, { op: 'rename', id: 'g-2', label: 'Code Reviews' })
    expect(r.groups.map((x) => x.label)).toEqual(['g-1', 'Code Reviews'])
    expect(base.groups[1].label).toBe('Reviews')
  })

  test('move into a group; an emptied group goes', () => {
    const r = applyGroupEdit(base, { op: 'move', host: 'workstation', session: 'c', to: 'g-1' })
    expect(r.groups.map((x) => [x.id, x.members.map((m) => m.id)])).toEqual([['g-1', ['a', 'b', 'c']]])
  })

  test('move to a new group, or to the one that already has that name', () => {
    const r = applyGroupEdit(base, { op: 'move', host: 'laptop', session: 'a', label: 'Spike' })
    expect(r.groups.at(-1)).toMatchObject({ id: 'pending:Spike', label: 'Spike', source: 'manual', members: [{ host: 'laptop', id: 'a' }] })
    const reused = applyGroupEdit(base, { op: 'move', host: 'laptop', session: 'a', label: 'reviews' })
    expect(reused.groups.find((x) => x.id === 'g-2')?.members.map((m) => m.id)).toEqual(['c', 'a'])
  })

  test('create adds an empty own group; delete removes it; an own group left empty stays', () => {
    const made = applyGroupEdit(base, { op: 'create', label: 'Spikes' })
    expect(made.groups.at(-1)).toMatchObject({ id: 'pending:Spikes', source: 'manual', members: [] })
    expect(applyGroupEdit(made, { op: 'delete', id: 'pending:Spikes' }).groups).toHaveLength(2)
    const own = resp({ groups: [g('m', [['laptop', 'a']], { source: 'manual' }), g('g-2', [])] })
    expect(applyGroupEdit(own, { op: 'move', host: 'laptop', session: 'a', to: 'g-2' }).groups.map((x) => x.id)).toEqual(['m', 'g-2'])
  })

  test('boardColumns shows an own group with no members as an empty column, not other empty ones', () => {
    const cols = boardColumns([s({ session_id: 'a' })], [g('own', [], { source: 'manual' }), g('llm', []), g('gone', [['laptop', 'x']], { source: 'manual' })])
    expect(cols.map((c) => [c.id, c.sessions.length])).toEqual([['own', 0], [UNGROUPED_ID, 1]])
  })

  test('memberId: the session id, else the pid', () => {
    expect(memberId(s({ session_id: 'x' }))).toBe('x')
    expect(memberId(s({ session_id: '', pid: 42 }))).toBe('42')
  })
})

test('reorderColumns', () => {
  expect(reorderColumns(['a', 'b', 'c'], 'c', 'a')).toEqual(['c', 'a', 'b'])
  expect(reorderColumns(['a', 'b', 'c'], 'a', null)).toEqual(['b', 'c', 'a'])
  expect(reorderColumns(['a', 'b', 'c'], 'a', UNGROUPED_ID)).toEqual(['b', 'c', 'a'])
  expect(reorderColumns(['a', 'b'], 'x', 'b')).toEqual(['a', 'x', 'b'])
  expect(reorderColumns(['a', 'b'], 'a', 'a')).toEqual(['a', 'b'])
})

describe('withStackColumns', () => {
  const st = (id: string, label = id) => ({ id, label })
  const sessions = [
    s({ session_id: 'a', cwd: '~/Code/project', stack: st('st-1', 'Login fix'), updated_at: 5 }),
    s({ session_id: 'b', cwd: '~/Code/project', stack: null, updated_at: 4 }),
    s({ session_id: 'c', cwd: '~/Code/other', stack: st('st-1', 'Login fix'), status: 'waiting', updated_at: 3 }),
    s({ session_id: 'd', cwd: '~/Code/other', stack: st('st-2'), updated_at: 2 }),
  ]
  const base = () => boardColumns(sessions, fallbackGroups(sessions))

  test('every stack is a column before the others; its members leave their groups; empty groups vanish', () => {
    const cols = withStackColumns(base(), sessions)
    expect(cols.map((c) => c.id)).toEqual(['stack:st-1', 'stack:st-2', 'repo:~/Code/project'])
    const first = cols[0]
    expect(first).toMatchObject({ label: 'Login fix', source: 'stack', ungrouped: false, stack: { id: 'st-1', host: 'laptop' } })
    // Waiting first inside the column, and the summary follows the members.
    expect(first.sessions.map((x) => x.session_id)).toEqual(['c', 'a'])
    expect(first.summary.waiting).toBe(1)
    const project = cols[2]
    expect(project.sessions.map((x) => x.session_id)).toEqual(['b'])
    expect(project.summary).toEqual(statusSummary(project.sessions))
  })

  test('no stacks (older servers, no `stack` on rows): the columns come back as they were', () => {
    const plain = sessions.map(({ stack: _stack, ...rest }) => rest as Session)
    const cols = boardColumns(plain, fallbackGroups(plain))
    expect(withStackColumns(cols, plain)).toBe(cols)
  })

  test('only stacks with a shown member get a column (filters apply)', () => {
    const shown = sessions.filter((x) => x.session_id !== 'd')
    const cols = withStackColumns(boardColumns(shown, fallbackGroups(sessions)), shown)
    expect(cols.map((c) => c.id)).toEqual(['stack:st-1', 'repo:~/Code/project'])
  })

  test('the same stack id on two hosts stays two columns', () => {
    const two = [s({ session_id: 'a', stack: st('st-1') }), s({ session_id: 'b', host: 'workstation', stack: st('st-1') })]
    const cols = withStackColumns(boardColumns(two, []), two)
    expect(cols.map((c) => c.id)).toEqual(['stack:st-1', 'stack:workstation/st-1'])
    expect(boardOrder(cols).map((x) => x.session_id)).toEqual(['a', 'b'])
    // The same stack homed on the laptop, one member running on the workstation: one column.
    const home = { id: 'st-1', label: 'Login fix', host: 'laptop' }
    const shared = [s({ session_id: 'a', stack: home, updated_at: 2 }), s({ session_id: 'b', host: 'workstation', stack: home, updated_at: 1 })]
    const one = withStackColumns(boardColumns(shared, []), shared)
    expect(one.map((c) => c.id)).toEqual(['stack:st-1'])
    expect(one[0].stack).toEqual({ id: 'st-1', host: 'laptop' })
    expect(one[0].sessions.map((x) => x.session_id)).toEqual(['a', 'b'])
  })
})

// --- lanes ---------------------------------------------------------------------

const lane = (id: string, members: [string, string, string?][], over: Partial<SessionLane> = {}): SessionLane => ({
  id,
  label: id,
  description: null,
  default: false,
  members: members.map(([host, id, source]) => ({ host, id, source: source ?? 'llm' })),
  ...over,
})
const keysOf = (ss: Session[]) => ss.map((x) => `${x.host}/${x.session_id}`)

describe('lanesOf / laneOf', () => {
  test('absent or malformed lanes are off', () => {
    expect(lanesOf(null)).toEqual([])
    expect(lanesOf(resp({}))).toEqual([])
    expect(lanesOf(resp({ lanes: 'x' as unknown as SessionLane[] }))).toEqual([])
  })
  test('the lane a session is in, by session id or pid, with its source', () => {
    const lanes = [lane('mine', [['laptop', 'a']]), lane('review', [['laptop', '42', 'manual']])]
    expect(laneOf(lanes, s({ session_id: 'a' }))?.lane.id).toBe('mine')
    expect(laneOf(lanes, s({ session_id: 'b', pid: 42 }))).toMatchObject({ lane: { id: 'review' }, source: 'manual' })
    expect(laneOf(lanes, s({ session_id: 'c' }))).toBeNull()
  })
})

describe('laneColumns', () => {
  test('one column per lane in config order (empty ones too), Unsorted last only when needed', () => {
    const lanes = [lane('mine', [['laptop', 'a']]), lane('review', [['laptop', 'b']]), lane('later', [])]
    const cols = laneColumns([s({ session_id: 'b' }), s({ session_id: 'a' })], lanes)
    expect(cols.map((c) => c.id)).toEqual(['lane:mine', 'lane:review', 'lane:later'])
    expect(cols.map((c) => c.lane)).toEqual(['mine', 'review', 'later'])
    expect(cols[2].sessions).toEqual([])
    const withUnsorted = laneColumns([s({ session_id: 'a' }), s({ session_id: 'z' })], lanes)
    expect(withUnsorted.at(-1)).toMatchObject({ id: UNGROUPED_ID, label: 'Unsorted', ungrouped: true })
    expect(keysOf(withUnsorted.at(-1)!.sessions)).toEqual(['laptop/z'])
  })
  test('lanes stay in config order whatever their activity or size; empty lanes keep their place', () => {
    const lanes = [lane('quiet', []), lane('mine', [['laptop', 'a']]), lane('busy', [['laptop', 'w'], ['laptop', 'x'], ['laptop', 'y']])]
    const sessions = [
      s({ session_id: 'w', status: 'waiting', updated_at: 99 }),
      s({ session_id: 'x', status: 'busy', updated_at: 98 }),
      s({ session_id: 'y', updated_at: 97 }),
      s({ session_id: 'a', updated_at: 1 }),
    ]
    const order = (cols: { id: string }[]) => cols.map((c) => c.id)
    expect(order(laneColumns(sessions, lanes))).toEqual(['lane:quiet', 'lane:mine', 'lane:busy'])
    // Activity changes do not move a lane.
    const later = sessions.map((x) => (x.session_id === 'a' ? { ...x, status: 'waiting' as const, updated_at: 200 } : x))
    expect(order(laneColumns(later, lanes))).toEqual(['lane:quiet', 'lane:mine', 'lane:busy'])
    // The grouped list leaves empty lanes out; the rest keep their relative order.
    expect(order(laneColumns(later, lanes).filter((c) => c.sessions.length))).toEqual(['lane:mine', 'lane:busy'])
  })
  test('waiting first, then most recent', () => {
    const lanes = [lane('mine', [['laptop', 'old'], ['laptop', 'new'], ['laptop', 'wait']])]
    const cols = laneColumns(
      [s({ session_id: 'old', updated_at: 1 }), s({ session_id: 'new', updated_at: 5 }), s({ session_id: 'wait', status: 'waiting', updated_at: 0 })],
      lanes,
    )
    expect(keysOf(cols[0].sessions)).toEqual(['laptop/wait', 'laptop/new', 'laptop/old'])
  })
  test('pinned keys: members with source manual', () => {
    const cols = laneColumns([s({ session_id: 'a' }), s({ session_id: 'b' })], [lane('mine', [['laptop', 'a', 'manual'], ['laptop', 'b', 'rule']])])
    expect([...cols[0].pinned!]).toEqual(['laptop/a'])
  })

  const st = (id: string, lead?: string) => ({ id, label: `Stack ${id}`, lead: lead ?? null })
  test("a stack stays whole, in its lead's lane, as one block with the lead first", () => {
    const lanes = [lane('mine', [['laptop', 'lead']]), lane('review', [['laptop', 'w1'], ['laptop', 'w2']])]
    const sessions = [
      s({ session_id: 'w1', stack: st('S', 'lead'), updated_at: 9 }),
      s({ session_id: 'w2', stack: st('S', 'lead'), updated_at: 8 }),
      s({ session_id: 'lead', stack: st('S', 'lead'), updated_at: 1 }),
    ]
    const cols = laneColumns(sessions, lanes)
    expect(cols[1].sessions).toEqual([])
    expect(cols[0].blocks).toHaveLength(1)
    const b = cols[0].blocks![0]
    expect(b).toMatchObject({ kind: 'stack', key: 'laptop/S', stack: { id: 'S', host: 'laptop' }, label: 'Stack S' })
    expect(keysOf(cols[0].sessions)).toEqual(['laptop/lead', 'laptop/w1', 'laptop/w2'])
  })
  test('no placed lead: the lane most members are in; a tie goes to the first member', () => {
    const lanes = [lane('mine', [['laptop', 'a']]), lane('review', [['laptop', 'b'], ['laptop', 'c']])]
    const many = laneColumns([s({ session_id: 'a', stack: st('S') }), s({ session_id: 'b', stack: st('S') }), s({ session_id: 'c', stack: st('S') })], lanes)
    expect(keysOf(many[1].sessions).sort()).toEqual(['laptop/a', 'laptop/b', 'laptop/c'])
    const tie = laneColumns([s({ session_id: 'b', stack: st('S') }), s({ session_id: 'a', stack: st('S') })], lanes)
    expect(keysOf(tie[1].sessions).sort()).toEqual(['laptop/a', 'laptop/b'])
    expect(tie[0].sessions).toEqual([])
  })
  test('a stack no lane claims goes to Unsorted; a lone shown member is a plain card', () => {
    const cols = laneColumns([s({ session_id: 'x', stack: st('S') }), s({ session_id: 'y', stack: st('S') }), s({ session_id: 'solo', stack: st('T') })], [lane('mine', [['laptop', 'solo']])])
    expect(cols[0].blocks).toEqual([{ kind: 'session', session: expect.objectContaining({ session_id: 'solo' }) }])
    expect(cols[1]).toMatchObject({ ungrouped: true })
    expect(cols[1].blocks?.[0]).toMatchObject({ kind: 'stack', key: 'laptop/S' })
  })
  test('a stack ranks by its most urgent member', () => {
    const lanes = [lane('mine', [['laptop', 'solo'], ['laptop', 'x'], ['laptop', 'y']])]
    const cols = laneColumns(
      [s({ session_id: 'solo', updated_at: 5 }), s({ session_id: 'x', stack: st('S'), updated_at: 1 }), s({ session_id: 'y', stack: st('S'), status: 'waiting', updated_at: 0 })],
      lanes,
    )
    expect(cols[0].blocks!.map((b) => b.kind)).toEqual(['stack', 'session'])
  })
})

describe('applyGroupEdit: lane', () => {
  const base = resp({ lanes: [lane('mine', [['laptop', 'a', 'llm']]), lane('review', [['laptop', 'b', 'rule']])] })
  test('a lane id moves the member there, pinned', () => {
    const r = applyGroupEdit(base, { op: 'lane', host: 'laptop', session: 'a', lane: 'review' })
    expect(r.lanes![0].members).toEqual([])
    expect(r.lanes![1].members).toEqual([
      { host: 'laptop', id: 'b', source: 'rule' },
      { host: 'laptop', id: 'a', source: 'manual' },
    ])
  })
  test('a session in no lane yet is added', () => {
    const r = applyGroupEdit(base, { op: 'lane', host: 'laptop', session: 'new', lane: 'mine' })
    expect(r.lanes![0].members.at(-1)).toEqual({ host: 'laptop', id: 'new', source: 'manual' })
  })
  test('null keeps its lane, back to auto', () => {
    const pinned = applyGroupEdit(base, { op: 'lane', host: 'laptop', session: 'a', lane: 'review' })
    const r = applyGroupEdit(pinned, { op: 'lane', host: 'laptop', session: 'a', lane: null })
    expect(r.lanes![1].members.at(-1)).toEqual({ host: 'laptop', id: 'a', source: 'llm' })
  })
  test('unknown lane or lanes off: unchanged', () => {
    expect(applyGroupEdit(base, { op: 'lane', host: 'laptop', session: 'a', lane: 'nope' })).toBe(base)
    const off = resp({})
    expect(applyGroupEdit(off, { op: 'lane', host: 'laptop', session: 'a', lane: 'mine' })).toBe(off)
  })
})

describe('group by', () => {
  test('parseGroupBy: per view', () => {
    expect(parseGroupBy('list', 'none')).toBe('none')
    expect(parseGroupBy('list', 'lane')).toBe('lane')
    expect(parseGroupBy('board', 'topic')).toBe('topic')
    expect(parseGroupBy('board', 'none')).toBeUndefined()
    expect(parseGroupBy('list', 'repo')).toBeUndefined()
  })
  test('groupByOptions: lane only while lanes exist', () => {
    expect(groupByOptions('list', false)).toEqual(['none', 'topic'])
    expect(groupByOptions('list', true)).toEqual(['none', 'topic', 'lane'])
    expect(groupByOptions('board', false)).toEqual(['topic'])
    expect(groupByOptions('board', true)).toEqual(['topic', 'lane'])
  })
  test('effectiveGroupBy: a stored lane without lanes falls back to the view default', () => {
    expect(effectiveGroupBy('list', 'lane', false)).toBe('none')
    expect(effectiveGroupBy('board', 'lane', false)).toBe('topic')
    expect(effectiveGroupBy('board', 'lane', true)).toBe('lane')
    expect(effectiveGroupBy('list', 'topic', false)).toBe('topic')
    expect(effectiveGroupBy('board', 'none', true)).toBe('topic')
  })
  test('gateLanes: the Lanes feature off (here or on the grouping host) drops the lanes, so Group by offers no Lane', () => {
    const resp = { enabled: true, host: 'laptop', intervalMinutes: 10, running: false, updatedAt: 1, lastRun: null, groups: [], lanes: [lane('mine', [['laptop', 'a']])] } as GroupsResponse
    expect(gateLanes(resp, true)).toBe(resp)
    expect(lanesOf(gateLanes(resp, false))).toEqual([])
    expect(lanesOf(gateLanes({ ...resp, lanesEnabled: false }, true))).toEqual([])
    expect(gateLanes(null, false)).toBeNull()
    const off = lanesOf(gateLanes(resp, false)).length > 0
    expect(groupByOptions('board', off)).toEqual(['topic'])
    expect(effectiveGroupBy('board', 'lane', off)).toBe('topic')
    expect(effectiveGroupBy('list', 'lane', off)).toBe('none')
  })
  test('listOrder: collapsed sections are skipped', () => {
    const cols = laneColumns([s({ session_id: 'a' }), s({ session_id: 'b' })], [lane('mine', [['laptop', 'a']]), lane('review', [['laptop', 'b']])])
    expect(keysOf(listOrder(cols, []))).toEqual(['laptop/a', 'laptop/b'])
    expect(keysOf(listOrder(cols, ['lane:mine']))).toEqual(['laptop/b'])
  })
})
