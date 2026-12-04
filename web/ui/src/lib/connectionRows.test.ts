import { describe, expect, it } from 'vitest'

import type { GithubLink, Host, SlackLink } from '@/api/types'
import { connectionRows, countStates, sortRows } from '@/lib/connectionRows'

const slack = (over: Partial<SlackLink>): SlackLink => ({
  id: 'sl-aaaaaa',
  host: 'shed',
  session: 's1',
  sessionName: 'demo',
  channel: 'C1',
  threadTs: '1.1',
  permalink: 'https://x.slack.com/archives/C1/p1',
  dm: null,
  task: '',
  mode: 'mention',
  createdAt: 1,
  until: null,
  minutes: null,
  pending: 0,
  delivered: 0,
  replies: 0,
  keep: null,
  sleepsAfter: 60,
  endedAt: null,
  endReason: null,
  ...over,
})

const gh = (over: Partial<GithubLink>): GithubLink => ({
  id: 'gl-bbbbbb',
  host: 'shed',
  session: 's2',
  sessionName: 'review',
  repo: 'acme/app',
  number: 12,
  url: 'https://github.com/acme/app/pull/12',
  title: 'Fix it',
  login: 'bot',
  task: '',
  keep: 0,
  sleepsAfter: null,
  startedBy: null,
  pending: 0,
  waking: false,
  delivered: 0,
  asleep: false,
  createdAt: 2,
  endedAt: null,
  endReason: null,
  ...over,
})

const host = (name: string, ids: string[], ok = true): Host => ({ name, ok, sessions: ids.map((id) => ({ host: name, session_id: id, status: 'idle', updated_at: 5 })) }) as Host

describe('connectionRows', () => {
  it('awake when its host lists the session, asleep when that host answered without it', () => {
    const rows = connectionRows({ slack: { links: [slack({})], ended: [] }, github: { links: [gh({})], ended: [] } }, [host('shed', ['s1'])])
    expect(rows.find((r) => r.kind === 'slack')!.state).toBe('awake')
    expect(rows.find((r) => r.kind === 'github')!.state).toBe('asleep')
    expect(rows.find((r) => r.kind === 'github')!.place).toBe('acme/app#12')
  })

  it('a host that did not answer: the bridge decides; waking and ended win', () => {
    const rows = connectionRows(
      {
        slack: {
          links: [slack({}), slack({ id: 'sl-cccccc', session: 's3', waking: { since: 1, tries: 1, why: 'busy' } })],
          ended: [slack({ id: 'sl-dddddd', endedAt: 9, endReason: 'expired' })],
        },
        github: { links: [gh({ asleep: true })], ended: [] },
      },
      [host('shed', [], false)],
    )
    expect(rows.map((r) => r.state)).toEqual(['awake', 'waking', 'ended', 'asleep'])
    expect(rows[1].wakingWhy).toBe('busy')
    expect(countStates(rows)).toEqual({ awake: 1, waking: 1, asleep: 1, ended: 1 })
    expect(sortRows(rows).map((r) => r.state)).toEqual(['waking', 'awake', 'asleep', 'ended'])
  })
})
