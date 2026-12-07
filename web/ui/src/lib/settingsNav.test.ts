import { describe, expect, it } from 'vitest'

import { FEATURE_IDS, SECTION_IDS, featureState, hostPageHref, settingsRoute, switchedOn } from '@/lib/settingsNav'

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

  it('lands the old Architectures, Session stacks and Slack sections on their feature pages', () => {
    const all = [...ids, 'architectures', 'stacks', 'slack', 'github']
    for (const id of ['architectures', 'stacks', 'slack', 'github']) expect(settingsRoute(id, all)).toEqual({ kind: 'feature', id })
    expect(SECTION_IDS).not.toContain('architectures')
    expect(SECTION_IDS).not.toContain('stacks')
    expect(SECTION_IDS).not.toContain('slack')
    // Usage limits and Host load stay plain sections.
    expect(SECTION_IDS).toContain('usage')
    expect(SECTION_IDS).toContain('load')
    expect(FEATURE_IDS.slice(-4)).toEqual(['architectures', 'stacks', 'slack', 'github'])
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

describe('Settings → Hosts', () => {
  it('is the first section, routed as hosts', () => {
    expect(SECTION_IDS[0]).toBe('hosts')
    expect(settingsRoute('hosts', FEATURE_IDS)).toEqual({ kind: 'section', id: 'hosts' })
  })
  it('links a host page by its encoded name', () => {
    expect(hostPageHref('laptop')).toBe('#/settings/hosts/laptop')
    expect(hostPageHref('a b')).toBe('#/settings/hosts/a%20b')
  })
})
