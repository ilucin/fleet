/**
 * The review's Map view, as data: which spec map items show (filters, the selection) and where
 * they go. One band per repo, stacked; in a band, module cards in columns by import depth (what a
 * module imports / requires sits to its left), each card listing the concepts it defines as rows.
 * Pure and deterministic: the same map and filter give the same layout.
 */
import type { SpecMapEdge, SpecMapNode, SpecMapRepo, SpecMapResponse, SpecMapStatus } from '@/api/types'

export interface MapFilter {
  /** only what changed, plus one hop */
  changedOnly: boolean
  /** repo ids not drawn */
  hidden: ReadonlySet<string>
}

export const CARD_W = 248
export const CARD_HEAD = 46
export const ROW_H = 22
const CARD_PAD = 8
const COL_GAP = 104
const CARD_GAP = 22
const BAND_HEAD = 40
const BAND_PAD = 20
const BAND_GAP = 56
/** A card lists at most this many concepts (changed ones first); the rest is "+N more". */
export const MAX_ROWS = 30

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
  /** concepts of the module not listed */
  more: number
}

export interface BandLayout extends Box {
  repo: SpecMapRepo
}

export interface EdgeLayout {
  edge: SpecMapEdge
  d: string
}

export interface MapLayout {
  bands: BandLayout[]
  cards: CardLayout[]
  edges: EdgeLayout[]
  /** every drawn node's box (a concept not listed on its card: the card's header) */
  boxes: Map<string, Box>
  width: number
  height: number
}

const LINK_KINDS = new Set(['refers', 'uses', 'imports', 'requires'])
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

/** The items a filter keeps: everything in the shown repos, or what changed plus one hop (and the modules of the concepts kept). */
export function visibleIds(map: SpecMapResponse, filter: MapFilter, keep: string | null = null): Set<string> {
  const nodes = (map.nodes ?? []).filter((n) => !filter.hidden.has(n.repo))
  const byId = new Map(nodes.map((n) => [n.id, n]))
  const edges = (map.edges ?? []).filter((e) => byId.has(e.from) && byId.has(e.to))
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

/** Whether an edge is drawn: links between cards always; `uses` only across repos, when changed, or on the selection. */
export function edgeShown(e: SpecMapEdge, selected: string | null): boolean {
  if (e.kind === 'defines') return false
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

/** Lay the visible part of the map out. `selected` is always listed on its card. */
export function layoutMap(map: SpecMapResponse, visible: Set<string>, selected: string | null = null): MapLayout {
  const nodes = (map.nodes ?? []).filter((n) => visible.has(n.id))
  const edges = map.edges ?? []
  const bands: BandLayout[] = []
  const cards: CardLayout[] = []
  const boxes = new Map<string, Box>()
  const conceptsOf = new Map<string, SpecMapNode[]>()
  for (const n of nodes) if (n.kind === 'concept' && n.module) conceptsOf.set(n.module, [...(conceptsOf.get(n.module) ?? []), n])
  const allConcepts = new Map<string, number>()
  for (const n of map.nodes ?? []) if (n.kind === 'concept' && n.module) allConcepts.set(n.module, (allConcepts.get(n.module) ?? 0) + 1)

  let y = 0
  let width = 0
  for (const repo of map.repos ?? []) {
    const mods = nodes.filter((n) => n.repo === repo.id && n.kind === 'module').sort((a, b) => cmp(a.id, b.id))
    if (!mods.length) continue
    const ids = new Set(mods.map((m) => m.id))
    const deps = new Map<string, string[]>()
    for (const e of edges) if ((e.kind === 'imports' || e.kind === 'requires') && ids.has(e.from) && ids.has(e.to)) deps.set(e.from, [...(deps.get(e.from) ?? []), e.to])
    const depth = depths(
      mods.map((m) => m.id),
      deps,
    )
    const columns: SpecMapNode[][] = []
    for (const m of mods) (columns[depth.get(m.id) ?? 0] ??= []).push(m)
    // Order within a column: by the mean position of what it depends on, then by name.
    const pos = new Map<string, number>()
    columns.forEach((col, ci) => {
      if (ci > 0) {
        const bary = (m: SpecMapNode) => {
          const ps = (deps.get(m.id) ?? []).map((t) => pos.get(t)).filter((p): p is number => p != null)
          return ps.length ? ps.reduce((s, p) => s + p, 0) / ps.length : Number.POSITIVE_INFINITY
        }
        col.sort((a, b) => bary(a) - bary(b) || cmp(a.name, b.name))
      }
      col.forEach((m, i) => pos.set(m.id, i))
    })
    const top = y + BAND_HEAD
    let bottom = top
    columns.forEach((col, ci) => {
      let cy = top
      const x = BAND_PAD + ci * (CARD_W + COL_GAP)
      for (const m of col ?? []) {
        let concepts = (conceptsOf.get(m.id) ?? []).slice().sort((a, b) => a.at.line - b.at.line || cmp(a.name, b.name))
        if (concepts.length > MAX_ROWS) {
          const keep = new Set(
            concepts
              .slice()
              .sort((a, b) => (a.id === selected ? -1 : b.id === selected ? 1 : statusRank[a.status] - statusRank[b.status]))
              .slice(0, MAX_ROWS)
              .map((c) => c.id),
          )
          concepts = concepts.filter((c) => keep.has(c.id))
        }
        const more = (allConcepts.get(m.id) ?? 0) - concepts.length
        const rows: RowLayout[] = concepts.map((c, i) => ({ node: c, x, y: cy + CARD_HEAD + i * ROW_H, w: CARD_W, h: ROW_H }))
        const h = CARD_HEAD + rows.length * ROW_H + (more > 0 ? ROW_H : 0) + CARD_PAD
        const card: CardLayout = { node: m, x, y: cy, w: CARD_W, h, rows, more }
        cards.push(card)
        boxes.set(m.id, { x, y: cy, w: CARD_W, h: CARD_HEAD })
        for (const r of rows) boxes.set(r.node.id, r)
        for (const c of conceptsOf.get(m.id) ?? []) if (!boxes.has(c.id)) boxes.set(c.id, { x, y: cy, w: CARD_W, h: CARD_HEAD })
        cy += h + CARD_GAP
      }
      bottom = Math.max(bottom, cy - CARD_GAP)
    })
    const w = BAND_PAD * 2 + columns.length * (CARD_W + COL_GAP) - COL_GAP
    bands.push({ repo, x: 0, y, w, h: bottom - y + BAND_PAD })
    width = Math.max(width, w)
    y = bottom + BAND_PAD + BAND_GAP
  }
  const drawn: EdgeLayout[] = []
  for (const e of edges) {
    if (!edgeShown(e, selected)) continue
    const a = boxes.get(e.from)
    const b = boxes.get(e.to)
    if (!a || !b || a === b) continue
    drawn.push({ edge: e, d: edgePath(a, b) })
  }
  return { bands, cards, edges: drawn, boxes, width, height: Math.max(0, y - BAND_GAP) }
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
