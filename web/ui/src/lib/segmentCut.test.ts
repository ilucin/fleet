import { describe, expect, it } from 'vitest'

import { shouldCut } from './segmentCut'

describe('shouldCut', () => {
  it('cuts at the first 300 ms pause after 25 s, at 35 s without one', () => {
    expect(shouldCut({ now: 20_000, startedAt: 0, quietSince: 10_000 })).toBe(false)
    expect(shouldCut({ now: 26_000, startedAt: 0, quietSince: 25_800 })).toBe(false)
    expect(shouldCut({ now: 26_100, startedAt: 0, quietSince: 25_800 })).toBe(true)
    expect(shouldCut({ now: 34_900, startedAt: 0, quietSince: null })).toBe(false)
    expect(shouldCut({ now: 35_000, startedAt: 0, quietSince: null })).toBe(true)
  })
})
