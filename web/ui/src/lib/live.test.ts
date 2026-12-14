import { describe, expect, it } from 'vitest'

import { isEcho, latencyRecord, marksAfter, parseLines } from './live'

describe('live', () => {
  it('parses complete JSON lines and keeps the unfinished rest', () => {
    const { events, rest } = parseLines('{"type":"decision","rule":"question"}\n{"type":"sentence","text":"Da."}\n{"type":"sen')
    expect(events).toEqual([
      { type: 'decision', rule: 'question' },
      { type: 'sentence', text: 'Da.' },
    ])
    expect(rest).toBe('{"type":"sen')
    expect(parseLines('not json\n').events).toEqual([])
  })

  it('takes its own reply coming back through the mic as echo, not a short or a different utterance', () => {
    const spoken = ['Napravio sam promjenu u konfiguraciji i otvorio pull request.']
    expect(isEcho('napravio sam promjenu u konfiguraciji', spoken)).toBe(true)
    expect(isEcho('Šta si napravio, jel čekaš mene nešto?', spoken)).toBe(false)
    expect(isEcho('Da sam', spoken)).toBe(false)
  })

  it('lists the marks of silence still ahead', () => {
    expect(marksAfter([2500, 800, 1200], 900)).toEqual([1200, 2500])
    expect(marksAfter([800], 3000)).toEqual([])
  })

  it('builds the latency record from the turn moments and the server timings', () => {
    const rec = latencyRecord(
      { speechStopped: 1000, transcript: 1400, called: 1900, decision: 1950, firstSentence: 2700, firstAudio: 3300 },
      { type: 'done', rule: 'question', say: 'Da.', task: null, queued: false, ms: { rule: 30, ttft: 600, firstSentence: 750, talker: 1200, total: 1300 } },
      { speak: true },
    )
    expect(rec).toMatchObject({ rule: 'question', spoke: true, task: false, speechToTranscript: 400, transcriptToCall: 500, callToDecision: 50, talkerFirstWord: 600, callToFirstSentence: 800, firstSentenceToAudio: 600, speechStopToFirstAudio: 2300 })
    const silent = latencyRecord({ speechStopped: null, transcript: null, called: 0, decision: 5, firstSentence: null, firstAudio: null }, { type: 'done', rule: 'answer-now', say: '', task: null, queued: false, ms: { rule: 1, ttft: 3, firstSentence: null, talker: 9, total: 10 } }, { speak: false })
    expect(silent.speechStopToFirstAudio).toBeNull()
  })
})
