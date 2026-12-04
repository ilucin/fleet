import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { METER_STALL_MS, startMeter } from './voiceMeter'

// A stand-in for Web Audio: each context reads `level` (exact zeros = a dead source on iOS).
class FakeContext {
  static made: FakeContext[] = []
  static level = 0
  state: AudioContextState = 'running'
  onstatechange: (() => void) | null = null
  constructor() {
    FakeContext.made.push(this)
  }
  resume = vi.fn(async () => {})
  close = vi.fn(async () => {
    this.state = 'closed'
  })
  createAnalyser() {
    return { fftSize: 0, getFloatTimeDomainData: (b: Float32Array) => b.fill(FakeContext.level) }
  }
  createMediaStreamSource() {
    return { connect: () => {}, disconnect: () => {} }
  }
}

const media = { getAudioTracks: () => [{ muted: false, addEventListener: () => {} }] } as unknown as MediaStream
const ctx = () => new FakeContext() as unknown as AudioContext

beforeEach(() => {
  vi.useFakeTimers()
  FakeContext.made = []
  FakeContext.level = 0
  vi.stubGlobal('window', { setInterval, clearInterval, AudioContext: FakeContext })
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

test('a meter that reads only zeros starts over on a new context', () => {
  const notes: string[] = []
  const meter = startMeter(ctx(), media, (e) => notes.push(e))
  vi.advanceTimersByTime(METER_STALL_MS + 100)
  expect(notes).toContain('meter-rebuild')
  expect(FakeContext.made).toHaveLength(2)
  expect(FakeContext.made[0].close).toHaveBeenCalled()
  FakeContext.level = 0.4
  vi.advanceTimersByTime(100)
  expect(meter.level()).toBeCloseTo(0.4)
  expect(meter.peak()).toBeCloseTo(0.4)
  meter.close()
})

test('a meter that hears the mic is left alone', () => {
  FakeContext.level = 0.2
  const meter = startMeter(ctx(), media)
  vi.advanceTimersByTime(METER_STALL_MS * 3)
  expect(FakeContext.made).toHaveLength(1)
  meter.close()
})

test('an interrupted context is resumed, and rebuilt at most three times', () => {
  const first = ctx()
  ;(first as unknown as FakeContext).state = 'interrupted' as AudioContextState
  const meter = startMeter(first, media)
  vi.advanceTimersByTime(100)
  expect((first as unknown as FakeContext).resume).toHaveBeenCalled()
  expect(meter.peak()).toBeNull()
  vi.advanceTimersByTime(METER_STALL_MS * 10)
  expect(FakeContext.made).toHaveLength(4)
  meter.close()
})
