import { describe, expect, it } from 'vitest'

import type { SpecMapEdge, SpecMapNode, SpecMapResponse } from '@/api/types'

import { CARD_HEAD, CARD_W, MAX_ROWS, ROW_H, edgePath, edgeShown, layoutMap, neighbours, visibleIds } from './specMap'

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
    expect(l.bands.map((b) => b.repo.id)).toEqual(['api', 'web'])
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
