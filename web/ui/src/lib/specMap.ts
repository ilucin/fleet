/**
 * The review's Map view, as data: which spec map items show (filters, the selection) and where
 * they go. One band per repo, stacked; in a band, module cards in columns by import depth (what a
 * module imports / requires sits to its left), each card listing the concepts it defines as rows.
 * Pure and deterministic: the same map and filter give the same layout.
 */
import type { SpecMapEdge, SpecMapGroup, SpecMapNode, SpecMapRepo, SpecMapResponse, SpecMapStatus } from '@/api/types'

export interface MapFilter {
  /** only what changed, plus one hop */
  changedOnly: boolean
  /** repo ids not drawn */
  hidden: ReadonlySet<string>
  /** the agent layer (its nodes, edges, groups, notes) is drawn; default true */
  agent?: boolean
}

/** An item of the agent layer (not built from the specs). */
export const isAgent = (x: { source: string }) => x.source === 'agent'

export const CARD_W = 248
export const CARD_HEAD = 46
export const ROW_H = 22
export const CARD_PAD = 8
const COL_GAP = 104
const CARD_GAP = 22
const BAND_HEAD = 40
const BAND_PAD = 20
const BAND_GAP = 56
/** A card lists at most this many concepts (changed ones first); the rest is "+N more". */
export const MAX_ROWS = 30
/** A band shows at most this many import-depth columns side by side; deeper ones wrap below. */
export const MAX_COLS = 6
const WRAP_GAP = 72
/** More concepts than this on the map: cards list only the concepts something points at. */
export const COMPACT_AT = 150
/** An agent node's box. */
export const AGENT_W = 200
export const AGENT_H = 46
const AGENT_GAP = 14
/** Agent nodes outside every repo: columns of at most this many. */
const AGENT_COL = 6
const GROUP_PAD = 8
/** The head above a run of a group's cards / agent nodes: the group's label. */
const GROUP_HEAD = 18
/** The head above a run of a group's rows in a card. */
const GROUP_HEAD_IN = 18

export interface Box {
  x: number
  y: number
  w: number
  h: number
}

export interface RowLayout extends Box {
  node: SpecMapNode
}

export interface CardLayout extends Box {
  node: SpecMapNode
  rows: RowLayout[]
  /** concepts of the module not listed (a "+N more" row opens the card) */
  more: number
  /** opened: every concept listed, a "fewer" row folds it again */
  expanded?: boolean
}

export interface BandLayout extends Box {
  /** null: a band of nodes that belong to no reviewed repo (`kind` says which) */
  repo: SpecMapRepo | null
  /** a repo-less band: other repos' specs a reviewed one names (`providers`), or the agent's nodes */
  kind?: 'providers' | 'agent'
}

export interface AgentLayout extends Box {
  node: SpecMapNode
}

/** A run of a group's members that sit together (cards of a column, rows of a card), with the head its label goes in. */
export interface GroupPart extends Box {
  /** the part has a head for the group's label */
  label: boolean
  /** drawn inside a card (rows), so over the card's fill */
  inside: boolean
}

export interface GroupLayout extends Box {
  group: SpecMapGroup
  /** where it is drawn: the box above is only their bounds */
  parts: GroupPart[]
}

export interface EdgeLayout {
  edge: SpecMapEdge
  d: string
  /** the curve's middle (where an agent edge's label goes) */
  mid: { x: number; y: number }
}

export interface MapLayout {
  bands: BandLayout[]
  cards: CardLayout[]
  /** the agent layer's nodes, and modules of provider repos outside the review (`node.provider`) */
  agents: AgentLayout[]
  /** the agent layer's groups, as regions around their drawn members */
  groups: GroupLayout[]
  edges: EdgeLayout[]
  /** every drawn node's box (a concept not listed on its card: the card's header) */
  boxes: Map<string, Box>
  width: number
  height: number
}

const LINK_KINDS = new Set(['refers', 'uses', 'imports', 'requires', 'agent'])
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

/** The items a filter keeps: everything in the shown repos, or what changed plus one hop (and the modules of the concepts kept). */
export function visibleIds(map: SpecMapResponse, filter: MapFilter, keep: string | null = null): Set<string> {
  const agent = filter.agent !== false
  const nodes = (map.nodes ?? []).filter((n) => (n.repo == null || !filter.hidden.has(n.repo)) && (agent || !isAgent(n)))
  const byId = new Map(nodes.map((n) => [n.id, n]))
  const edges = (map.edges ?? []).filter((e) => byId.has(e.from) && byId.has(e.to) && (agent || !isAgent(e)))
  let out: Set<string>
  if (!filter.changedOnly) out = new Set(byId.keys())
  else {
    // What changed shows. Its neighbours show too, but only around changed concepts and modules
    // added or removed: an edited module or a changed edge would otherwise pull in everything a
    // module mentions.
    const seeds = new Set(nodes.filter((n) => n.status !== 'same' && !(n.kind === 'module' && n.status === 'changed')).map((n) => n.id))
    out = new Set([...seeds, ...nodes.filter((n) => n.status !== 'same').map((n) => n.id)])
    for (const e of edges) {
      if (e.status === 'same' || e.kind === 'defines') continue
      out.add(e.from)
      out.add(e.to)
    }
    for (const e of edges) {
      if (!LINK_KINDS.has(e.kind)) continue
      if (seeds.has(e.from)) out.add(e.to)
      if (seeds.has(e.to)) out.add(e.from)
    }
    // What the agent hung on a shown node shows with it.
    for (const e of edges) {
      if (!isAgent(e)) continue
      if (out.has(e.from) && isAgent(byId.get(e.to)!)) out.add(e.to)
      if (out.has(e.to) && isAgent(byId.get(e.from)!)) out.add(e.from)
    }
  }
  if (keep && byId.has(keep)) out.add(keep)
  for (const id of [...out]) {
    const m = byId.get(id)?.module
    if (m && byId.has(m)) out.add(m)
  }
  return out
}

/** A node's neighbours over every edge but `defines`, for the side panel: the other end, the edge, which way it points. */
export function neighbours(map: SpecMapResponse, id: string): { edge: SpecMapEdge; node: SpecMapNode; out: boolean }[] {
  const byId = new Map((map.nodes ?? []).map((n) => [n.id, n]))
  const res: { edge: SpecMapEdge; node: SpecMapNode; out: boolean }[] = []
  for (const e of map.edges ?? []) {
    if (e.kind === 'defines') continue
    const other = e.from === id ? e.to : e.to === id ? e.from : null
    const node = other ? byId.get(other) : undefined
    if (node) res.push({ edge: e, node, out: e.from === id })
  }
  return res
}

/** Whether an edge is drawn: links between cards and the agent's always; `uses` only across repos, when changed, or on the selection. */
export function edgeShown(e: SpecMapEdge, selected: string | null): boolean {
  if (e.kind === 'defines') return false
  if (isAgent(e)) return true
  if (e.kind !== 'uses') return true
  return e.crossRepo || e.status !== 'same' || e.from === selected || e.to === selected
}

const statusRank: Record<SpecMapStatus, number> = { added: 0, changed: 0, removed: 0, same: 1 }

/** A cubic between two boxes, leaving and entering on the sides that face each other (a loop on the right within a column). */
export function edgePath(a: Box, b: Box): string {
  const ay = a.y + a.h / 2
  const by = b.y + b.h / 2
  let sx: number, ex: number, c1: number, c2: number
  if (b.x >= a.x + a.w) {
    sx = a.x + a.w
    ex = b.x
    const dx = Math.max(40, (ex - sx) / 2)
    c1 = sx + dx
    c2 = ex - dx
  } else if (b.x + b.w <= a.x) {
    sx = a.x
    ex = b.x + b.w
    const dx = Math.max(40, (sx - ex) / 2)
    c1 = sx - dx
    c2 = ex + dx
  } else {
    sx = a.x + a.w
    ex = b.x + b.w
    const dx = 28 + Math.min(80, Math.abs(by - ay) * 0.2)
    c1 = Math.max(sx, ex) + dx
    c2 = c1
  }
  const r = (v: number) => Math.round(v * 10) / 10
  return `M${r(sx)},${r(ay)} C${r(c1)},${r(ay)} ${r(c2)},${r(by)} ${r(ex)},${r(by)}`
}

/** Columns by import depth: a module's column is one past the deepest module it imports / requires (cycles cut). */
function depths(ids: string[], deps: Map<string, string[]>): Map<string, number> {
  const depth = new Map<string, number>()
  const visiting = new Set<string>()
  const visit = (id: string): number => {
    const known = depth.get(id)
    if (known != null) return known
    if (visiting.has(id)) return 0
    visiting.add(id)
    let d = 0
    for (const t of deps.get(id) ?? []) d = Math.max(d, visit(t) + 1)
    visiting.delete(id)
    depth.set(id, d)
    return d
  }
  for (const id of ids) visit(id)
  return depth
}

/** A cubic's point at t = 0.5 (the path edgePath draws). */
function midOf(d: string): { x: number; y: number } {
  const n = d.match(/-?\d+(?:\.\d+)?/g)?.map(Number) ?? []
  if (n.length < 8) return { x: 0, y: 0 }
  const [x0, y0, x1, y1, x2, y2, x3, y3] = n
  const r = (v: number) => Math.round(v * 10) / 10
  return { x: r((x0 + 3 * x1 + 3 * x2 + x3) / 8), y: r((y0 + 3 * y1 + 3 * y2 + y3) / 8) }
}

/**
 * The group each node is laid out with: the first group (in the map's order) that lists it. A
 * group's members are kept together in their column / card, behind a head that holds its label.
 */
function primaryGroups(map: SpecMapResponse, agent: boolean): Map<string, string> {
  const out = new Map<string, string>()
  if (!agent) return out
  for (const g of map.groups ?? []) for (const m of g.members) if (!out.has(m)) out.set(m, g.id)
  return out
}

/** What a compact card still lists: concepts that changed, are selected (or an end of the selected edge), sit in a group, carry notes, or end an agent, cross-repo or changed edge. */
export function salientConcepts(map: SpecMapResponse, selected: string | null, agent = true): Set<string> {
  const out = new Set<string>()
  for (const n of map.nodes ?? []) if (n.kind === 'concept' && (n.status !== 'same' || n.id === selected || (agent && n.notes?.length))) out.add(n.id)
  for (const e of map.edges ?? []) {
    if (e.id === selected || (e.kind !== 'defines' && ((agent && isAgent(e)) || e.crossRepo || e.status !== 'same'))) {
      out.add(e.from)
      out.add(e.to)
    }
  }
  if (agent) for (const g of map.groups ?? []) for (const m of g.members) out.add(m)
  return out
}

/** Stable reorder: items of one group follow each other, at the place of the group's first item. */
function clusterBy<T>(items: T[], key: (t: T) => string | null | undefined): T[] {
  const first = new Map<string, number>()
  const at = items.map((t, i) => {
    const k = key(t)
    if (!k) return i
    if (!first.has(k)) first.set(k, i)
    return first.get(k)!
  })
  return items
    .map((t, i) => ({ t, i, at: at[i] }))
    .sort((a, b) => a.at - b.at || a.i - b.i)
    .map((x) => x.t)
}

/** Lay the visible part of the map out. `selected` is always listed on its card. `agent`: draw the agent layer's groups. */
export function layoutMap(
  map: SpecMapResponse,
  visible: Set<string>,
  selected: string | null = null,
  { agent = true, expanded = new Set<string>(), compact: compactOpt }: { agent?: boolean; expanded?: ReadonlySet<string>; compact?: boolean } = {},
): MapLayout {
  const nodes = (map.nodes ?? []).filter((n) => visible.has(n.id))
  const edges = map.edges ?? []
  const compact = compactOpt ?? nodes.filter((n) => n.kind === 'concept').length > COMPACT_AT
  const salient = compact ? salientConcepts(map, selected, agent) : new Set<string>()
  const bands: BandLayout[] = []
  const cards: CardLayout[] = []
  const agents: AgentLayout[] = []
  const repoIds = new Set((map.repos ?? []).map((r) => r.id))
  const primary = primaryGroups(map, agent)
  const groupOf = (id: string) => primary.get(id) ?? null
  const agentNodes = nodes.filter((n) => isAgent(n)).sort((a, b) => cmp(a.name, b.name) || cmp(a.id, b.id))
  const boxes = new Map<string, Box>()
  const conceptsOf = new Map<string, SpecMapNode[]>()
  for (const n of nodes) if (n.kind === 'concept' && n.module) conceptsOf.set(n.module, [...(conceptsOf.get(n.module) ?? []), n])
  const allConcepts = new Map<string, number>()
  for (const n of map.nodes ?? []) if (n.kind === 'concept' && n.module) allConcepts.set(n.module, (allConcepts.get(n.module) ?? 0) + 1)
  // Each run of a group's members (in a column, or rows of a card) becomes a labelled part.
  const parts = new Map<string, GroupPart[]>()
  const addPart = (g: string, p: GroupPart) => parts.set(g, [...(parts.get(g) ?? []), p])

  /** Stack items from `top`, with a group head before each run of one group's items: their y, where the stack ends, the runs' parts. */
  const stack = <T,>(items: T[], top: number, x: number, w: number, heightOf: (t: T, i: number) => number, gap: number, groupOfItem: (t: T) => string | null, inside: boolean) => {
    const pad = inside ? 3 : GROUP_PAD
    const out: { g: string; part: GroupPart }[] = []
    const ys: number[] = []
    let cy = top
    let run: { g: string; y: number } | null = null
    const close = () => {
      if (!run) return
      const end = cy - gap + pad // the run's last item, padded
      out.push({ g: run.g, part: { x: inside ? x + 3 : x - pad, y: run.y, w: inside ? w - 6 : w + pad * 2, h: end - run.y, label: true, inside } })
      cy = end + gap
      run = null
    }
    items.forEach((t, i) => {
      const g = groupOfItem(t)
      if (run && run.g !== g) close()
      if (g && !run) {
        run = { g, y: cy }
        cy += inside ? GROUP_HEAD_IN : GROUP_HEAD + pad
      }
      ys.push(cy)
      cy += heightOf(t, i) + gap
    })
    close()
    return { ys, end: items.length ? cy - gap : top, parts: out }
  }
  const keep = (r: { parts: { g: string; part: GroupPart }[] }) => {
    for (const { g, part } of r.parts) addPart(g, part)
  }

  let y = 0
  let width = 0
  for (const repo of map.repos ?? []) {
    const mods = nodes.filter((n) => n.repo === repo.id && n.kind === 'module' && !isAgent(n)).sort((a, b) => cmp(a.id, b.id))
    const extra = clusterBy(
      agentNodes.filter((n) => n.repo === repo.id),
      (n) => groupOf(n.id),
    )
    if (!mods.length && !extra.length) continue
    const ids = new Set(mods.map((m) => m.id))
    const deps = new Map<string, string[]>()
    for (const e of edges) if ((e.kind === 'imports' || e.kind === 'requires') && ids.has(e.from) && ids.has(e.to)) deps.set(e.from, [...(deps.get(e.from) ?? []), e.to])
    const depth = depths(
      mods.map((m) => m.id),
      deps,
    )
    const columns: SpecMapNode[][] = []
    for (const m of mods) (columns[depth.get(m.id) ?? 0] ??= []).push(m)
    // Order within a column: by the mean position of what it depends on, then by name; a group's cards together.
    const pos = new Map<string, number>()
    columns.forEach((col, ci) => {
      if (ci > 0) {
        const bary = (m: SpecMapNode) => {
          const ps = (deps.get(m.id) ?? []).map((t) => pos.get(t)).filter((p): p is number => p != null)
          return ps.length ? ps.reduce((s, p) => s + p, 0) / ps.length : Number.POSITIVE_INFINITY
        }
        col.sort((a, b) => bary(a) - bary(b) || cmp(a.name, b.name))
      }
      columns[ci] = clusterBy(col, (m) => groupOf(m.id))
      columns[ci].forEach((m, i) => pos.set(m.id, i))
    })
    const top = y + BAND_HEAD
    let bottom = top
    // Deep import chains wrap: at most MAX_COLS columns side by side, the next ones below.
    let rowTop = top
    let rowBottom = top
    columns.forEach((col, ci) => {
      if (ci > 0 && ci % MAX_COLS === 0) {
        rowTop = rowBottom + WRAP_GAP
        rowBottom = rowTop
      }
      const x = BAND_PAD + (ci % MAX_COLS) * (CARD_W + COL_GAP)
      // Each card's rows first (their height depends on the group heads among them).
      const planned = (col ?? []).map((m) => {
        const all = (conceptsOf.get(m.id) ?? []).slice().sort((a, b) => (a.at?.line ?? 0) - (b.at?.line ?? 0) || cmp(a.name, b.name))
        let concepts = all
        const open = expanded.has(m.id)
        // Compact (a big map): only the concepts something points at; the rest behind "+N more".
        if (compact && !open) concepts = concepts.filter((c) => salient.has(c.id))
        if (!open && concepts.length > MAX_ROWS) {
          const keep = new Set(
            concepts
              .slice()
              .sort((a, b) => (a.id === selected ? -1 : b.id === selected ? 1 : statusRank[a.status] - statusRank[b.status]))
              .slice(0, MAX_ROWS)
              .map((c) => c.id),
          )
          concepts = concepts.filter((c) => keep.has(c.id))
        }
        const cardGroup = groupOf(m.id)
        // A row in its card's own group needs no region of its own.
        const rowGroup = (c: SpecMapNode) => {
          const g = groupOf(c.id)
          return g && g !== cardGroup ? g : null
        }
        concepts = clusterBy(concepts, rowGroup)
        const more = (allConcepts.get(m.id) ?? 0) - concepts.length
        // An opened card that would fold some away gets a "fewer" row instead.
        const fold = open && ((compact && all.some((c) => !salient.has(c.id))) || all.length > MAX_ROWS)
        return { m, concepts, more, rowGroup, footer: more > 0 || fold }
      })
      // A card's height counts the group heads among its rows.
      const heights = planned.map((p) => CARD_HEAD + (stack(p.concepts, 0, 0, CARD_W, () => ROW_H, 0, p.rowGroup, true).end) + (p.footer ? ROW_H : 0) + CARD_PAD)
      const placed = stack(planned, rowTop, x, CARD_W, (_p, i) => heights[i], CARD_GAP, (p) => groupOf(p.m.id), false)
      keep(placed)
      planned.forEach((p, i) => {
        const cy = placed.ys[i]
        const rowsAt = stack(p.concepts, cy + CARD_HEAD, x, CARD_W, () => ROW_H, 0, p.rowGroup, true)
        keep(rowsAt)
        const rows: RowLayout[] = p.concepts.map((c, ri) => ({ node: c, x, y: rowsAt.ys[ri], w: CARD_W, h: ROW_H }))
        const card: CardLayout = { node: p.m, x, y: cy, w: CARD_W, h: heights[i], rows, more: p.more, expanded: expanded.has(p.m.id) && p.footer && p.more === 0 }
        cards.push(card)
        boxes.set(p.m.id, { x, y: cy, w: CARD_W, h: CARD_HEAD })
        for (const r of rows) boxes.set(r.node.id, r)
        for (const c of conceptsOf.get(p.m.id) ?? []) if (!boxes.has(c.id)) boxes.set(c.id, { x, y: cy, w: CARD_W, h: CARD_HEAD })
      })
      rowBottom = Math.max(rowBottom, placed.end)
      bottom = Math.max(bottom, placed.end)
    })
    // The agent's nodes of this repo: one more column on the right.
    let w = BAND_PAD * 2 + Math.min(columns.length, MAX_COLS) * (CARD_W + COL_GAP) - COL_GAP
    if (extra.length) {
      const x = columns.length ? w - BAND_PAD + COL_GAP : BAND_PAD
      const placed = stack(extra, top, x, AGENT_W, () => AGENT_H, AGENT_GAP, (n) => groupOf(n.id), false)
      keep(placed)
      extra.forEach((n, i) => {
        const box = { node: n, x, y: placed.ys[i], w: AGENT_W, h: AGENT_H }
        agents.push(box)
        boxes.set(n.id, box)
      })
      bottom = Math.max(bottom, placed.end)
      w = x + AGENT_W + BAND_PAD
    }
    bands.push({ repo, x: 0, y, w, h: bottom - y + BAND_PAD })
    width = Math.max(width, w)
    y = bottom + BAND_PAD + BAND_GAP
  }
  // Nodes of no (shown) repo, each kind in a band of its own, in columns of at most AGENT_COL:
  // other repos' specs the reviewed ones name (providers convention), then the agent's.
  const looseBand = (list: SpecMapNode[], kind: 'providers' | 'agent') => {
    if (!list.length) return
    const top = y + BAND_HEAD
    let bottom = top
    const cols: SpecMapNode[][] = []
    list.forEach((n, i) => (cols[Math.floor(i / AGENT_COL)] ??= []).push(n))
    cols.forEach((col, ci) => {
      const x = BAND_PAD + ci * (AGENT_W + COL_GAP / 2)
      const placed = stack(col, top, x, AGENT_W, () => AGENT_H, AGENT_GAP, (n) => groupOf(n.id), false)
      keep(placed)
      col.forEach((n, i) => {
        const box = { node: n, x, y: placed.ys[i], w: AGENT_W, h: AGENT_H }
        agents.push(box)
        boxes.set(n.id, box)
      })
      bottom = Math.max(bottom, placed.end)
    })
    const w = BAND_PAD * 2 + cols.length * (AGENT_W + COL_GAP / 2) - COL_GAP / 2
    bands.push({ repo: null, kind, x: 0, y, w, h: bottom - y + BAND_PAD })
    width = Math.max(width, w)
    y = bottom + BAND_PAD + BAND_GAP
  }
  looseBand(
    nodes.filter((n) => n.provider && !isAgent(n)).sort((a, b) => cmp(a.provider!.repo, b.provider!.repo) || cmp(a.name, b.name)),
    'providers',
  )
  looseBand(
    clusterBy(
      agentNodes.filter((n) => n.repo == null || !repoIds.has(n.repo)),
      (n) => groupOf(n.id),
    ),
    'agent',
  )
  // Groups: their parts (laid out above), plus an outline around each member laid out with another group.
  const groups: GroupLayout[] = []
  if (agent)
    for (const g of map.groups ?? []) {
      const ps = [...(parts.get(g.id) ?? [])]
      for (const m of g.members) {
        if (groupOf(m) === g.id) continue
        const b = boxes.get(m)
        if (b) ps.push({ x: b.x - 2, y: b.y - 2, w: b.w + 4, h: b.h + 4, label: false, inside: true })
      }
      if (!ps.length) continue
      const x0 = Math.min(...ps.map((b) => b.x))
      const y0 = Math.min(...ps.map((b) => b.y))
      const x1 = Math.max(...ps.map((b) => b.x + b.w))
      const y1 = Math.max(...ps.map((b) => b.y + b.h))
      groups.push({ group: g, x: x0, y: y0, w: x1 - x0, h: y1 - y0, parts: ps })
    }
  const drawn: EdgeLayout[] = []
  for (const e of edges) {
    if (!edgeShown(e, selected)) continue
    if (isAgent(e) && !agent) continue
    const a = boxes.get(e.from)
    const b = boxes.get(e.to)
    if (!a || !b || a === b) continue
    const d = edgePath(a, b)
    drawn.push({ edge: e, d, mid: midOf(d) })
  }
  return { bands, cards, agents, groups, edges: drawn, boxes, width, height: Math.max(0, y - BAND_GAP) }
}

/** The short name of a module (its file name) and where it lives. */
export function moduleParts(name: string): { dir: string; base: string } {
  const i = name.lastIndexOf('/')
  return i < 0 ? { dir: '', base: name } : { dir: name.slice(0, i + 1), base: name.slice(i + 1) }
}

/** A text cut to fit `max` characters (an ellipsis when cut). */
export function clip(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, Math.max(1, max - 1))}…` : s
}

/** The marker an enrich session's first prompt starts with. */
export const ENRICH_MARK = '[spec map enrich]'

/**
 * The first prompt of an enrich session (the Map's Enrich button): what to add to the map, how
 * to read it and write the agent layer (`fleet spec-map`), and the rule — annotations only.
 * `root` / `pr`: the reviewer's scope, passed on to every command.
 */
export function enrichBrief({ id, map, root = null, pr = null }: { id: string; map: SpecMapResponse | null; root?: string | null; pr?: string | null }): string {
  const scope = root ? ` --root '${root.replace(/'/g, `'\\''`)}'` : pr ? ` --pr ${pr}` : ''
  const repos = (map?.repos ?? []).filter((r) => !r.error)
  const change = repos.length
    ? repos
        .map((r) => `- ${r.id}${r.branch ? ` (branch ${r.branch})` : ''}${r.pr ? `: PR #${r.pr.number} ${r.pr.title} ${r.pr.url}` : ''}${r.root ? ` — checkout ${r.root}` : ''}`)
        .join('\n')
    : '- (see the map)'
  const repo = repos[0]?.id ?? '<repo>'
  return `${ENRICH_MARK} Enrich the spec map of session ${id}: the PlainLang (.plain) specs of the change it works on, drawn as one graph in Fleet's review Map.

Goal: someone reviewing this change should understand the whole solution from the map. The map is built from the specs alone (modules, the concepts they define, how they refer to each other), so it misses what the specs imply but do not name. Fill that in: the bounded contexts or subsystems (groups), the tables, services, queues, external systems and actors (nodes), the relations between them with a short label (edges), and notes where something on an existing node or edge is important and not obvious. Read the specs, the code and the PRs to know what is real; prefer a few clear items over many.

The change:
${change}

Read the map: \`fleet spec-map ${id}${scope} --changed\` (what the change touched, start there), \`--node <id>\` (one item and its neighbours), no flag for all of it (large on a big change); add --json for every field. Ids: modules m:<repo>:<path>, concepts c:<repo>:<Name>, your own nodes a:<id>.

Write the agent layer with a JSON patch on stdin:
fleet spec-map ${id}${scope} --annotate - <<'JSON'
{"upsert": {
  "groups": [{"id": "ordering", "label": "Ordering", "kind": "bounded context", "members": ["c:${repo}:Order", "a:orders-table"], "why": "…"}],
  "nodes": [{"id": "orders-table", "kind": "table", "name": "orders", "repo": "${repo}", "text": "…", "status": "added", "why": "…"}],
  "edges": [{"id": "order-stored", "from": "c:${repo}:Order", "to": "a:orders-table", "label": "stored in", "why": "…"}],
  "notes": [{"id": "order-total", "on": "c:${repo}:Order", "text": "…", "why": "…"}]},
 "remove": {"nodes": ["an-old-id"]}}
JSON
- ids are your own short slugs; an upsert with the same id updates the item. "replace": true clears all your items first.
- node kind: service, table, external, queue, actor, ui, job, concept or other; "repo" is a repo id from the map (leave it out for something outside every repo).
- "status" (optional): what this change does to the item — added, changed, removed or same.
- "why": where you saw it (a file, a spec, the PR), one sentence.
- The command lists items that point at ids the map does not have: fix them.

Rules: write only through \`fleet spec-map … --annotate\`. Never edit specs, code or any other file, never commit, push or comment on a PR. Do not ask the user anything: decide and enrich. When you are done, run \`fleet done --note "<what you added>"\` and end with a short summary.

After that the user may talk to you about the map from its chat ("do not ask" was for the enrich job only; then answer and ask freely):
${mapTalkBrief({ id, root, pr })}`
}

// --- talking through the map -----------------------------------------------------------------

/** What is selected on the map, as the chat shows it and as each message carries it. */
export interface MapFocus {
  id: string
  type: 'node' | 'edge' | 'group'
  /** short, for the chip: "concept Discount · acme/api" */
  label: string
  /** the line a message starts with: `[map focus: …]` */
  line: string
}

/** The line every message about the map starts with while something is selected. */
export const FOCUS_MARK = '[map focus:'

const short = (s: string, max = 160) => clip(s.replace(/\s+/g, ' ').trim(), max)
const where = (at: SpecMapNode['at']) => (at ? ` · ${at.path}:${at.line}${at.side === 'base' ? ' (base, removed)' : ''}` : '')

/**
 * The selection `id` (a node, an edge or a group) as a focus: enough for an agent to look it up with
 * `fleet spec-map` (ids, repo, file and line) and to know what it is without looking (kind, name,
 * status, label). null when the map has no such item.
 */
export function mapFocus(map: SpecMapResponse, id: string | null): MapFocus | null {
  if (!id) return null
  const byId = new Map((map.nodes ?? []).map((n) => [n.id, n]))
  const nodeName = (n: SpecMapNode | undefined, fallback: string) => (n ? (n.kind === 'module' && !isAgent(n) ? `${n.name}.plain` : n.name) : fallback)
  const node = byId.get(id)
  if (node) {
    const agentNode = isAgent(node)
    const module = node.module ? byId.get(node.module) : undefined
    const bits = [
      `${agentNode ? `agent ${node.kind}` : node.kind} "${nodeName(node, id)}"`,
      `id ${id}`,
      node.repo ? `repo ${node.repo}` : node.provider ? `module of ${node.provider.repo} (provider ${node.provider.name}, not in this review)` : agentNode ? 'outside the repos' : '',
      module ? `defined in ${module.id}` : '',
      node.status !== 'same' ? `status ${node.status}` : '',
    ].filter(Boolean)
    return {
      id,
      type: 'node',
      label: `${agentNode ? node.kind : node.kind === 'module' ? 'module' : 'concept'} ${node.kind === 'module' && !agentNode ? moduleParts(node.name).base : node.name}${node.repo ? ` · ${node.repo}` : ''}`,
      line: `${FOCUS_MARK} ${bits.join(' · ')}${where(node.at)}]`,
    }
  }
  const edge = (map.edges ?? []).find((e) => e.id === id)
  if (edge) {
    const from = nodeName(byId.get(edge.from), edge.from)
    const to = nodeName(byId.get(edge.to), edge.to)
    const rel = edge.kind === 'agent' ? (edge.label ?? 'linked to') : edge.kind
    const bits = [
      `${edge.kind === 'agent' ? 'agent edge' : 'edge'} "${from} ${rel} ${to}"`,
      `id ${id}`,
      `from ${edge.from} to ${edge.to}`,
      edge.crossRepo ? 'across repos' : '',
      edge.via?.length ? `via ${edge.via.join(', ')}` : '',
      edge.status !== 'same' ? `status ${edge.status}` : '',
    ].filter(Boolean)
    return { id, type: 'edge', label: `${from} ${rel} ${to}`, line: `${FOCUS_MARK} ${bits.join(' · ')}${where(edge.at)}]` }
  }
  const group = (map.groups ?? []).find((g) => g.id === id)
  if (group) {
    const members = group.members.map((m) => nodeName(byId.get(m), m))
    const bits = [`agent group "${group.label}"${group.kind ? ` (${group.kind})` : ''}`, `id ${id}`, `members ${short(members.join(', '), 200)}`]
    return { id, type: 'group', label: `${group.kind ?? 'group'} ${group.label}`, line: `${FOCUS_MARK} ${bits.join(' · ')}]` }
  }
  return null
}

/** The marker of the brief a session gets before the first message about the map. */
export const TALK_MARK = '[spec map talk]'

/**
 * How to read `[map focus: …]` and how to change the map: sent once (per session, on this device)
 * ahead of the first message from the Map view's chat; an enrich session has it in its first prompt.
 */
export function mapTalkBrief({ id, root = null, pr = null }: { id: string; root?: string | null; pr?: string | null }): string {
  const scope = root ? ` --root '${root.replace(/'/g, `'\\''`)}'` : pr ? ` --pr ${pr}` : ''
  return `${TALK_MARK} I'm looking at the spec map of session ${id} in Fleet's review (the PlainLang specs of the change as a graph, plus the agent layer) and talk to you about it. A message may start with ${FOCUS_MARK} …] — the item I selected on the map (its id, kind, repo, file:line); "this", "here", "it" mean that item. Look it up with \`fleet spec-map ${id}${scope} --node <its id>\` (it and its neighbours; --depth 2 for more, --changed for what the change touched, no flag for the whole map, which can be large; --json for every field) and the files it points at. Answer briefly, as in a conversation. When I ask to add, change or remove something on the map (a node, a labelled edge, a group, a note), do it yourself right away with \`fleet spec-map ${id}${scope} --annotate -\` and a JSON patch on stdin ({"upsert": {"nodes"|"edges"|"groups"|"notes": [...]}, "remove": {...}}; \`fleet spec-map --help\` shows the shape; add "force": true to change an item another session wrote); the map shows it within seconds. Never edit specs or code for a map request unless I say so.`
}

/** `text` as sent from the Map view: the focus line first (not on slash commands), the brief before it when still owed. */
export function withMapTalk(text: string, { focus, brief }: { focus: string | null; brief: string | null }): string {
  const t = text.trim()
  if (!t || t.startsWith('/')) return t
  const body = focus ? `${focus}\n${t}` : t
  return brief ? `${brief}\n\n${body}` : body
}

/** What withMapTalk added, taken off again (a message brought back to the composer). */
export function stripMapTalk(text: string): string {
  let t = text
  if (t.startsWith(TALK_MARK)) {
    const i = t.indexOf('\n\n')
    t = i < 0 ? '' : t.slice(i + 2)
  }
  if (t.startsWith(FOCUS_MARK)) {
    const i = t.indexOf('\n')
    t = i < 0 ? '' : t.slice(i + 1)
  }
  return t
}

/**
 * The agent items a new map has that the previous one did not, or changed since (their
 * `updatedAt`, or a note on them): what the agent just wrote, to light up for a moment.
 * Nothing on the first map (`prev` null), so a page load does not flash everything.
 */
export function freshAgentItems(prev: SpecMapResponse | null, next: SpecMapResponse): Set<string> {
  const out = new Set<string>()
  if (!prev) return out
  const stamp = (x: { updatedAt?: number; notes?: { updatedAt?: number }[] }) => Math.max(x.updatedAt ?? 0, ...(x.notes ?? []).map((n) => n.updatedAt ?? 0))
  const seen = new Map<string, number>()
  for (const x of [...(prev.nodes ?? []), ...(prev.edges ?? []), ...(prev.groups ?? [])]) seen.set(x.id, stamp(x))
  for (const x of [...(next.nodes ?? []), ...(next.edges ?? []), ...(next.groups ?? [])]) {
    const s = stamp(x)
    if (!s) continue // spec items carry no stamp (unless noted)
    const before = seen.get(x.id)
    if (before == null || before !== s) out.add(x.id)
  }
  return out
}

/** localStorage: this session already has the map talk brief (sent from the Map's chat, or in its enrich prompt). */
export const mapTalkKey = (host: string, id: string) => `fleet.mapTalk.${host}/${id}`

/**
 * A sent message's map parts, for the chat to show compactly: the brief (if it went with it), the
 * focus line and its quoted name, the text itself. null for a message without either. A leading
 * `[voice mode] ` tag is kept on `tag`.
 */
export function splitMapTalk(text: string): { tag: string; brief: string | null; focus: string | null; name: string | null; body: string } | null {
  const m = text.match(/^(\[voice mode\] )?/)
  const tag = m?.[1] ?? ''
  const rest = text.slice(tag.length)
  if (!rest.startsWith(TALK_MARK) && !rest.startsWith(FOCUS_MARK)) return null
  let brief: string | null = null
  let t = rest
  if (t.startsWith(TALK_MARK)) {
    const i = t.indexOf('\n\n')
    brief = i < 0 ? t : t.slice(0, i)
    t = i < 0 ? '' : t.slice(i + 2)
  }
  let focus: string | null = null
  if (t.startsWith(FOCUS_MARK)) {
    const i = t.indexOf('\n')
    focus = i < 0 ? t : t.slice(0, i)
    t = i < 0 ? '' : t.slice(i + 1)
  }
  const name = focus?.match(/"([^"]*)"/)?.[1] ?? null
  return { tag, brief, focus, name, body: t }
}
