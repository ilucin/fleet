import { describe, expect, it } from 'vitest'

import { archForPrs, archHref, fleetArchitectures, linkedPrs, parseArchLocation, revOf } from './architectures'

const hosts = [
  { name: 'laptop', architectures: undefined },
  {
    name: 'workstation',
    architectures: [
      { id: 'shop', name: 'Shop', remotes: ['acme/api', 'acme/web'], map: true, diff: true },
      { id: 'infra', name: 'Infra', remotes: ['acme/terraform'], map: true, diff: false },
    ],
  },
]

describe('architectures', () => {
  it('round-trips the screen location', () => {
    expect(archHref()).toBe('/arch')
    expect(archHref('work station', 'shop')).toBe('/arch/work%20station/shop')
    expect(parseArchLocation('/arch/work%20station/shop')).toEqual({ host: 'work station', id: 'shop' })
    expect(parseArchLocation('/arch')).toEqual({ host: null, id: null })
    expect(parseArchLocation('/archive')).toBeNull()
  })

  it('lists every host’s architectures with its host', () => {
    expect(fleetArchitectures(hosts).map((a) => `${a.host}/${a.id}`)).toEqual(['workstation/shop', 'workstation/infra'])
  })

  it('matches PRs to the architecture that holds them, case-insensitively', () => {
    const archs = fleetArchitectures(hosts)
    const prs = [
      { owner: 'Acme', repo: 'Web', number: 7 },
      { owner: 'acme', repo: 'api', number: 3 },
      { owner: 'other', repo: 'x', number: 1 },
    ]
    const m = archForPrs(archs, prs)
    expect(m?.arch.id).toBe('shop')
    expect(m?.prs.map((p) => p.number)).toEqual([3, 7])
    // an architecture without a diff command is never picked
    expect(archForPrs(archs, [{ owner: 'acme', repo: 'terraform', number: 1 }])).toBeNull()
  })

  it('links PRs on the same branch in the architecture’s other repos', () => {
    const [shop] = fleetArchitectures(hosts)
    const pr = { owner: 'acme', repo: 'api', number: 3, headBranch: 'feat/x' }
    const cands = [
      pr,
      { owner: 'acme', repo: 'web', number: 7, headBranch: 'feat/x' },
      { owner: 'acme', repo: 'web', number: 8, headBranch: 'feat/x' },
      { owner: 'acme', repo: 'web', number: 9, headBranch: 'main' },
      { owner: 'other', repo: 'x', number: 1, headBranch: 'feat/x' },
    ]
    expect(linkedPrs(shop, pr, cands).map((p) => p.number)).toEqual([3, 7])
  })

  it('keys a diff on its PRs’ heads', () => {
    expect(revOf([{ owner: 'a', repo: 'b', number: 2, headOid: 'ffffffffffffffff' }, { owner: 'a', repo: 'a', number: 1, headOid: '0123456789abcdef' }])).toBe('a/a#1@0123456789ab,a/b#2@ffffffffffff')
    expect(revOf([{ owner: 'a', repo: 'b', number: 2, headOid: null }])).toBeNull()
  })
})
