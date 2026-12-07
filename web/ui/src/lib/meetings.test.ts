import { describe, expect, it } from 'vitest'

import { meetingPromptLabel, meetingSessionName, parseMeetingPrompt } from './meetings'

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
