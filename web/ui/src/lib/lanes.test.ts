import { describe, expect, it } from 'vitest'

import type { LaneConfig } from '@/api/types'
import {
  draftErrors,
  draftFromLanes,
  emptyLane,
  emptyRule,
  errorsUnder,
  laneIdFor,
  lanesFromDraft,
  moveItem,
  removeLane,
  sameLanes,
  serverErrors,
  setDefault,
} from './lanes'

// Three lanes as a real config has them: rules on cwd / name, one on PRs, the default last.
const THREE: LaneConfig[] = [
  { id: 'fleet', label: 'Fleet', description: 'Developing Fleet itself.', default: false, rules: [{ cwd: '/Code/fleet' }, { name: 'fleet' }] },
  { id: 'review', label: 'Reviewing', description: "Reviewing other people's pull requests.", default: false, rules: [{ pr: 'others' }] },
  { id: 'work', label: 'Work', description: 'Work for the employer.', default: true, rules: [] },
]

describe('lanes editor', () => {
  it('loads and saves the configured lanes unchanged', () => {
    const d = draftFromLanes(THREE)
    expect(d.map((l) => [l.id, l.isDefault, l.rules.length])).toEqual([
      ['fleet', false, 2],
      ['review', false, 1],
      ['work', true, 0],
    ])
    expect(lanesFromDraft(d)).toEqual([
      { id: 'fleet', label: 'Fleet', description: 'Developing Fleet itself.', rules: [{ cwd: '/Code/fleet' }, { name: 'fleet' }] },
      { id: 'review', label: 'Reviewing', description: "Reviewing other people's pull requests.", rules: [{ pr: 'others' }] },
      { id: 'work', label: 'Work', description: 'Work for the employer.', default: true },
    ])
    expect(sameLanes(lanesFromDraft(d), THREE)).toBe(true)
    expect(draftErrors(d)).toEqual({})
  })

  it('a rule with several conditions stays one rule', () => {
    const d = draftFromLanes([{ id: 'a', label: 'A', rules: [{ pr: 'mine', cwd: '/Code/app' }] }])
    expect(d[0].rules[0].conds).toEqual([
      { field: 'pr', value: 'mine' },
      { field: 'cwd', value: '/Code/app' },
    ])
    expect(lanesFromDraft(d)[0].rules).toEqual([{ pr: 'mine', cwd: '/Code/app' }])
  })

  it('ids come from the label for new lanes and stay for existing ones', () => {
    expect(laneIdFor('My work', new Set())).toBe('my-work')
    expect(laneIdFor('Čišćenje & Đaci!', new Set())).toBe('ciscenje-daci')
    expect(laneIdFor('???', new Set())).toBe('lane')
    expect(laneIdFor('Fleet', new Set(['fleet', 'fleet-2']))).toBe('fleet-3')
    expect(laneIdFor('x'.repeat(40), new Set(['x'.repeat(32)]))).toBe(`${'x'.repeat(30)}-2`)

    const d = draftFromLanes(THREE)
    d[0] = { ...d[0], label: 'Fleet dev' } // renamed: keeps its id, so its pins stay
    const added = { ...emptyLane(), label: 'Fleet' }
    const out = lanesFromDraft([...d, added])
    expect(out.map((l) => l.id)).toEqual(['fleet', 'review', 'work', 'fleet-2'])
  })

  it('reorder, default and remove', () => {
    let d = draftFromLanes(THREE)
    d = moveItem(d, 2, -1)
    expect(d.map((l) => l.id)).toEqual(['fleet', 'work', 'review'])
    expect(moveItem(d, 0, -1)).toBe(d)
    d = setDefault(d, d[2].key)
    expect(d.filter((l) => l.isDefault).map((l) => l.id)).toEqual(['review'])
    d = removeLane(d, d[2].key) // the default goes: the first lane left takes it
    expect(d.map((l) => [l.id, l.isDefault])).toEqual([
      ['fleet', true],
      ['work', false],
    ])
    expect(lanesFromDraft(removeLane(removeLane(d, d[0].key), d[1].key))).toEqual([]) // no lanes = off
  })

  it('shows problems before a save, by the server paths', () => {
    const lane = { ...emptyLane(), rules: [emptyRule('cwd')] }
    expect(draftErrors([lane])).toEqual({ 'lanes[0].label': 'A lane needs a label', 'lanes[0].rules[0]': 'An empty rule matches nothing' })
    expect(emptyRule('pr').conds).toEqual([{ field: 'pr', value: 'others' }])
    const long = { ...emptyLane(), label: 'x'.repeat(49), description: 'd'.repeat(301) }
    expect(Object.keys(draftErrors([long]))).toEqual(['lanes[0].label', 'lanes[0].description'])
    expect(draftErrors(Array.from({ length: 13 }, () => ({ ...emptyLane(), label: 'L' }))).lanes).toBe('At most 12 lanes')
  })

  it('maps the server errors to fields', () => {
    const e = serverErrors({
      error: 'x',
      errors: [
        { path: 'lanes[0].rules[0].pr', message: 'lanes[0].rules[0].pr: "theirs" is not mine, others or any' },
        { path: 'lanes', message: 'lanes: only one lane can be the default' },
      ],
    })
    expect(e).toEqual({ 'lanes[0].rules[0].pr': '"theirs" is not mine, others or any', lanes: 'Only one lane can be the default' })
    expect(errorsUnder(e, 'lanes[0].rules[0]')).toEqual(['"theirs" is not mine, others or any'])
    expect(errorsUnder(e, 'lanes[1]')).toEqual([])
    expect(serverErrors(null)).toEqual({})
  })
})
