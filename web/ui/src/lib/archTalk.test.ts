import { describe, expect, it } from 'vitest'

import { applyTalkEvents, moveLabel, splitContext, viewSig, type TalkEvent } from './archTalk'

const ev = (seq: number, e: Record<string, unknown>) => ({ seq, at: seq, ...e }) as TalkEvent

describe('archTalk', () => {
  it('splits the context line off the person’s words', () => {
    expect(splitContext('[map: perspective structure · selected x]\nwhat is this?')).toEqual({ context: '[map: perspective structure · selected x]', text: 'what is this?' })
    expect(splitContext('plain')).toEqual({ context: null, text: 'plain' })
  })

  it('folds events into a question and a streamed answer with its map moves', () => {
    const title = (id: string) => ({ Api: 'API' })[id] ?? id
    let m = applyTalkEvents([], [ev(1, { type: 'status', status: 'ready' }), ev(2, { type: 'turn', turn: 1, phase: 'start', text: '[map: x]\nwhat does this talk to?' })], title)
    expect(m.map((x) => [x.role, x.text, x.done])).toEqual([
      ['user', 'what does this talk to?', true],
      ['agent', '', false],
    ])
    expect(m[0].context).toBe('[map: x]')
    const before = m
    m = applyTalkEvents(m, [ev(3, { type: 'delta', turn: 1, text: 'The API ' }), ev(4, { type: 'tool', turn: 1, name: 'show', args: { id: 'Api' } }), ev(5, { type: 'delta', turn: 1, text: 'and a DB.' })], title)
    expect(before[1].text).toBe('')
    expect(m[1].text).toBe('The API and a DB.')
    expect(m[1].moves).toEqual([{ name: 'show', label: 'showed API' }])
    m = applyTalkEvents(m, [ev(6, { type: 'turn', turn: 1, phase: 'end', text: 'x', ms: { ttft: 500, firstTool: 900, total: 2000 } })])
    expect(m[1].done).toBe(true)
    expect(m[1].ms?.ttft).toBe(500)
    // a replayed start does not duplicate the turn
    expect(applyTalkEvents(m, [ev(2, { type: 'turn', turn: 1, phase: 'start', text: 'again' })])).toHaveLength(2)
  })

  it('an unfinished answer ends with the conversation', () => {
    let m = applyTalkEvents([], [ev(1, { type: 'turn', turn: 1, phase: 'start', text: 'q' })])
    m = applyTalkEvents(m, [ev(2, { type: 'status', status: 'error', error: 'Claude stopped' })])
    expect(m[1]).toMatchObject({ done: true, error: 'Claude stopped' })
  })

  it('labels moves and lookups', () => {
    expect(moveLabel('play_flow', { id: 'Checkout', step: 2 })).toBe('Checkout · step 2')
    expect(moveLabel('set_perspective', { perspective: 'data' })).toBe('data view')
    expect(moveLabel('search', { query: 'credits' })).toBe('searched “credits”')
    expect(moveLabel('mystery', {})).toBe('mystery')
  })

  it('the view signature ignores zoom-only changes', () => {
    const v = { sel: { type: 'node', id: 'A' }, persp: 'structure', flowId: null, step: 0, drill: null, k: 1, onScreen: ['A'] }
    expect(viewSig(v)).toBe(viewSig({ ...v, k: 2 }))
    expect(viewSig(v)).not.toBe(viewSig({ ...v, sel: { type: 'node', id: 'B' } }))
    expect(viewSig(null)).toBe('')
  })
})
