import { describe, expect, it } from 'vitest'

import { askAnswer, askCount, meetingPromptLabel, meetingSessionName, parseMeetingPrompt } from './meetings'

const REC = '20261207-140000-ab12'

describe('meeting prompts', () => {
  it('parses each kind and labels it for the chat', () => {
    const t = parseMeetingPrompt(`[Fleet meeting ${REC} · transcript 14:03:30–14:04:00]\n[14:03:30] hello\n[14:03:45] there`)
    expect(t).toMatchObject({ kind: 'transcript', rec: REC, from: '14:03:30', to: '14:04:00', lines: ['[14:03:30] hello', '[14:03:45] there'] })
    expect(meetingPromptLabel(t!)).toBe('Transcript 14:03:30–14:04:00')
    const a = parseMeetingPrompt(`[Fleet meeting ${REC} · ask]\n[14:05:00] Fleete, koliko?\nQuestion: koliko bugova`)
    expect(meetingPromptLabel(a!)).toBe('Ask · koliko bugova')
    expect(meetingPromptLabel(parseMeetingPrompt(`[Fleet meeting ${REC} · start]\nYou are now in a meeting`)!)).toBe(`Meeting started · ${REC}`)
    expect(meetingPromptLabel(parseMeetingPrompt(`[Fleet meeting ${REC} · end]`)!)).toBe('Meeting ended')
    expect(parseMeetingPrompt('run the tests')).toBeNull()
  })

  it('names a new meeting session by the time', () => {
    expect(meetingSessionName(new Date(2026, 11, 7, 9, 5).getTime())).toBe('meeting-0905')
  })
})

describe('ask answers', () => {
  const ask = { kind: 'user', text: `[Fleet meeting ${REC} · ask]\nQuestion: koliko?` }
  it('waits for a new ask prompt, an idle session and a final reply after it', () => {
    const before = [{ kind: 'user', text: 'hi' }]
    expect(askAnswer(REC, before, 'idle', 0)).toBeNull()
    const after = [...before, ask, { kind: 'assistant', text: 'Gledam…', final: false }, { kind: 'assistant', text: 'Zatvorili ste 12 bugova.' }]
    expect(askAnswer(REC, after, 'busy', 0)).toBeNull()
    expect(askAnswer(REC, after, 'idle', 0)).toBe('Zatvorili ste 12 bugova.')
    expect(askAnswer(REC, after, 'idle', 1)).toBeNull()
    expect(askCount(REC, [...after, { ...ask, queued: true }])).toBe(1)
  })

  it('takes the turn after the ask when the transcript goes on (Answer)', () => {
    const transcript = { kind: 'user', text: `[Fleet meeting ${REC} · transcript 14:06:00–14:06:30]\n[14:06:01] dalje` }
    const list = [ask, { kind: 'assistant', text: 'Dvanaest.' }, transcript, { kind: 'assistant', text: 'listening' }]
    expect(askAnswer(REC, list, 'busy', 0)).toBe('Dvanaest.')
    expect(askAnswer(REC, list, 'idle', 0)).toBe('Dvanaest.')
    expect(askAnswer(REC, [ask, transcript], 'idle', 0)).toBeNull()
  })
})
