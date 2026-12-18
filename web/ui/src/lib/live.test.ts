import { describe, expect, it } from 'vitest'

import { BARGE_LEVEL, CHUNK_DEFAULT, CHUNK_GRACE_MS, LIVE_PAUSE_MS, SILENCE_LEVEL, clampChunk, mayRead, maySend, newReplies, voiceLevel } from './live'
import { askAnswer, askCount, meetingPromptLabel, parseMeetingPrompt } from './meetings'
import { shouldCut } from './segmentCut'

const REC = '20261217-140000-ab12'
const user = (text: string) => ({ kind: 'user', text })
const reply = (text: string, ts: number) => ({ kind: 'assistant', text, final: true, ts })

describe('Live voice', () => {
  it('counts only a louder voice as speech while a reply is read, so the speaker does not barge in', () => {
    expect(voiceLevel(false)).toBe(SILENCE_LEVEL)
    expect(voiceLevel(true)).toBe(BARGE_LEVEL)
    expect(BARGE_LEVEL).toBeGreaterThan(SILENCE_LEVEL)
  })

  it('Send now waits for new speech while the last answer is awaited', () => {
    expect(maySend({ answering: false, spokeSinceAsk: false })).toBe(true)
    expect(maySend({ answering: true, spokeSinceAsk: false })).toBe(false)
    expect(maySend({ answering: true, spokeSinceAsk: true })).toBe(true)
  })

  it('clamps the chunk slider to 10–60 s in steps of 5', () => {
    expect(clampChunk(undefined)).toBe(CHUNK_DEFAULT)
    expect(clampChunk('7')).toBe(10)
    expect(clampChunk(23)).toBe(25)
    expect(clampChunk(90)).toBe(60)
  })

  it('cuts at the first 1.5 s pause after the chunk length, at the length plus 30 s at the latest', () => {
    const minMs = 20_000
    const maxMs = minMs + CHUNK_GRACE_MS
    const pauseMs = LIVE_PAUSE_MS
    expect(maxMs).toBe(50_000)
    expect(shouldCut({ now: 19_000, startedAt: 0, quietSince: 17_000, minMs, maxMs, pauseMs })).toBe(false)
    // A 300 ms or 1 s breath mid-thought does not cut.
    expect(shouldCut({ now: 22_400, startedAt: 0, quietSince: 22_000, minMs, maxMs, pauseMs })).toBe(false)
    expect(shouldCut({ now: 23_000, startedAt: 0, quietSince: 22_000, minMs, maxMs, pauseMs })).toBe(false)
    expect(shouldCut({ now: 23_500, startedAt: 0, quietSince: 22_000, minMs, maxMs, pauseMs })).toBe(true)
    expect(shouldCut({ now: 49_900, startedAt: 0, quietSince: null, minMs, maxMs, pauseMs })).toBe(false)
    expect(shouldCut({ now: 50_000, startedAt: 0, quietSince: null, minMs, maxMs, pauseMs })).toBe(true)
  })

  it('reads a reply only once the user has been quiet for 1.5 s, or at once with the mic off', () => {
    expect(mayRead({ micOn: true, quietSince: null, now: 10_000 })).toBe(false)
    expect(mayRead({ micOn: true, quietSince: 9_000, now: 10_000 })).toBe(false)
    expect(mayRead({ micOn: true, quietSince: 8_500, now: 10_000 })).toBe(true)
    expect(mayRead({ micOn: false, quietSince: null, now: 10_000 })).toBe(true)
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

  it('finds the brief wrapped as pasted text, or starts at the first Live prompt when it scrolled out', () => {
    const wrapped = [
      user(`<pasted_content id="4144">\n[Fleet live ${REC} · start]\nThe user now talks to you\n</pasted_content id="4144">`),
      reply('.', 2),
      user(`[Fleet live ${REC} · transcript 14:00:00–14:00:20]\n[14:00:00] provjeri PR`),
      reply('Pokrenuo sam agenta.', 3),
    ]
    expect(newReplies(REC, wrapped, new Set()).map((f) => f.text)).toEqual(['Pokrenuo sam agenta.'])
    expect(newReplies(REC, wrapped.slice(2), new Set()).map((f) => f.text)).toEqual(['Pokrenuo sam agenta.'])
    expect(newReplies('20261217-150000-zz99', wrapped, new Set())).toEqual([])
  })

  it('sees an Answer wrapped as pasted text', () => {
    const msgs = [user(`<pasted_content id="a1">\n[Fleet live ${REC} · ask]\n[14:00:20] šta misliš?\n</pasted_content id="a1">`), reply('Mislim da da.', 5)]
    expect(askCount(REC, msgs)).toBe(1)
    expect(askAnswer(REC, msgs, 'idle', 0)).toBe('Mislim da da.')
  })

  it('labels Live prompts in the chat', () => {
    expect(meetingPromptLabel(parseMeetingPrompt(`[Fleet live ${REC} · start]\nx`)!)).toBe('Live voice started')
    expect(meetingPromptLabel(parseMeetingPrompt(`[Fleet live ${REC} · end] Live voice ended.`)!)).toBe('Live voice ended')
    expect(meetingPromptLabel(parseMeetingPrompt(`[Fleet live ${REC} · transcript 14:00:00–14:00:20]\n[14:00:00] a`)!)).toBe('Transcript 14:00:00–14:00:20')
  })
})
