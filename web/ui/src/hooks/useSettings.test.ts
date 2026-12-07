import { describe, expect, it } from 'vitest'

import type { Feature, FeatureId } from '@/api/types'
import { DEFAULT_SETTINGS, featureActive } from '@/hooks/useSettings'

const feature = (id: FeatureId, enabled: boolean, ready = true) => ({ id, label: id, summary: '', requires: [], beta: false, enabled, ready, active: enabled && ready, missing: [] }) as Feature

describe('the Architectures, Session stacks, Slack and GitHub switches in the UI', () => {
  const ids: FeatureId[] = ['architectures', 'stacks', 'slack', 'github']

  it('are on until the server says otherwise, and on for an older server that sends no features', () => {
    for (const id of ids) {
      expect(DEFAULT_SETTINGS[id as 'architectures' | 'stacks' | 'slack' | 'github']).toBe(true)
      expect(featureActive(undefined, id, true)).toBe(true)
      expect(featureActive([feature(id, true)], id, true)).toBe(true)
    }
  })

  it('switched off (or missing what they need) → their UI is not offered', () => {
    for (const id of ids) expect(featureActive([feature(id, false)], id, true)).toBe(false)
    expect(featureActive([feature('slack', true, false)], 'slack', true)).toBe(false)
  })
})
