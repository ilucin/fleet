import { describe, expect, it } from 'vitest'

import { parseSetup, setupSummary, showSetupScreen } from './setup'

const missing = { problems: [{ kind: 'no-config', path: '/home/tester/.config/fleet/config.json' }], prompt: 'Please set up Fleet on this machine.' }

describe('parseSetup', () => {
  it('keeps the problems and the prompt', () => {
    expect(parseSetup(missing)).toEqual(missing)
  })
  it('treats an older server (no field) or junk as nothing missing', () => {
    expect(parseSetup(undefined)).toEqual({ problems: [], prompt: null })
    expect(parseSetup({ problems: 'x', prompt: 3 })).toEqual({ problems: [], prompt: null })
    expect(parseSetup({ problems: [null, { kind: 1 }, { kind: 'no-config' }], prompt: '  ' })).toEqual({ problems: [{ kind: 'no-config' }], prompt: null })
  })
})

describe('showSetupScreen', () => {
  it('shows once settings answered with a missing config, until this browser continues without it', () => {
    expect(showSetupScreen(missing, { loaded: true, skipped: false })).toBe(true)
    expect(showSetupScreen(missing, { loaded: false, skipped: false })).toBe(false)
    expect(showSetupScreen(missing, { loaded: true, skipped: true })).toBe(false)
  })
  it('never shows when nothing is missing or there is no prompt', () => {
    expect(showSetupScreen({ problems: [], prompt: null }, { loaded: true, skipped: false })).toBe(false)
    expect(showSetupScreen({ problems: missing.problems, prompt: null }, { loaded: true, skipped: false })).toBe(false)
  })
})

describe('setupSummary', () => {
  it('says what a missing config means', () => {
    expect(setupSummary(missing.problems)).toMatch(/no config on this machine/)
    expect(setupSummary([])).toMatch(/not set up yet/)
  })
})
