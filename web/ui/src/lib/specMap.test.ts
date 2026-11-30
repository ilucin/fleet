import { describe, expect, it } from 'vitest'

import type { SpecMapEdge, SpecMapNode, SpecMapResponse } from '@/api/types'

import { CARD_HEAD, CARD_W, COMPACT_AT, ENRICH_MARK, FOCUS_MARK, MAX_COLS, MAX_ROWS, ROW_H, TALK_MARK, edgePath, edgeShown, enrichBrief, freshAgentItems, layoutMap, mapFocus, mapTalkBrief, neighbours, splitMapTalk, stripMapTalk, visibleIds, withMapTalk } from './specMap'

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
    expect(g.x).toBeLessThanOrEqual(order.x + 3) // a run of rows is drawn inside its card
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
    expect(b).toContain(TALK_MARK) // and how to talk about the map afterwards
    expect(b.length).toBeLessThan(8000)
    expect(enrichBrief({ id: 'x', map: null, pr: 'acme/api#12' })).toContain('fleet spec-map x --pr acme/api#12 --annotate -')
  })
})

describe('spec map: groups keep their members together, labels in their own space', () => {
  // api: catalog, orders, payments in one column (none imports another); the group holds catalog
  // and payments but not orders, which sorts between them by name.
  function grouped(): SpecMapResponse {
    const m = shop()
    const nodes = [...(m.nodes ?? []).filter((n) => n.repo !== 'api' || n.id === 'c:api:Product' || n.id === 'c:api:Price' || n.id === 'm:api:catalog' || n.id === 'm:api:orders' || n.id === 'c:api:Order'), mod('api', 'payments'), concept('api', 'Payment', 'payments')]
    return {
      ...m,
      nodes,
      edges: [],
      groups: [
        { id: 'g:money', label: 'Money', kind: 'bounded context', members: ['m:api:catalog', 'm:api:payments'], missing: [], status: 'same', source: 'agent', author: 's' },
        // rows of a card: Price only (Product, line 1, is not a member)
        { id: 'g:pricing', label: 'Pricing', kind: null, members: ['c:api:Price'], missing: [], status: 'same', source: 'agent', author: 's' },
      ],
    }
  }
  it('orders a group’s cards next to each other, and no part covers a non-member', () => {
    const map = grouped()
    const l = layoutMap(map, visibleIds(map, { changedOnly: false, hidden: new Set() }))
    const ys = Object.fromEntries(l.cards.map((c) => [c.node.name, c.y]))
    expect(ys.catalog).toBeLessThan(ys.payments)
    expect(ys.payments).toBeLessThan(ys.orders) // pulled up next to catalog
    const money = l.groups.find((g) => g.group.id === 'g:money')!
    expect(money.parts).toHaveLength(1)
    const part = money.parts[0]
    const orders = l.cards.find((c) => c.node.name === 'orders')!
    expect(part.y + part.h).toBeLessThanOrEqual(orders.y) // ends above orders
    // The label's head is free: the first card starts below it.
    const catalog = l.cards.find((c) => c.node.name === 'catalog')!
    expect(catalog.y - part.y).toBeGreaterThanOrEqual(18)
  })
  it('gives a run of rows its own head inside the card, the card grows by it', () => {
    const map = grouped()
    const l = layoutMap(map, visibleIds(map, { changedOnly: false, hidden: new Set() }))
    const pricing = l.groups.find((g) => g.group.id === 'g:pricing')!
    const part = pricing.parts[0]
    expect(part.inside).toBe(true)
    const price = l.boxes.get('c:api:Price')!
    const product = l.boxes.get('c:api:Product')!
    expect(part.y).toBeGreaterThanOrEqual(product.y + product.h) // below Product, not over it
    expect(price.y - part.y).toBeGreaterThanOrEqual(18)
    const catalog = l.cards.find((c) => c.node.name === 'catalog')!
    expect(catalog.h).toBeGreaterThan(CARD_HEAD + 2 * ROW_H + 18)
  })
  it('without groups the layout is what it was (no heads)', () => {
    const map = { ...grouped(), groups: [] }
    const l = layoutMap(map, visibleIds(map, { changedOnly: false, hidden: new Set() }))
    const col = l.cards.filter((c) => c.node.repo === 'api').map((c) => c.node.name)
    expect(col).toEqual(['catalog', 'orders', 'payments'])
    expect(l.groups).toEqual([])
  })
})

describe('spec map: talking through it', () => {
  it('describes a selected concept, edge and group with ids, repo and file:line', () => {
    const map = withAgent()
    const c = mapFocus(map, 'c:api:Order')!
    expect(c.type).toBe('node')
    expect(c.line.startsWith(FOCUS_MARK)).toBe(true)
    expect(c.line).toContain('concept "Order"')
    expect(c.line).toContain('id c:api:Order')
    expect(c.line).toContain('repo api')
    expect(c.line).toContain('defined in m:api:orders')
    expect(c.line).toContain('status changed')
    expect(c.line).toContain('x.plain:1')
    expect(c.label).toBe('concept Order · api')
    const e = mapFocus(map, 'ae:stored')!
    expect(e.line).toContain('agent edge "Order stored in orders-table"')
    expect(e.line).toContain('from c:api:Order to a:orders-table')
    expect(mapFocus(map, 'uses:m:web:checkout>c:api:Order')!.line).toContain('across repos')
    const g = mapFocus(map, 'g:ordering')!
    expect(g.line).toContain('agent group "Ordering" (bounded-context)')
    expect(g.line).toContain('members Order, orders-table')
    expect(mapFocus(map, 'nope')).toBeNull()
    expect(mapFocus(map, null)).toBeNull()
  })
  it('puts the focus (and the owed brief) in front of a message, and takes them off again', () => {
    const brief = mapTalkBrief({ id: 'sess', root: '/r' })
    expect(brief.startsWith(TALK_MARK)).toBe(true)
    expect(brief).toContain("fleet spec-map sess --root '/r' --annotate -")
    const out = withMapTalk(' why? ', { focus: '[map focus: x]', brief })
    expect(out).toBe(`${brief}\n\n[map focus: x]\nwhy?`)
    expect(stripMapTalk(out)).toBe('why?')
    expect(withMapTalk('why?', { focus: null, brief: null })).toBe('why?')
    expect(withMapTalk('/compact', { focus: '[map focus: x]', brief })).toBe('/compact')
  })
  it('lists what the agent just wrote: new or re-stamped items, a new note; nothing on the first map', () => {
    const a = withAgent()
    const stamped: SpecMapResponse = { ...a, nodes: a.nodes!.map((n) => (n.source === 'agent' ? { ...n, updatedAt: 1 } : n)), edges: a.edges!.map((e) => (e.source === 'agent' ? { ...e, updatedAt: 1 } : e)), groups: a.groups!.map((g) => ({ ...g, updatedAt: 1 })) }
    expect(freshAgentItems(null, stamped).size).toBe(0)
    expect(freshAgentItems(stamped, stamped).size).toBe(0)
    const next: SpecMapResponse = {
      ...stamped,
      nodes: stamped.nodes!.map((n) => (n.id === 'a:mailer' ? { ...n, updatedAt: 2 } : n.id === 'c:api:Product' ? { ...n, notes: [{ id: 'n:x', text: 't', author: 's', updatedAt: 3 }] } : n)),
      edges: [...stamped.edges!, { id: 'ae:new', kind: 'agent', from: 'c:api:Order', to: 'a:mailer', status: 'same', source: 'agent', crossRepo: false, at: null, label: 'mails', author: 's', updatedAt: 4 }],
    }
    expect([...freshAgentItems(stamped, next)].sort()).toEqual(['a:mailer', 'ae:new', 'c:api:Product'])
  })
})

describe('spec map: a sent message in the chat', () => {
  it('splits off the brief, the focus (with its name) and a voice tag', () => {
    const brief = mapTalkBrief({ id: 's' })
    const m = splitMapTalk(`[voice mode] ${brief}\n\n[map focus: concept "Discount" · id c:a:Discount]\nwhy?`)!
    expect(m.tag).toBe('[voice mode] ')
    expect(m.brief).toBe(brief)
    expect(m.name).toBe('Discount')
    expect(m.body).toBe('why?')
    expect(splitMapTalk('[map focus: edge "A uses B"]\nhm')!.brief).toBeNull()
    expect(splitMapTalk('plain text')).toBeNull()
  })
})

describe('spec map: a big map stays usable', () => {
  // One repo, a chain of 14 modules (each requires the one before), 12 concepts each.
  function chain(): SpecMapResponse {
    const nodes: SpecMapNode[] = []
    const edges: SpecMapEdge[] = []
    for (let i = 0; i < 14; i++) {
      nodes.push(mod('r', `m${String(i).padStart(2, '0')}`))
      for (let k = 0; k < 12; k++) nodes.push(concept('r', `C${i}x${k}`, `m${String(i).padStart(2, '0')}`, i === 3 && k === 7 ? 'changed' : 'same', k + 1))
      if (i) edges.push(edge('requires', `m:r:m${String(i).padStart(2, '0')}`, `m:r:m${String(i - 1).padStart(2, '0')}`))
    }
    return { host: 'h', id: 'i', version: 1, fingerprint: 'f', unchanged: false, repos: [{ id: 'r', label: 'r', remote: null, branch: null, base: null, pr: null }], nodes, edges }
  }
  it('wraps deep chains into rows of at most MAX_COLS columns', () => {
    const map = chain()
    const l = layoutMap(map, visibleIds(map, { changedOnly: false, hidden: new Set() }))
    const xs = new Set(l.cards.map((c) => c.x))
    expect(xs.size).toBe(MAX_COLS)
    expect(l.width).toBeLessThan((MAX_COLS + 1) * (CARD_W + 104))
    const m0 = l.cards.find((c) => c.node.name === 'm00')!
    const m6 = l.cards.find((c) => c.node.name === 'm06')!
    expect(m6.x).toBe(m0.x)
    expect(m6.y).toBeGreaterThan(m0.y + m0.h)
  })
  it('lists only what something points at past COMPACT_AT concepts; a card opens and folds', () => {
    const map = chain() // 168 concepts > COMPACT_AT
    expect(168).toBeGreaterThan(COMPACT_AT)
    const v = visibleIds(map, { changedOnly: false, hidden: new Set() })
    const l = layoutMap(map, v)
    const m3 = l.cards.find((c) => c.node.name === 'm03')!
    expect(m3.rows.map((r) => r.node.name)).toEqual(['C3x7'])
    expect(m3.more).toBe(11)
    expect(l.cards.find((c) => c.node.name === 'm05')!.rows).toEqual([])
    // The selection is always listed.
    expect(layoutMap(map, v, 'c:r:C5x2').cards.find((c) => c.node.name === 'm05')!.rows.map((r) => r.node.id)).toEqual(['c:r:C5x2'])
    const open = layoutMap(map, v, null, { expanded: new Set(['m:r:m03']) }).cards.find((c) => c.node.name === 'm03')!
    expect(open.rows).toHaveLength(12)
    expect(open.more).toBe(0)
    expect(open.expanded).toBe(true)
    expect(open.h).toBeGreaterThan(m3.h)
  })
})

describe('spec map: other repos’ specs (providers convention)', () => {
  it('lays a provider module outside the review in a band of its own, after the repos, before the agent’s', () => {
    const m = withAgent()
    const prov: SpecMapNode = { id: 'p:acme/mail:plain/external/send', kind: 'module', repo: null, name: 'plain/external/send', status: 'same', source: 'spec', at: null, text: '', provider: { name: 'mail', repo: 'acme/mail', fetched: false } }
    const map: SpecMapResponse = { ...m, nodes: [...m.nodes!, prov], edges: [...m.edges!, edge('imports', 'm:api:orders', prov.id, 'same', true)] }
    const l = layoutMap(map, visibleIds(map, { changedOnly: false, hidden: new Set() }))
    const kinds = l.bands.map((b) => b.repo?.id ?? b.kind)
    expect(kinds).toEqual(['api', 'web', 'providers', 'agent'])
    const box = l.agents.find((a) => a.node.id === prov.id)!
    expect(box.y).toBeGreaterThan(l.bands[2].y)
    expect(l.edges.some((e) => e.edge.to === prov.id)).toBe(true)
    expect(mapFocus(map, prov.id)!.line).toContain('module of acme/mail (provider mail, not in this review)')
  })
})
