import { describe, expect, it } from 'vitest'

import { FEATURE_IDS, SECTION_IDS, featureState, settingsRoute, switchedOn } from '@/lib/settingsNav'

const ids = ['inbox', 'operator', 'memos', 'lanes']

describe('settingsRoute', () => {
  it('opens a section or a feature page', () => {
    expect(settingsRoute('models', ids)).toEqual({ kind: 'section', id: 'models' })
    expect(settingsRoute('memos', ids)).toEqual({ kind: 'feature', id: 'memos' })
  })

  it('lands the old Inbox and Lanes sections on their feature pages', () => {
    expect(settingsRoute('inbox', ids)).toEqual({ kind: 'feature', id: 'inbox' })
    expect(settingsRoute('lanes', ids)).toEqual({ kind: 'feature', id: 'lanes' })
  })

  it('sends the old Features page to the first feature', () => {
    expect(settingsRoute('features', ids)).toEqual({ kind: 'redirect', to: '/settings/inbox' })
    expect(settingsRoute('features', [])).toEqual({ kind: 'redirect', to: '/settings' })
  })

  it('knows nothing else', () => {
    expect(settingsRoute(undefined, ids)).toBeNull()
    expect(settingsRoute('nope', ids)).toBeNull()
    expect(settingsRoute('brain', ids)).toBeNull()
  })

  it('keeps sections and features apart', () => {
    expect(SECTION_IDS.filter((s) => (FEATURE_IDS as string[]).includes(s))).toEqual([])
    expect(SECTION_IDS).not.toContain('features')
  })
})

describe('featureState', () => {
  it('words the state', () => {
    expect(featureState({ enabled: true, ready: true })).toEqual({ text: 'On', tone: 'on' })
    expect(featureState({ enabled: true, ready: false })).toEqual({ text: 'Needs setup', tone: 'warn' })
    expect(featureState({ enabled: false, ready: true })).toEqual({ text: 'Off', tone: 'off' })
  })

  it('says a switch flipped in this visit applies after a restart', () => {
    expect(featureState({ enabled: true, ready: true }, false)).toEqual({ text: 'Off after a restart', tone: 'warn' })
    expect(featureState({ enabled: false, ready: true }, true)).toEqual({ text: 'On after a restart', tone: 'warn' })
    expect(featureState({ enabled: true, ready: true }, true)).toEqual({ text: 'On', tone: 'on' })
  })
})

describe('switchedOn', () => {
  it('follows this visit’s write, else the server', () => {
    expect(switchedOn({ enabled: true })).toBe(true)
    expect(switchedOn({ enabled: true }, false)).toBe(false)
    expect(switchedOn({ enabled: false }, true)).toBe(true)
  })
})
