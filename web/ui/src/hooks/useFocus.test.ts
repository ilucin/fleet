import { expect, test } from 'vitest'

import { focusPaletteLabel, type FocusState } from './useFocus'

const state = (status: FocusState['status']): FocusState => ({ host: 'laptop', status, busy: false, toggle: async () => {} })

test('focusPaletteLabel: from status.active, so an unknown end still offers Stop', () => {
  const now = Date.parse('2026-12-05T10:00:00Z')
  expect(focusPaletteLabel(state(null), now)).toBe('Start focus mode')
  expect(focusPaletteLabel(state({ active: false } as FocusState['status']), now)).toBe('Start focus mode')
  expect(focusPaletteLabel(state({ active: true, endsAt: null } as FocusState['status']), now)).toBe('Stop focus mode')
  expect(focusPaletteLabel(state({ active: true, endsAt: now + 42 * 60000 } as FocusState['status']), now)).toBe('Stop focus mode (42m left)')
})
