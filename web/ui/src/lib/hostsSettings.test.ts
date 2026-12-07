import { describe, expect, it } from 'vitest'

import type { FleetRoles, Host, HostInfo, HostsResponse } from '@/api/types'
import { carriedInbox, hostRows, ownRoles, roleDisagreements, roleTargets, sessionsText, uptimeText, type InfoLoad } from '@/lib/hostsSettings'

const ROLES: FleetRoles = {
  defaultHost: 'workstation',
  grouping: 'workstation',
  inbox: 'workstation',
  slack: 'workstation',
  slackBridges: {},
  slackSpawn: null,
  github: null,
  githubBridges: {},
  productive: null,
  productiveBridges: {},
  veranda: null,
  focus: 'laptop',
  operator: [],
}

const conn = (web: string | null) => ({ ssh: null, editorSsh: null, web, webProxy: null, webConnect: null, fleetBin: null, token: null })
const VIEW: HostsResponse = {
  self: 'laptop',
  roles: ROLES,
  editable: { inbox: 'inbox.host' },
  locked: { grouping: 'why' },
  hosts: [
    { name: 'laptop', self: true, configured: true, shared: false, connection: conn('http://100.x.y.z:7777'), roles: [{ id: 'self', label: 'This server' }] },
    { name: 'workstation', self: false, configured: true, shared: false, connection: conn('http://100.x.y.z:7777'), roles: [{ id: 'inbox', label: 'Inbox' }] },
    { name: 'shed', self: false, configured: true, shared: true, connection: conn('https://shed.example.com'), roles: [] },
    { name: 'box', self: false, configured: true, shared: false, connection: conn(null), roles: [] },
  ],
}

const host = (name: string, extra: Partial<Host> = {}): Host => ({ name, ok: true, sessions: [], ...extra })
const session = (status: string) => ({ status }) as unknown as Host['sessions'][number]
const info = (h: string, extra: Partial<HostInfo> = {}): InfoLoad => ({
  state: 'ok',
  info: { host: h, version: '0.1.0', apiVersion: 1, commit: 'abc1234', committedAt: null, startedAt: 0, uptime: 60, platform: 'darwin', spawn: true, relay: false, load: false, restart: true, roles: ROLES, ...extra },
})

describe('hostRows', () => {
  const fleet = [
    host('laptop', { sessions: [session('busy'), session('idle')] }),
    host('workstation', { load: { state: 'hot', since: 0, reasons: ['load 2.4× cores'], updatedAt: 0 } }),
    host('shed', { ok: false, error: 'unreachable: timeout', shared: true }),
  ]
  it('one row per configured host, with reach, sessions, load, build and roles', () => {
    const rows = hostRows(VIEW, fleet, { laptop: info('laptop'), workstation: info('workstation', { commit: 'def5678', spawn: false }) })
    expect(rows.map((r) => [r.name, r.reach])).toEqual([
      ['laptop', 'ok'],
      ['workstation', 'ok'],
      ['shed', 'down'],
      ['box', 'no-web'],
    ])
    expect(rows[0]).toMatchObject({ sessions: 2, working: 1, self: true, otherBuild: false })
    expect(rows[1].otherBuild).toBe(true)
    expect(rows[1].load?.state).toBe('hot')
    expect(rows[1].roles.map((r) => r.id)).toEqual(['inbox', 'no-spawn'])
    expect(rows[2]).toMatchObject({ shared: true, error: 'timeout' })
  })
  it('without the config view, falls back to the fleet’s hosts', () => {
    expect(hostRows(null, fleet, {}).map((r) => r.name)).toEqual(['laptop', 'workstation', 'shed'])
  })
})

describe('roles', () => {
  it('a move goes to every own host with a web server; shared sheds are left out', () => {
    const fleet = [host('laptop'), host('workstation', { ok: false }), host('shed', { shared: true })]
    expect(roleTargets(VIEW, fleet)).toEqual({ all: ['laptop', 'workstation'], reachable: ['laptop'] })
  })
  it('flags an own host whose config names another host for a fleet role, not for focus or the default host', () => {
    const infos = { laptop: info('laptop'), workstation: info('workstation', { roles: { ...ROLES, inbox: 'laptop', focus: 'workstation', defaultHost: null } }) }
    expect(roleDisagreements(ROLES, infos, ['laptop', 'workstation'])).toEqual([{ host: 'workstation', role: 'inbox', says: 'laptop' }])
    expect(roleDisagreements(null, infos, ['laptop'])).toEqual([])
  })
  it('a host’s own info adds No sessions and Relay', () => {
    const relay = (info('x', { relay: true }) as { info: HostInfo }).info
    expect(ownRoles(relay).map((r) => r.id)).toEqual(['relay'])
    expect(ownRoles(null, { spawn: false }).map((r) => r.id)).toEqual(['no-spawn'])
  })
  it('carries the Inbox settings the server checks, not the default rules', () => {
    expect(carriedInbox({ scanMinutes: 30, workHours: [8, 18], workDays: [1, 2], defaultScanRules: 'x' })).toEqual({ scanMinutes: 30, workHours: [8, 18], workDays: [1, 2] })
    expect(carriedInbox(undefined)).toBeUndefined()
  })
})

describe('text', () => {
  it('sessions and uptime', () => {
    expect(sessionsText({ sessions: 1, working: 0 })).toBe('1 session')
    expect(sessionsText({ sessions: 3, working: 2 })).toBe('3 sessions, 2 working')
    expect(uptimeText(59)).toBe('0m')
    expect(uptimeText(3 * 3600 + 120)).toBe('3h 2m')
    expect(uptimeText(2 * 86400 + 5 * 3600)).toBe('2d 5h')
  })
})
