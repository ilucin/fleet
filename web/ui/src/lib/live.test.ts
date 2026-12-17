import { describe, expect, it } from 'vitest'

import { CHUNK_DEFAULT, clampChunk, newReplies } from './live'
import { meetingPromptLabel, parseMeetingPrompt } from './meetings'
import { shouldCut } from './segmentCut'

const REC = '20261217-140000-ab12'
const user = (text: string) => ({ kind: 'user', text })
const reply = (text: string, ts: number) => ({ kind: 'assistant', text, final: true, ts })

describe('Live voice', () => {
  it('clamps the chunk slider to 10–60 s in steps of 5', () => {
    expect(clampChunk(undefined)).toBe(CHUNK_DEFAULT)
    expect(clampChunk('7')).toBe(10)
    expect(clampChunk(23)).toBe(25)
    expect(clampChunk(90)).toBe(60)
  })

  it('cuts at the first pause after the chunk length, at the length plus 10 s at the latest', () => {
    const minMs = 20_000
    const maxMs = 30_000
    expect(shouldCut({ now: 19_000, startedAt: 0, quietSince: 18_000, minMs, maxMs })).toBe(false)
    expect(shouldCut({ now: 22_400, startedAt: 0, quietSince: 22_000, minMs, maxMs })).toBe(true)
    expect(shouldCut({ now: 29_000, startedAt: 0, quietSince: null, minMs, maxMs })).toBe(false)
    expect(shouldCut({ now: 30_000, startedAt: 0, quietSince: null, minMs, maxMs })).toBe(true)
  })

  it('reads the replies after the brief, never `.` nor the brief\'s own reply nor one seen', () => {
    const msgs = [
      user('earlier'),
      reply('before Live', 1),
      user(`[Fleet live ${REC} · start]\nThe user now talks to you`),
      reply('.', 2),
      user(`[Fleet live ${REC} · transcript 14:00:00–14:00:20]\n[14:00:00] provjeri PR`),
      reply('.', 3),
      user(`[Fleet live ${REC} · ask]\n[14:00:20] šta misliš?`),
      reply('Gledam PR, javim za minutu.', 4),
    ]
    const fresh = newReplies(REC, msgs, new Set())
    expect(fresh.map((f) => f.text)).toEqual(['Gledam PR, javim za minutu.'])
    expect(newReplies(REC, msgs, new Set(fresh.map((f) => f.key)))).toEqual([])
  })

  it('labels Live prompts in the chat', () => {
    expect(meetingPromptLabel(parseMeetingPrompt(`[Fleet live ${REC} · start]\nx`)!)).toBe('Live voice started')
    expect(meetingPromptLabel(parseMeetingPrompt(`[Fleet live ${REC} · end] Live voice ended.`)!)).toBe('Live voice ended')
    expect(meetingPromptLabel(parseMeetingPrompt(`[Fleet live ${REC} · transcript 14:00:00–14:00:20]\n[14:00:00] a`)!)).toBe('Transcript 14:00:00–14:00:20')
  })
})
