import { describe, expect, it } from 'vitest'

import type { SpecMapEdge, SpecMapNode, SpecMapResponse } from '@/api/types'

import { CARD_HEAD, CARD_W, ENRICH_MARK, MAX_ROWS, ROW_H, edgePath, edgeShown, enrichBrief, layoutMap, neighbours, visibleIds } from './specMap'

const at = { path: 'x.plain', line: 1, side: 'head' as const }
const mod = (repo: string, name: string, status: SpecMapNode['status'] = 'same'): SpecMapNode => ({ id: `m:${repo}:${name}`, kind: 'module', repo, name, status, source: 'spec', at, text: '', stats: { concepts: 0, specs: 0 } })
const concept = (repo: string, name: string, module: string, status: SpecMapNode['status'] = 'same', line = 1): SpecMapNode => ({ id: `c:${repo}:${name}`, kind: 'concept', repo, name, module: `m:${repo}:${module}`, status, source: 'spec', at: { ...at, line }, text: `${name} text` })
const edge = (kind: SpecMapEdge['kind'], from: string, to: string, status: SpecMapEdge['status'] = 'same', crossRepo = false): SpecMapEdge => ({ id: `${kind}:${from}>${to}`, kind, from, to, status, source: 'spec', crossRepo, at })

// Two repos: api (catalog ← orders) and web (checkout), web's spec uses api's Order.
function shop(): SpecMapResponse {
  const nodes = [
    mod('api', 'catalog'),
    mod('api', 'orders', 'changed'),
    mod('web', 'checkout', 'changed'),
    mod('api', 'unrelated'),
    concept('api', 'Product', 'catalog'),
    concept('api', 'Price', 'catalog', 'same', 3),
    concept('api', 'Order', 'orders', 'changed'),
    concept('api', 'Note', 'unrelated'),
    concept('web', 'Customer', 'checkout'),
  ]
  const edges = [
    edge('imports', 'm:api:orders', 'm:api:catalog'),
    edge('refers', 'c:api:Order', 'c:api:Product'),
    edge('uses', 'm:web:checkout', 'c:api:Order', 'added', true),
    edge('uses', 'm:web:checkout', 'c:web:Customer'),
    edge('defines', 'm:api:catalog', 'c:api:Product'),
  ]
  return {
    host: 'h',
    id: 'i',
    version: 1,
    fingerprint: 'f',
    unchanged: false,
    repos: [
      { id: 'api', label: 'api', remote: null, branch: 'b', base: null, pr: null },
      { id: 'web', label: 'web', remote: null, branch: 'c', base: null, pr: null },
    ],
    nodes,
    edges,
    stats: { modules: 4, concepts: 5, edges: 5, changed: 4, crossRepo: 1 },
  }
}

describe('spec map: what shows', () => {
  it('changed plus one hop, with the modules of the concepts kept', () => {
    const v = visibleIds(shop(), { changedOnly: true, hidden: new Set() })
    expect([...v].sort()).toEqual(['c:api:Order', 'c:api:Product', 'm:api:catalog', 'm:api:orders', 'm:web:checkout'])
  })
  it('everything, minus hidden repos; the selection always shows', () => {
    expect(visibleIds(shop(), { changedOnly: false, hidden: new Set(['web']) }).has('m:web:checkout')).toBe(false)
    expect(visibleIds(shop(), { changedOnly: true, hidden: new Set() }, 'c:api:Note').has('m:api:unrelated')).toBe(true)
  })
  it('uses edges only across repos, changed, or on the selection; never defines', () => {
    const [imp, ref, cross, same, def] = shop().edges!
    expect([imp, ref, cross, same, def].map((e) => edgeShown(e, null))).toEqual([true, true, true, false, false])
    expect(edgeShown(same, 'c:web:Customer')).toBe(true)
  })
  it('neighbours over every edge but defines, both ways', () => {
    const n = neighbours(shop(), 'c:api:Order')
    expect(n.map((x) => [x.node.id, x.out])).toEqual([
      ['c:api:Product', true],
      ['m:web:checkout', false],
    ])
  })
})

describe('spec map: layout', () => {
  it('one band per repo; what a module imports sits in a column to its left', () => {
    const map = shop()
    const l = layoutMap(map, visibleIds(map, { changedOnly: false, hidden: new Set() }))
    expect(l.bands.map((b) => b.repo?.id)).toEqual(['api', 'web'])
    const card = (id: string) => l.cards.find((c) => c.node.id === id)!
    expect(card('m:api:catalog').x).toBeLessThan(card('m:api:orders').x)
    expect(card('m:web:checkout').y).toBeGreaterThan(l.bands[0].y + l.bands[0].h)
    // Rows in definition order; a concept's box is its row.
    expect(card('m:api:catalog').rows.map((r) => r.node.name)).toEqual(['Product', 'Price'])
    expect(l.boxes.get('c:api:Price')).toMatchObject({ y: card('m:api:catalog').y + CARD_HEAD + ROW_H, w: CARD_W })
    // Drawn: imports, refers, the cross-repo use; not the plain use nor defines.
    expect(l.edges.map((e) => e.edge.kind).sort()).toEqual(['imports', 'refers', 'uses'])
    // Deterministic.
    expect(JSON.stringify(layoutMap(map, visibleIds(map, { changedOnly: false, hidden: new Set() })).edges)).toBe(JSON.stringify(l.edges))
  })
  it('a long card lists changed concepts first and counts the rest', () => {
    const map = shop()
    for (let i = 0; i < MAX_ROWS + 5; i++) map.nodes!.push(concept('api', `Extra${String(i).padStart(2, '0')}`, 'catalog', i === MAX_ROWS + 4 ? 'added' : 'same', 10 + i))
    const l = layoutMap(map, visibleIds(map, { changedOnly: false, hidden: new Set() }))
    const card = l.cards.find((c) => c.node.id === 'm:api:catalog')!
    expect(card.rows).toHaveLength(MAX_ROWS)
    expect(card.more).toBe(7)
    expect(card.rows.some((r) => r.node.status === 'added')).toBe(true)
    expect(l.boxes.get(`c:api:Extra${MAX_ROWS + 3}`)).toMatchObject({ h: CARD_HEAD }) // not listed: the card's header
  })
  it('edge paths leave from the facing sides', () => {
    expect(edgePath({ x: 0, y: 0, w: 100, h: 20 }, { x: 300, y: 100, w: 100, h: 20 })).toBe('M100,10 C200,10 200,110 300,110')
    expect(edgePath({ x: 300, y: 0, w: 100, h: 20 }, { x: 0, y: 0, w: 100, h: 20 })).toMatch(/^M300,10 /)
    expect(edgePath({ x: 0, y: 0, w: 100, h: 20 }, { x: 0, y: 100, w: 100, h: 20 })).toMatch(/^M100,10 C\d/)
  })
})

// The agent layer over the shop: a table hung on Order, a service of no repo, a group.
function withAgent(): SpecMapResponse {
  const m = shop()
  const agentNode = (id: string, repo: string | null, kind: SpecMapNode['kind'] = 'table'): SpecMapNode => ({ id: `a:${id}`, kind, repo, name: id, status: 'same', source: 'agent', at: null, text: '', author: 'sess-1', why: 'because' })
  const agentEdge = (id: string, from: string, to: string): SpecMapEdge => ({ id: `ae:${id}`, kind: 'agent', from, to, status: 'same', source: 'agent', crossRepo: false, at: null, label: 'stored in', author: 'sess-1' })
  return {
    ...m,
    nodes: [...(m.nodes ?? []), agentNode('orders-table', 'api'), agentNode('mailer', null, 'service'), agentNode('lonely', 'api')],
    edges: [...(m.edges ?? []), agentEdge('stored', 'c:api:Order', 'a:orders-table'), agentEdge('mails', 'c:web:Customer', 'a:mailer')],
    groups: [{ id: 'g:ordering', label: 'Ordering', kind: 'bounded-context', members: ['c:api:Order', 'a:orders-table'], missing: [], status: 'same', source: 'agent', author: 'sess-1' }],
  }
}

describe('spec map: the agent layer', () => {
  it('shows what the agent hung on shown nodes in Changed; nothing of it when the layer is off', () => {
    const v = visibleIds(withAgent(), { changedOnly: true, hidden: new Set() })
    expect(v.has('a:orders-table')).toBe(true)
    expect(v.has('a:lonely')).toBe(false)
    const all = visibleIds(withAgent(), { changedOnly: false, hidden: new Set() })
    expect(all.has('a:lonely')).toBe(true)
    const off = visibleIds(withAgent(), { changedOnly: false, hidden: new Set(), agent: false })
    expect([...off].some((id) => id.startsWith('a:'))).toBe(false)
    // A hidden repo hides its agent nodes; one of no repo stays.
    const noApi = visibleIds(withAgent(), { changedOnly: false, hidden: new Set(['api']) })
    expect(noApi.has('a:orders-table')).toBe(false)
    expect(noApi.has('a:mailer')).toBe(true)
  })

  it('lays agent nodes in a column of their repo’s band, loose ones in a band of their own, groups around members', () => {
    const map = withAgent()
    const l = layoutMap(map, visibleIds(map, { changedOnly: false, hidden: new Set() }))
    const table = l.agents.find((a) => a.node.id === 'a:orders-table')!
    const api = l.bands.find((b) => b.repo?.id === 'api')!
    expect(table.x).toBeGreaterThanOrEqual(Math.max(...l.cards.filter((c) => c.node.repo === 'api').map((c) => c.x + c.w)))
    expect(table.x + table.w).toBeLessThanOrEqual(api.x + api.w)
    const loose = l.bands.find((b) => b.repo == null)!
    const mailer = l.agents.find((a) => a.node.id === 'a:mailer')!
    expect(mailer.y).toBeGreaterThan(loose.y)
    const g = l.groups[0]
    const order = l.boxes.get('c:api:Order')!
    expect(g.x).toBeLessThan(order.x)
    expect(g.x + g.w).toBeGreaterThan(table.x + table.w)
    const stored = l.edges.find((e) => e.edge.id === 'ae:stored')!
    expect(stored.mid.x).toBeGreaterThan(order.x)
    // The layer off: no groups, no agent edges.
    const off = layoutMap(map, visibleIds(map, { changedOnly: false, hidden: new Set(), agent: false }), null, { agent: false })
    expect(off.groups).toEqual([])
    expect(off.agents).toEqual([])
    expect(off.edges.some((e) => e.edge.kind === 'agent')).toBe(false)
  })

  it('lists agent edges among a node’s neighbours', () => {
    expect(neighbours(withAgent(), 'c:api:Order').map((n) => n.edge.id)).toContain('ae:stored')
  })
})

describe('spec map: the enrich brief', () => {
  it('names the session, the change, the read and write commands with the scope, and the rule', () => {
    const map = { ...shop(), repos: [{ id: 'acme/api', label: 'api', remote: 'acme/api', branch: 'discounts', base: null, pr: { owner: 'acme', repo: 'api', number: 12, title: 'Discounts', body: '', url: 'https://github.com/acme/api/pull/12', state: 'open' as const, headBranch: 'discounts', baseBranch: 'main', headOid: null }, root: '~/Code/project' }] }
    const b = enrichBrief({ id: 'aaaaaaaa-1', map, root: "/x/it's" })
    expect(b.startsWith(ENRICH_MARK)).toBe(true)
    expect(b).toContain("fleet spec-map aaaaaaaa-1 --root '/x/it'\\''s'")
    expect(b).toContain('--annotate -')
    expect(b).toContain('acme/api (branch discounts): PR #12 Discounts https://github.com/acme/api/pull/12')
    expect(b).toContain('"members": ["c:acme/api:Order"')
    expect(b).toContain('Never edit specs, code')
    expect(b).toContain('Do not ask the user anything')
    expect(b.length).toBeLessThan(8000)
    expect(enrichBrief({ id: 'x', map: null, pr: 'acme/api#12' })).toContain('fleet spec-map x --pr acme/api#12 --annotate -')
  })
})
