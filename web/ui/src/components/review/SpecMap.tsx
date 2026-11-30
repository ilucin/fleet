import { ArrowRightIcon, ArrowUpRightIcon, BotIcon, LocateFixedIcon, MinusIcon, PlusIcon, SparklesIcon, TriangleAlertIcon, XIcon } from 'lucide-react'
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'

import type { SpecMapEdge, SpecMapGroup, SpecMapNode, SpecMapNote, SpecMapRepo, SpecMapResponse, SpecMapStatus } from '@/api/types'
import { inlineParts } from '@/lib/plain'
import { CARD_HEAD, CARD_PAD, ROW_H, clip, freshAgentItems, isAgent, layoutMap, moduleParts, neighbours, visibleIds, type MapLayout } from '@/lib/specMap'
import { cn } from '@/lib/utils'

// The review's Map view: the spec map (GET …/spec-map) drawn as bands of module cards, the
// concepts each defines as rows, coloured by what the change did. Drag to pan, wheel / pinch /
// buttons to zoom. A click selects a card or row (`focus`): its text, source and neighbours open
// beside the map; an edge is selectable too. The agent layer (`source: "agent"`: nodes, labelled edges, groups, notes an
// agent added) is drawn dashed in its own tint, groups as labelled regions, and can be hidden.

export interface SpecMapViewProps {
  map: SpecMapResponse
  /** the selected node, edge or group (controlled when given) */
  focus?: string | null
  onFocus?: (id: string | null) => void
  /** open an item's file in the diff; false when that file is not in it */
  onOpenFile?: (repo: SpecMapRepo, path: string) => boolean
  /** an agent item's author (a session id) as a name, and opening that session */
  authorName?: (id: string) => string | null
  onOpenAuthor?: (id: string) => void
  /** more buttons in the toolbar (Enrich) */
  actions?: ReactNode
}

const STATUS_STROKE: Record<SpecMapStatus, string> = {
  added: 'stroke-diff-add',
  changed: 'stroke-status-waiting',
  removed: 'stroke-diff-del',
  same: 'stroke-border',
}
const STATUS_FILL: Record<SpecMapStatus, string> = {
  added: 'fill-diff-add',
  changed: 'fill-status-waiting',
  removed: 'fill-diff-del',
  same: 'fill-muted-foreground/50',
}
const STATUS_TEXT: Record<SpecMapStatus, string> = {
  added: 'text-diff-add',
  changed: 'text-status-waiting',
  removed: 'text-diff-del',
  same: 'text-muted-foreground',
}
const EDGE_STROKE: Record<SpecMapStatus, string> = {
  added: 'stroke-diff-add',
  changed: 'stroke-status-waiting',
  removed: 'stroke-diff-del',
  same: 'stroke-muted-foreground/45',
}
const DASH: Record<string, string | undefined> = { imports: '5 4', uses: '1.5 3.5' }
const KIND_LABEL: Record<string, string> = { refers: 'refers to', uses: 'uses', imports: 'imports', requires: 'requires', defines: 'defines' }
const KIND_LABEL_IN: Record<string, string> = { refers: 'referred to by', uses: 'used by', imports: 'imported by', requires: 'required by', defines: 'defined in' }
const AGENT_DASH = '6 4'
/** An edge's relation as the panel names it: an agent edge by its label (← when it points here). */
const relation = (e: { kind: string; label?: string }, out: boolean) => (e.kind === 'agent' ? `${out ? '' : '← '}${e.label ?? 'linked'}` : out ? KIND_LABEL[e.kind] : KIND_LABEL_IN[e.kind])

interface View {
  x: number
  y: number
  k: number
}
// Low enough to see a realistic map (80+ modules) whole; zoom in to read.
const MIN_K = 0.04
const MAX_K = 2.5
const clampK = (k: number) => Math.min(MAX_K, Math.max(MIN_K, k))

function fitView(layout: MapLayout, w: number, h: number): View {
  return fitBox({ x: 0, y: 0, w: layout.width, h: layout.height }, w, h)
}

/** The view that shows `b` whole in a w × h box, centred across, from the top. */
function fitBox(b: { x: number; y: number; w: number; h: number }, w: number, h: number): View {
  if (!b.w || !b.h || !w || !h) return { x: 16, y: 16, k: 1 }
  const pad = 24
  const k = clampK(Math.min((w - pad * 2) / b.w, (h - pad * 2) / b.h, 1))
  return { x: Math.round((w - b.w * k) / 2 - b.x * k), y: Math.round(pad - b.y * k), k }
}

/** Below this zoom the text is too small to read: a first fit goes to what changed instead. */
const READABLE_K = 0.4

/** The bounds of what changed in a layout (cards, rows and agent boxes of changed nodes), or null. */
function changedBox(layout: MapLayout): { x: number; y: number; w: number; h: number } | null {
  const bs: { x: number; y: number; w: number; h: number }[] = []
  for (const c of layout.cards) {
    if (c.node.status !== 'same') bs.push(c)
    else for (const r of c.rows) if (r.node.status !== 'same') bs.push(r)
  }
  for (const a of layout.agents) if (a.node.status !== 'same') bs.push(a)
  if (!bs.length) return null
  const x0 = Math.min(...bs.map((b) => b.x)) - 40
  const y0 = Math.min(...bs.map((b) => b.y)) - 40
  const x1 = Math.max(...bs.map((b) => b.x + b.w)) + 40
  const y1 = Math.max(...bs.map((b) => b.y + b.h)) + 40
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
}

export function SpecMapView({ map, focus, onFocus, onOpenFile, authorName, onOpenAuthor, actions }: SpecMapViewProps) {
  const changes = (map.stats?.changed ?? 0) > 0
  const [changedOnly, setChangedOnly] = useState(changes)
  const [hidden, setHidden] = useState<ReadonlySet<string>>(() => new Set())
  const [agentOn, setAgentOn] = useState(true)
  const [showDangling, setShowDangling] = useState(false)
  const counts = map.annotations?.counts
  const hasAgent = !!counts && counts.groups + counts.nodes + counts.edges + counts.notes > 0
  const dangling = map.annotations?.dangling ?? []
  const [ownFocus, setOwnFocus] = useState<string | null>(null)
  const selected = focus !== undefined ? focus : ownFocus
  const select = useCallback(
    (id: string | null) => {
      if (focus === undefined) setOwnFocus(id)
      onFocus?.(id)
    },
    [focus, onFocus],
  )
  const byId = useMemo(() => new Map((map.nodes ?? []).map((n) => [n.id, n])), [map])
  const repoById = useMemo(() => new Map((map.repos ?? []).map((r) => [r.id, r])), [map])
  const groupById = useMemo(() => new Map((map.groups ?? []).map((g) => [g.id, g])), [map])
  const edgeById = useMemo(() => new Map((map.edges ?? []).map((e) => [e.id, e])), [map])

  // What the agent just wrote (a newer updatedAt, a new note) glows for a few seconds.
  const prevMap = useRef<SpecMapResponse | null>(null)
  const freshTimer = useRef<number | null>(null)
  const [fresh, setFresh] = useState<ReadonlySet<string>>(() => new Set())
  useEffect(() => {
    const f = freshAgentItems(prevMap.current, map)
    prevMap.current = map
    if (!f.size) return
    setFresh(f)
    if (freshTimer.current) window.clearTimeout(freshTimer.current)
    freshTimer.current = window.setTimeout(() => setFresh(new Set()), 5_000)
  }, [map])
  useEffect(() => () => void (freshTimer.current && window.clearTimeout(freshTimer.current)), [])
  const filter = useMemo(() => ({ changedOnly: changedOnly && changes, hidden, agent: agentOn }), [changedOnly, changes, hidden, agentOn])
  const visible = useMemo(() => visibleIds(map, filter, selected), [map, filter, selected])
  // Cards opened past "+N more" (a big map lists only what something points at).
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set())
  const toggleExpanded = useCallback((id: string) => setExpanded((s) => {
    const next = new Set(s)
    if (!next.delete(id)) next.add(id)
    return next
  }), [])
  const layout = useMemo(() => layoutMap(map, visible, selected, { agent: agentOn, expanded }), [map, visible, selected, agentOn, expanded])
  const linked = useMemo(() => {
    if (!selected) return null
    const edge = edgeById.get(selected)
    if (edge) return new Set([edge.from, edge.to])
    const s = new Set([selected])
    for (const e of map.edges ?? []) {
      if (e.from === selected) s.add(e.to)
      if (e.to === selected) s.add(e.from)
    }
    return s
  }, [map, selected, edgeById])

  // --- pan / zoom -------------------------------------------------------------
  const boxRef = useRef<HTMLDivElement>(null)
  const [view, setView] = useState<View>({ x: 16, y: 16, k: 1 })
  const fit = useCallback(() => {
    const el = boxRef.current
    if (el) setView(fitView(layout, el.clientWidth, el.clientHeight))
  }, [layout])
  // Fit when what is drawn changes shape (a filter, new data), not on every selection.
  const shape = `${filter.changedOnly}|${agentOn}|${[...hidden].join(',')}|${layout.bands.length}|${layout.cards.length}|${layout.agents.length}`
  const fitted = useRef<string | null>(null)
  useEffect(() => {
    if (fitted.current === shape) return
    const first = fitted.current === null
    fitted.current = shape
    const el = boxRef.current
    // A map too big to read whole opens on what changed (Fit shows it all).
    if (first && el) {
      const all = fitView(layout, el.clientWidth, el.clientHeight)
      const box = all.k < READABLE_K ? changedBox(layout) : null
      if (box) return setView(fitBox(box, el.clientWidth, el.clientHeight))
    }
    fit()
  }, [shape, fit, layout])
  const zoomAt = useCallback((factor: number, cx?: number, cy?: number) => {
    const el = boxRef.current
    if (!el) return
    const px = cx ?? el.clientWidth / 2
    const py = cy ?? el.clientHeight / 2
    setView((v) => {
      const k = clampK(v.k * factor)
      return { k, x: px - ((px - v.x) * k) / v.k, y: py - ((py - v.y) * k) / v.k }
    })
  }, [])
  useEffect(() => {
    const el = boxRef.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      const r = el.getBoundingClientRect()
      // A pinch (trackpad) or ctrl/⌘-wheel zooms; a plain scroll pans.
      if (e.ctrlKey || e.metaKey) zoomAt(Math.exp(-e.deltaY * 0.01), e.clientX - r.left, e.clientY - r.top)
      else setView((v) => ({ ...v, x: v.x - e.deltaX, y: v.y - e.deltaY }))
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [zoomAt])
  const pointers = useRef(new Map<number, { x: number; y: number }>())
  const gesture = useRef<{ moved: boolean; dist: number } | null>(null)
  const onPointerDown = (e: ReactPointerEvent) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY })
    if (pointers.current.size === 1) gesture.current = { moved: false, dist: 0 }
    if (pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()]
      gesture.current = { moved: true, dist: Math.hypot(a.x - b.x, a.y - b.y) }
    }
  }
  const onPointerMove = (e: ReactPointerEvent) => {
    const prev = pointers.current.get(e.pointerId)
    const g = gesture.current
    if (!prev || !g) return
    const next = { x: e.clientX, y: e.clientY }
    pointers.current.set(e.pointerId, next)
    if (pointers.current.size >= 2) {
      const [a, b] = [...pointers.current.values()]
      const dist = Math.hypot(a.x - b.x, a.y - b.y)
      const r = boxRef.current!.getBoundingClientRect()
      if (g.dist) zoomAt(dist / g.dist, (a.x + b.x) / 2 - r.left, (a.y + b.y) / 2 - r.top)
      g.dist = dist
      return
    }
    const dx = next.x - prev.x
    const dy = next.y - prev.y
    if (!g.moved && Math.hypot(e.clientX - prev.x, e.clientY - prev.y) < 1) return
    if (!g.moved) {
      g.moved = true
      ;(e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId)
    }
    setView((v) => ({ ...v, x: v.x + dx, y: v.y + dy }))
  }
  const onPointerUp = (e: ReactPointerEvent) => {
    pointers.current.delete(e.pointerId)
    if (!pointers.current.size) setTimeout(() => (gesture.current = null), 0)
  }
  // A drag is not a click on whatever it started on.
  const onClickCapture = (e: ReactMouseEvent) => {
    if (gesture.current?.moved) {
      e.stopPropagation()
      e.preventDefault()
    }
  }

  const sel = selected ? (byId.get(selected) ?? null) : null
  const selGroup = selected && !sel ? (groupById.get(selected) ?? null) : null
  const selEdge = selected && !sel && !selGroup ? (edgeById.get(selected) ?? null) : null
  const groupDim = (g: SpecMapGroup) => !!selected && selected !== g.id && !g.members.includes(selected) && !(selEdge && (g.members.includes(selEdge.from) || g.members.includes(selEdge.to)))
  const freshCount = agentOn ? fresh.size : 0
  const notices = useMemo(() => mapNotices(map, (id) => select(id)), [map, select])
  const dim = (id: string) => linked != null && !linked.has(id)
  const noted = (n: SpecMapNode) => agentOn && !!n.notes?.length
  const repos = map.repos ?? []

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      {/* One row that scrolls sideways on a phone (the map keeps the height); wraps on a desktop. */}
      <div className="no-scrollbar flex items-center gap-1.5 overflow-x-auto border-b px-2 py-1.5 text-xs sm:flex-wrap sm:overflow-visible [&>*]:shrink-0">
        <div role="group" aria-label="Show" className="flex items-center gap-0.5 rounded-xl bg-muted p-0.5">
          {[
            { on: true, label: 'Changed', title: 'What the change touched, plus one hop' },
            { on: false, label: 'Everything', title: 'Every module and concept' },
          ].map((o) => (
            <button
              key={o.label}
              type="button"
              aria-pressed={filter.changedOnly === o.on}
              disabled={o.on && !changes}
              title={o.on && !changes ? 'Nothing in the specs changed' : o.title}
              onClick={() => setChangedOnly(o.on)}
              className={cn('h-8 rounded-[10px] px-2.5 font-medium text-muted-foreground disabled:opacity-40', filter.changedOnly === o.on && 'bg-background text-foreground shadow-sm dark:bg-accent')}
            >
              {o.label}
            </button>
          ))}
        </div>
        {repos.length > 1
          ? repos.map((r) => (
              <button
                key={r.id}
                type="button"
                aria-pressed={!hidden.has(r.id)}
                title={r.error ?? `${hidden.has(r.id) ? 'Show' : 'Hide'} ${r.label}`}
                onClick={() =>
                  setHidden((h) => {
                    const next = new Set(h)
                    if (!next.delete(r.id)) next.add(r.id)
                    return next
                  })
                }
                className={cn('h-8 max-w-48 truncate rounded-[10px] border px-2.5 font-mono text-muted-foreground', !hidden.has(r.id) && 'border-primary/40 bg-primary/10 text-foreground', r.error && 'text-destructive')}
              >
                {repoName(r)}
              </button>
            ))
          : null}
        {hasAgent ? (
          <button
            type="button"
            aria-pressed={agentOn}
            title={agentOn ? 'Hide what the agent added' : 'Show what the agent added'}
            onClick={() => setAgentOn(!agentOn)}
            className={cn('inline-flex h-8 items-center gap-1 rounded-[10px] border border-dashed px-2.5 font-medium text-muted-foreground', agentOn && 'border-agent/60 bg-agent/10 text-agent')}
          >
            <BotIcon className="size-3.5" />
            Agent
          </button>
        ) : null}
        {agentOn && dangling.length ? (
          <button type="button" aria-pressed={showDangling} onClick={() => setShowDangling(!showDangling)} title="Agent items that point at nodes the map no longer has" className="inline-flex h-8 items-center gap-1 rounded-[10px] border border-status-waiting/40 px-2 text-status-waiting">
            <TriangleAlertIcon className="size-3.5" />
            {dangling.length} not drawn
          </button>
        ) : null}
        {actions}
        {freshCount ? (
          <button
            type="button"
            role="status"
            title="Select what the agent just changed"
            onClick={() => {
              const ids = [...fresh]
              select(ids.find((i) => byId.has(i)) ?? ids[0])
            }}
            className="inline-flex h-8 cursor-pointer items-center gap-1 rounded-[10px] bg-agent/10 px-2 font-medium text-agent hover:bg-agent/20"
          >
            <SparklesIcon className="size-3.5" />
            {freshCount === 1 ? '1 item just changed' : `${freshCount} items just changed`}
          </button>
        ) : null}
        <span className="ml-auto hidden text-muted-foreground tabular-nums sm:inline">
          {map.stats ? `${map.stats.modules} modules · ${map.stats.concepts} concepts${map.stats.crossRepo ? ` · ${map.stats.crossRepo} across repos` : ''}${hasAgent && agentOn ? ` · ${counts!.nodes + counts!.edges + counts!.groups + counts!.notes} by the agent` : ''}` : null}
        </span>
      </div>
      {notices.length ? (
        <ul className="space-y-0.5 border-b bg-status-waiting/[0.06] px-3 py-1.5 text-xs text-status-waiting" aria-label="Notices">
          {notices.map((n) => (
            <li key={n.key} className="flex min-w-0 items-start gap-1.5" title={n.title ?? n.text}>
              <TriangleAlertIcon className={cn('mt-px size-3.5 shrink-0', n.danger && 'text-destructive')} />
              {n.onClick ? (
                <button type="button" onClick={n.onClick} className={cn('min-w-0 cursor-pointer truncate text-left hover:underline', n.danger && 'text-destructive')}>
                  {n.text}
                </button>
              ) : (
                <span className={cn('min-w-0 truncate', n.danger && 'text-destructive')}>{n.text}</span>
              )}
            </li>
          ))}
        </ul>
      ) : null}
      <div
        ref={boxRef}
        className="relative min-h-0 flex-1 cursor-grab touch-none overflow-hidden bg-background select-none active:cursor-grabbing"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onClickCapture={onClickCapture}
        onClick={() => select(null)}
      >
        {!layout.cards.length && !layout.agents.length ? (
          <div className="absolute inset-0 flex items-center justify-center p-6 text-center text-sm text-muted-foreground">
            {map.nodes?.length ? 'Every repo is hidden.' : 'No PlainLang (.plain) modules in the reviewed checkouts.'}
          </div>
        ) : null}
        <svg className="absolute inset-0 size-full" role="img" aria-label="Spec map">
          <defs>
            {(['added', 'changed', 'removed', 'same'] as const).map((s) => (
              <marker key={s} id={`sm-arrow-${s}`} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                <path d="M0,0 L8,4 L0,8 z" className={cn(STATUS_FILL[s], s === 'same' && 'fill-muted-foreground/60')} />
              </marker>
            ))}
            <marker id="sm-arrow-cross" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
              <path d="M0,0 L8,4 L0,8 z" className="fill-primary" />
            </marker>
            <marker id="sm-arrow-agent" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
              <path d="M0,0 L8,4 L0,8 z" className="fill-agent" />
            </marker>
          </defs>
          <g transform={`translate(${view.x},${view.y}) scale(${view.k})`}>
            {layout.bands.map((b) =>
              b.repo ? (
                <g key={b.repo.id}>
                  <rect x={b.x} y={b.y} width={b.w} height={b.h} rx={14} className="fill-muted/35 stroke-border" strokeDasharray="6 5" />
                  <text x={b.x + 18} y={b.y + 26} className="fill-foreground text-[15px] font-bold">
                    {repoName(b.repo)}
                    <tspan className="fill-muted-foreground font-mono text-[12px] font-normal">
                      {b.repo.branch ? `  ${b.repo.branch}` : ''}
                      {b.repo.pr ? `  #${b.repo.pr.number}` : ''}
                    </tspan>
                  </text>
                </g>
              ) : b.kind === 'providers' ? (
                <g key="providers-band">
                  <rect x={b.x} y={b.y} width={b.w} height={b.h} rx={14} className="fill-muted/20 stroke-border" strokeDasharray="2 4" />
                  <text x={b.x + 18} y={b.y + 26} className="fill-muted-foreground text-[14px] font-bold">
                    Other repos’ specs
                    <tspan className="text-[12px] font-normal">  named here, not in this review</tspan>
                  </text>
                </g>
              ) : (
                <g key="agent-band">
                  <rect x={b.x} y={b.y} width={b.w} height={b.h} rx={14} className="fill-agent/[0.04] stroke-agent/50" strokeDasharray={AGENT_DASH} />
                  <text x={b.x + 18} y={b.y + 26} className="fill-agent text-[14px] font-bold">
                    Outside the specs
                    <tspan className="fill-muted-foreground text-[12px] font-normal">  added by the agent</tspan>
                  </text>
                </g>
              ),
            )}
            {layout.groups.map((g) => (
              <GroupParts key={g.group.id} g={g} inside={false} selected={selected === g.group.id} dim={groupDim(g.group)} />
            ))}
            {layout.edges.map(({ edge: e, d, mid }) => {
              const picked = selected === e.id
              const on = selected != null && (picked || e.from === selected || e.to === selected)
              // A wide invisible stroke under each edge takes the click.
              const hit = (
                <path
                  d={d}
                  fill="none"
                  stroke="transparent"
                  strokeWidth={12}
                  className="cursor-pointer"
                  onClick={(ev) => {
                    ev.stopPropagation()
                    select(e.id)
                  }}
                />
              )
              if (isAgent(e))
                return (
                  <g key={e.id} className={cn(selected && !on && 'opacity-20')}>
                    {fresh.has(e.id) && agentOn ? <path d={d} fill="none" className="pointer-events-none animate-fresh stroke-agent/50" strokeWidth={8} strokeLinecap="round" /> : null}
                    {hit}
                    <path d={d} fill="none" className="pointer-events-none stroke-agent" strokeWidth={picked ? 3 : on ? 2.2 : 1.5} strokeDasharray={AGENT_DASH} markerEnd="url(#sm-arrow-agent)">
                      <title>{`${byId.get(e.from)?.name ?? e.from} ${e.label ?? ''} ${byId.get(e.to)?.name ?? e.to}${e.why ? `\n\n${e.why}` : ''}`}</title>
                    </path>
                    {e.label ? (
                      <text
                        x={mid.x}
                        y={mid.y - 4}
                        textAnchor="middle"
                        className={cn('cursor-pointer fill-agent stroke-background text-[10.5px] [paint-order:stroke]', picked ? 'font-bold' : 'font-medium')}
                        strokeWidth={3.5}
                        onClick={(ev) => {
                          ev.stopPropagation()
                          select(e.id)
                        }}
                      >
                        {clip(e.label, 28)}
                      </text>
                    ) : null}
                  </g>
                )
              return (
                <g key={e.id}>
                  {fresh.has(e.id) && agentOn ? <path d={d} fill="none" className="pointer-events-none animate-fresh stroke-agent/50" strokeWidth={8} strokeLinecap="round" /> : null}
                  {hit}
                  <path
                    d={d}
                    fill="none"
                    className={cn('pointer-events-none', e.broken ? 'stroke-destructive' : e.crossRepo ? 'stroke-primary' : EDGE_STROKE[e.status], on && e.status === 'same' && !e.crossRepo && 'stroke-foreground/70', selected && !on && 'opacity-15')}
                    strokeWidth={(e.broken ? 2.2 : e.crossRepo ? 2 : e.kind === 'refers' ? 1.25 : 1.6) * (picked ? 2 : on ? 1.6 : 1)}
                    strokeDasharray={e.broken ? '2 3' : e.source !== 'spec' ? '8 5' : DASH[e.kind]}
                    markerEnd={`url(#sm-arrow-${e.broken ? 'removed' : e.crossRepo ? 'cross' : e.status})`}
                  >
                    <title>{`${byId.get(e.from)?.name ?? e.from} ${KIND_LABEL[e.kind] ?? e.kind} ${byId.get(e.to)?.name ?? e.to}${e.crossRepo ? ' (across repos)' : ''}${e.broken ? ' — broken: the change removed it, the head still names it' : e.status !== 'same' ? ` — ${e.status}` : ''}`}</title>
                  </path>
                  {e.broken ? (
                    <text x={mid.x} y={mid.y - 4} textAnchor="middle" className="pointer-events-none fill-destructive stroke-background text-[10.5px] font-semibold [paint-order:stroke]" strokeWidth={3.5}>
                      broken
                    </text>
                  ) : null}
                </g>
              )
            })}
            {layout.cards.map((c) => {
              const m = c.node
              const { dir, base } = moduleParts(m.name)
              return (
                <g key={m.id} className={cn(dim(m.id) && c.rows.every((r) => dim(r.node.id)) && 'opacity-35')}>
                  <rect x={c.x} y={c.y} width={c.w} height={c.h} rx={10} className={cn('fill-card', STATUS_STROKE[m.status], selected === m.id && 'stroke-primary')} strokeWidth={selected === m.id ? 2.5 : m.status === 'same' ? 1 : 1.75} strokeDasharray={m.source !== 'spec' ? '8 5' : undefined} />
                  <g
                    className="cursor-pointer"
                    onClick={(ev) => {
                      ev.stopPropagation()
                      select(m.id)
                    }}
                  >
                    <rect x={c.x} y={c.y} width={c.w} height={CARD_HEAD} rx={10} className={cn('fill-transparent hover:fill-muted/60', selected === m.id && 'fill-primary/10')} />
                    <rect x={c.x + 1} y={c.y + 10} width={3} height={CARD_HEAD - 20} rx={1.5} className={STATUS_FILL[m.status]} />
                    <text x={c.x + 12} y={c.y + 20} className="fill-foreground text-[13px] font-semibold">
                      {clip(base, 28)}
                      <title>{`${m.name}.plain`}</title>
                    </text>
                    <text x={c.x + 12} y={c.y + 36} className="fill-muted-foreground text-[11px]">
                      {clip(`${dir}${dir ? ' · ' : ''}${m.stats?.concepts ?? 0} concepts · ${m.stats?.specs ?? 0} specs`, m.broken?.length ? 24 : 38)}
                    </text>
                    {m.broken?.length ? (
                      <text x={c.x + c.w - 10} y={c.y + 36} textAnchor="end" className="fill-destructive text-[10.5px] font-semibold">
                        ⚠ {m.broken.length} broken
                        <title>{m.broken.map((b) => `${b.kind} ${b.name}: ${b.target ? 'removed by the change' : 'no such module'}`).join('\n')}</title>
                      </text>
                    ) : null}
                    {m.status !== 'same' ? (
                      <text x={c.x + c.w - 10} y={c.y + 20} textAnchor="end" className={cn('text-[9.5px] font-semibold tracking-wider uppercase', STATUS_FILL[m.status])}>
                        {m.status}
                      </text>
                    ) : null}
                    {noted(m) ? <NoteMark x={c.x + c.w - 14} y={c.y + 32} /> : null}
                  </g>
                  {c.rows.length ? <line x1={c.x} x2={c.x + c.w} y1={c.y + CARD_HEAD} y2={c.y + CARD_HEAD} className="stroke-border" /> : null}
                  {c.rows.map((r) => {
                    const n = r.node
                    return (
                      <g
                        key={n.id}
                        className={cn('cursor-pointer', dim(n.id) && 'opacity-35')}
                        onClick={(ev) => {
                          ev.stopPropagation()
                          select(n.id)
                        }}
                      >
                        <rect x={r.x + 3} y={r.y + 1} width={r.w - 6} height={r.h - 2} rx={5} className={cn('fill-transparent hover:fill-muted', selected === n.id && 'fill-primary/15')} />
                        <circle cx={r.x + 14} cy={r.y + r.h / 2} r={3.5} className={STATUS_FILL[n.status]} />
                        <text x={r.x + 25} y={r.y + 15} className={cn('text-[12px]', n.status === 'removed' ? 'fill-muted-foreground line-through' : 'fill-foreground', n.exported && 'font-semibold')}>
                          {clip(n.name, 30)}
                          <title>{n.text}</title>
                        </text>
                        {n.status !== 'same' ? (
                          <text x={r.x + r.w - 10} y={r.y + 15} textAnchor="end" className={cn('text-[9px] font-semibold tracking-wider uppercase', STATUS_FILL[n.status])}>
                            {n.status}
                          </text>
                        ) : null}
                        {noted(n) ? <NoteMark x={r.x + r.w - (n.status !== 'same' ? 70 : 14)} y={r.y + r.h / 2} /> : null}
                      </g>
                    )
                  })}
                  {c.more > 0 || c.expanded ? (
                    <g
                      className="cursor-pointer"
                      onClick={(ev) => {
                        ev.stopPropagation()
                        toggleExpanded(m.id)
                      }}
                    >
                      <rect x={c.x + 3} y={c.y + c.h - CARD_PAD - ROW_H + 1} width={c.w - 6} height={ROW_H - 2} rx={5} className="fill-transparent hover:fill-muted" />
                      <text x={c.x + 25} y={c.y + c.h - CARD_PAD - ROW_H + 15} className="fill-primary text-[11px] font-medium">
                        {c.expanded ? 'Show fewer' : `+${c.more} more ${c.rows.length ? '' : 'concepts'}`}
                      </text>
                    </g>
                  ) : null}
                </g>
              )
            })}
            {layout.agents.map((a) => {
              const n = a.node
              if (n.provider)
                // Another repo's module (providers convention), dimmed: read-only context, not part of the change.
                return (
                  <g
                    key={n.id}
                    className={cn('cursor-pointer', dim(n.id) ? 'opacity-30' : 'opacity-75')}
                    onClick={(ev) => {
                      ev.stopPropagation()
                      select(n.id)
                    }}
                  >
                    <rect x={a.x} y={a.y} width={a.w} height={a.h} rx={10} className={cn('fill-muted/40 stroke-muted-foreground/50 hover:fill-muted', selected === n.id && 'stroke-primary')} strokeWidth={selected === n.id ? 2.5 : 1.2} strokeDasharray="2 3" />
                    <text x={a.x + 12} y={a.y + 17} className="fill-muted-foreground font-mono text-[9.5px]">
                      {clip(n.provider.repo, 30)}
                    </text>
                    <text x={a.x + 12} y={a.y + 35} className="fill-foreground text-[12.5px] font-semibold">
                      {clip(moduleParts(n.name).base, 26)}
                      <title>{`${n.provider.repo}: ${n.name}.plain${n.text ? `\n\n${n.text}` : ''}`}</title>
                    </text>
                  </g>
                )
              return (
                <g
                  key={n.id}
                  className={cn('cursor-pointer', dim(n.id) && 'opacity-35')}
                  onClick={(ev) => {
                    ev.stopPropagation()
                    select(n.id)
                  }}
                >
                  <rect x={a.x} y={a.y} width={a.w} height={a.h} rx={10} className={cn('fill-card stroke-agent', selected === n.id && 'fill-agent/10')} strokeWidth={selected === n.id ? 2.5 : 1.4} strokeDasharray={AGENT_DASH} />
                  <rect x={a.x} y={a.y} width={a.w} height={a.h} rx={10} className="fill-agent/[0.06] hover:fill-agent/15" />
                  <text x={a.x + 12} y={a.y + 17} className="fill-agent text-[9.5px] font-semibold tracking-wider uppercase">
                    {n.kind}
                  </text>
                  {n.status !== 'same' ? (
                    <text x={a.x + a.w - 10} y={a.y + 17} textAnchor="end" className={cn('text-[9.5px] font-semibold tracking-wider uppercase', STATUS_FILL[n.status])}>
                      {n.status}
                    </text>
                  ) : null}
                  <text x={a.x + 12} y={a.y + 35} className="fill-foreground text-[13px] font-semibold">
                    {clip(n.name, 26)}
                    <title>{n.text || n.name}</title>
                  </text>
                  {noted(n) ? <NoteMark x={a.x + a.w - 14} y={a.y + 32} /> : null}
                </g>
              )
            })}
            {/* A group's runs of rows lie inside cards: over the card's fill. Then every group's labels. */}
            {layout.groups.map((g) => (
              <GroupParts key={`${g.group.id}-in`} g={g} inside selected={selected === g.group.id} dim={groupDim(g.group)} />
            ))}
            {layout.groups.map((g) => (
              <GroupLabels key={`${g.group.id}-label`} g={g} dim={groupDim(g.group)} onSelect={select} />
            ))}
            {agentOn && fresh.size
              ? [...fresh].map((id) => {
                  const card = layout.cards.find((c) => c.node.id === id)
                  const b = card ?? layout.boxes.get(id)
                  const group = layout.groups.find((g) => g.group.id === id)
                  if (group) return group.parts.map((p, i) => <rect key={`${id}-${i}`} x={p.x - 3} y={p.y - 3} width={p.w + 6} height={p.h + 6} rx={12} fill="none" className="pointer-events-none animate-fresh stroke-agent" strokeWidth={3} />)
                  if (!b) return null
                  return <rect key={id} x={b.x - 4} y={b.y - 3} width={b.w + 8} height={b.h + 6} rx={10} className="pointer-events-none animate-fresh fill-agent/10 stroke-agent" strokeWidth={3} />
                })
              : null}
          </g>
        </svg>
        <div className="absolute bottom-3 left-3 flex flex-col gap-1" onClick={(e) => e.stopPropagation()} onPointerDown={(e) => e.stopPropagation()}>
          <MapButton label="Zoom in" onClick={() => zoomAt(1.25)}>
            <PlusIcon />
          </MapButton>
          <MapButton label="Zoom out" onClick={() => zoomAt(0.8)}>
            <MinusIcon />
          </MapButton>
          <MapButton label="Fit" onClick={() => fit()}>
            <LocateFixedIcon />
          </MapButton>
        </div>
        <Legend agent={hasAgent && agentOn} />
        {showDangling && agentOn && dangling.length ? (
          <div onClick={(e) => e.stopPropagation()} onPointerDown={(e) => e.stopPropagation()} className="absolute top-2 left-2 max-h-[45%] w-80 max-w-[calc(100%-1rem)] cursor-auto overflow-y-auto rounded-xl border bg-background/95 p-3 text-xs shadow-lg backdrop-blur select-text">
            <div className="mb-1.5 flex items-center gap-2">
              <span className="flex-1 font-semibold">Not drawn: they point at nodes the map no longer has</span>
              <button type="button" aria-label="Close" onClick={() => setShowDangling(false)} className="cursor-pointer rounded-md p-1 text-muted-foreground hover:bg-muted">
                <XIcon className="size-3.5" />
              </button>
            </div>
            <ul className="space-y-1.5">
              {dangling.map((d) => (
                <li key={d.id} className="[overflow-wrap:anywhere]">
                  <span className="font-mono text-agent">{d.id}</span> <span className="text-muted-foreground">({d.type}{d.label ? ` “${d.label}”` : ''})</span>
                  <div className="text-muted-foreground">
                    missing <span className="font-mono">{d.missing.join(', ')}</span>
                    {d.author ? ` · by ${authorName?.(d.author) ?? shortId(d.author)}` : ''}
                  </div>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        {sel || selGroup || selEdge ? (
          <div onClick={(e) => e.stopPropagation()} onPointerDown={(e) => e.stopPropagation()} className="absolute inset-x-2 bottom-2 max-h-[48%] cursor-auto overflow-y-auto rounded-xl border bg-background/95 shadow-lg backdrop-blur select-text md:inset-x-auto md:top-2 md:right-2 md:bottom-2 md:max-h-none md:w-96">
            {sel ? (
              <NodePanel node={sel} map={map} repo={sel.repo ? (repoById.get(sel.repo) ?? null) : null} agent={agentOn} onSelect={select} onOpenFile={onOpenFile} authorName={authorName} onOpenAuthor={onOpenAuthor} />
            ) : selGroup ? (
              <GroupPanel group={selGroup} map={map} onSelect={select} authorName={authorName} onOpenAuthor={onOpenAuthor} />
            ) : selEdge ? (
              <EdgePanel edge={selEdge} map={map} onSelect={select} onOpenFile={onOpenFile} authorName={authorName} onOpenAuthor={onOpenAuthor} />
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  )
}

/** A group's parts: the runs of its members laid out together (behind the cards, or inside one for rows). */
function GroupParts({ g, inside, selected, dim }: { g: MapLayout['groups'][number]; inside: boolean; selected: boolean; dim: boolean }) {
  const parts = g.parts.filter((p) => p.inside === inside)
  if (!parts.length) return null
  return (
    <g className={cn(dim && 'opacity-40')}>
      {parts.map((p, i) => (
        <rect
          key={i}
          x={p.x}
          y={p.y}
          width={p.w}
          height={p.h}
          rx={inside ? 7 : 14}
          className={cn('pointer-events-none', inside ? 'fill-agent/[0.08] stroke-agent/60' : 'fill-agent/[0.06] stroke-agent/70', selected && 'fill-agent/[0.14] stroke-agent', !p.label && 'fill-transparent')}
          strokeWidth={selected ? 2 : 1.25}
          strokeDasharray="3 4"
        >
          <title>{g.group.label}</title>
        </rect>
      ))}
    </g>
  )
}

/** A group's label in the head of each of its parts (space the layout keeps free for it). */
function GroupLabels({ g, dim, onSelect }: { g: MapLayout['groups'][number]; dim: boolean; onSelect: (id: string) => void }) {
  return (
    <g className={cn(dim && 'opacity-40')}>
      {g.parts
        .filter((p) => p.label)
        .map((p, i) => (
          <text
            key={i}
            x={p.x + (p.inside ? 9 : 10)}
            y={p.y + (p.inside ? 13 : 15)}
            className={cn('cursor-pointer fill-agent font-semibold', p.inside ? 'text-[10.5px]' : 'text-[12px]')}
            onClick={(ev) => {
              ev.stopPropagation()
              onSelect(g.group.id)
            }}
          >
            {clip(g.group.label, Math.max(6, Math.floor((p.w - 16) / (p.inside ? 6.5 : 7.5))))}
            {g.group.kind && !p.inside && g.group.label.length + g.group.kind.length < (p.w - 16) / 7 ? <tspan className="font-normal opacity-75">{`  ${g.group.kind}`}</tspan> : null}
          </text>
        ))}
    </g>
  )
}

interface Notice {
  key: string
  text: string
  title?: string
  danger?: boolean
  onClick?: () => void
}

/** What the map leaves out or cannot vouch for: entries that failed or wait, files skipped, broken references, a broken agent layer. */
function mapNotices(map: SpecMapResponse, select: (id: string) => void): Notice[] {
  const out: Notice[] = []
  for (const r of map.repos ?? []) {
    const name = repoName(r)
    if (r.error) out.push({ key: `e:${r.id}`, text: `${name}: not read — ${r.error}`, danger: true })
    else if (r.pending) out.push({ key: `p:${r.id}`, text: `${name}: the PR's commits are still being fetched; its specs show once they are here` })
    else if (r.skipped?.length || r.truncated) {
      const list = r.skipped ?? []
      const big = list.filter((x) => x.reason === 'size')
      const text = list.length
        ? `${name}: ${list.length} .plain file${list.length === 1 ? '' : 's'} left out (${big.length ? 'over 512 KB' : 'past 2000 modules'}): ${list.slice(0, 3).map((x) => x.path).join(', ')}${list.length > 3 ? ' …' : ''}`
        : `${name}: some .plain files were left out (too big or too many)`
      out.push({ key: `s:${r.id}`, text, title: list.map((x) => `${x.path}${x.bytes ? ` (${Math.round(x.bytes / 1024)} KB)` : ''}`).join('\n') || undefined })
    }
  }
  const broken = (map.nodes ?? []).filter((n) => n.broken?.length)
  if (broken.length) {
    const k = broken.reduce((s, n) => s + n.broken!.length, 0)
    out.push({ key: 'broken', text: `${k} import${k === 1 ? '' : 's'} / requires point at no module (in ${broken.map((n) => moduleParts(n.name).base).slice(0, 4).join(', ')}${broken.length > 4 ? ' …' : ''})`, danger: true, onClick: () => select(broken[0].id) })
  }
  const bad = map.annotations?.corrupt
  if (bad) out.push({ key: 'corrupt', text: `The agent layer's file is broken, so the map shows the specs only. The next write starts it anew (the broken file is kept beside it).`, title: bad.error, danger: true })
  return out
}

function MapButton({ label, onClick, children }: { label: string; onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" aria-label={label} title={label} onClick={onClick} className="flex size-9 items-center justify-center rounded-xl border bg-background/90 text-muted-foreground shadow-sm backdrop-blur hover:text-foreground [&_svg]:size-4">
      {children}
    </button>
  )
}

/** The mark of a node that carries agent notes. */
function NoteMark({ x, y }: { x: number; y: number }) {
  return (
    <g>
      <circle cx={x} cy={y} r={4} className="fill-agent" />
      <title>has notes from the agent</title>
    </g>
  )
}

function Legend({ agent }: { agent: boolean }) {
  const item = 'inline-flex items-center gap-1'
  return (
    <div className="pointer-events-none absolute right-3 bottom-3 hidden flex-wrap justify-end gap-x-3 gap-y-1 rounded-lg border bg-background/85 px-2.5 py-1.5 text-[0.6875rem] text-muted-foreground backdrop-blur sm:flex md:max-w-[50%]">
      {(['added', 'changed', 'removed'] as const).map((s) => (
        <span key={s} className={item}>
          <svg className="size-2" viewBox="0 0 8 8">
            <circle cx="4" cy="4" r="4" className={STATUS_FILL[s]} />
          </svg>
          {s}
        </span>
      ))}
      {[
        { label: 'requires', dash: undefined, cls: 'stroke-muted-foreground' },
        { label: 'imports', dash: DASH.imports, cls: 'stroke-muted-foreground' },
        { label: 'uses', dash: DASH.uses, cls: 'stroke-muted-foreground' },
        { label: 'across repos', dash: undefined, cls: 'stroke-primary' },
        ...(agent ? [{ label: 'agent', dash: AGENT_DASH, cls: 'stroke-agent' }] : []),
      ].map((l) => (
        <span key={l.label} className={item}>
          <svg width="18" height="6" viewBox="0 0 18 6">
            <line x1="0" y1="3" x2="18" y2="3" className={l.cls} strokeWidth="1.6" strokeDasharray={l.dash} />
          </svg>
          {l.label}
        </span>
      ))}
    </div>
  )
}

function Inline({ text, onTerm }: { text: string; onTerm: (name: string) => void }) {
  return inlineParts(text).map((p, i) =>
    p.k === 'text' ? (
      <Fragment key={i}>{p.t}</Fragment>
    ) : p.k === 'code' ? (
      <code key={i} className="rounded-[4px] bg-foreground/[0.07] px-1 py-px font-mono text-[0.84em] [overflow-wrap:anywhere]">
        {p.t}
      </code>
    ) : p.k === 'term' ? (
      <button key={i} type="button" onClick={() => onTerm(p.name)} className="mx-px cursor-pointer rounded-[4px] bg-primary/10 px-1 py-px font-sans text-[0.86em] font-medium whitespace-nowrap text-primary hover:bg-primary/20">
        {p.name}
      </button>
    ) : (
      <span key={i} className="font-mono text-[0.9em] text-muted-foreground">
        {p.id}
      </span>
    ),
  )
}

interface AuthorProps {
  authorName?: (id: string) => string | null
  onOpenAuthor?: (id: string) => void
}

/** "Added by <session>": an agent item's author, a link to that session when it is live. */
function AgentBy({ author, why, authorName, onOpenAuthor }: { author?: string; why?: string } & AuthorProps) {
  if (!author && !why) return null
  const name = author ? (authorName?.(author) ?? null) : null
  return (
    <div className="mt-2.5 rounded-md border border-dashed border-agent/50 bg-agent/[0.05] px-2.5 py-1.5 text-xs">
      {why ? <p className="leading-relaxed text-foreground">{why}</p> : null}
      {author ? (
        <div className={cn('text-muted-foreground', why && 'mt-1')}>
          added by{' '}
          {onOpenAuthor && name ? (
            <button type="button" onClick={() => onOpenAuthor(author)} className="cursor-pointer font-medium text-agent hover:underline">
              {name}
            </button>
          ) : (
            <span className="font-medium text-agent" title={author}>
              {name ?? shortId(author)}
            </span>
          )}
        </div>
      ) : null}
    </div>
  )
}

function Notes({ notes, ...author }: { notes: SpecMapNote[] } & AuthorProps) {
  return (
    <div className="mt-3 space-y-1.5 border-t pt-2.5">
      <div className="text-[0.6875rem] font-semibold tracking-wider text-agent uppercase">
        Agent notes <span className="font-normal">{notes.length}</span>
      </div>
      {notes.map((n) => (
        <div key={n.id} className="text-sm">
          <p className="leading-relaxed">{n.text}</p>
          <AgentBy author={n.author} why={n.why} {...author} />
        </div>
      ))}
    </div>
  )
}

function NodePanel({ node, map, repo, agent, onSelect, onOpenFile, authorName, onOpenAuthor }: { node: SpecMapNode; map: SpecMapResponse; repo: SpecMapRepo | null; agent: boolean; onSelect: (id: string | null) => void; onOpenFile?: (repo: SpecMapRepo, path: string) => boolean } & AuthorProps) {
  const near = useMemo(() => neighbours(map, node.id).filter((n) => agent || (!isAgent(n.edge) && !isAgent(n.node))), [map, node.id, agent])
  const groups = useMemo(() => {
    const g = new Map<string, typeof near>()
    for (const n of near) {
      const label = relation(n.edge, n.out)
      g.set(label, [...(g.get(label) ?? []), n])
    }
    return [...g.entries()]
  }, [near])
  const inGroups = useMemo(() => (agent ? (map.groups ?? []).filter((g) => g.members.includes(node.id)) : []), [map, node.id, agent])
  const findTerm = (name: string) => {
    const own = `c:${node.repo}:${name}`
    const hit = map.nodes?.find((n) => n.id === own) ?? map.nodes?.find((n) => n.kind === 'concept' && n.name === name)
    if (hit) onSelect(hit.id)
  }
  const module = node.module ? map.nodes?.find((n) => n.id === node.module) : null
  const [missing, setMissing] = useState(false)
  const agentNode = isAgent(node)
  const at = node.at
  return (
    <div className="p-3 text-sm">
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <div className="text-[0.6875rem] font-semibold tracking-wider text-muted-foreground uppercase">
            <span className={cn(agentNode && 'text-agent')}>{node.kind}</span>
            {node.status !== 'same' ? <span className={cn('ml-2', STATUS_TEXT[node.status])}>{node.status}</span> : null}
            {agentNode ? <span className="ml-2 text-agent">added by the agent</span> : null}
          </div>
          <div className="mt-0.5 font-semibold [overflow-wrap:anywhere]">{node.kind === 'module' && !agentNode ? `${node.name}.plain` : node.name}</div>
          <div className="mt-0.5 truncate font-mono text-xs text-muted-foreground" title={repo?.root ?? undefined}>
            {repo ? repoName(repo) : node.repo ? node.repo : node.provider ? node.provider.repo : agentNode ? 'outside the specs' : ''}
            {module ? ` · ${moduleParts(module.name).base}` : ''}
          </div>
        </div>
        <button type="button" aria-label="Close" onClick={() => onSelect(null)} className="-mt-1 -mr-1 cursor-pointer rounded-lg p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground">
          <XIcon className="size-4" />
        </button>
      </div>
      {node.provider ? (
        <p className="mt-2 text-xs text-muted-foreground">
          A module of <span className="font-mono">{node.provider.repo}</span> (provider <span className="font-mono">{node.provider.name}</span>), which this review does not hold.
          {node.provider.fetched ? ' Its description is from the copy in the checkout.' : ' No copy of it is in the checkout.'}
        </p>
      ) : null}
      {node.text ? (
        <p className={cn('mt-2.5 font-serif leading-relaxed [font-family:ui-serif,Georgia,serif]', node.status === 'removed' && 'text-muted-foreground line-through decoration-diff-del/60')}>
          <Inline text={node.text} onTerm={findTerm} />
        </p>
      ) : null}
      {agentNode ? <AgentBy author={node.author} why={node.why} authorName={authorName} onOpenAuthor={onOpenAuthor} /> : null}
      {node.oldText != null ? (
        <div className="mt-2 rounded-md border border-diff-del/25 bg-diff-del/[0.05] px-2.5 py-1.5">
          <div className="text-[0.6875rem] font-semibold tracking-wider text-diff-del uppercase">Before</div>
          <p className="font-serif text-[0.92em] leading-relaxed text-muted-foreground [font-family:ui-serif,Georgia,serif]">
            <Inline text={node.oldText} onTerm={findTerm} />
          </p>
        </div>
      ) : null}
      {at ? (
        <div className="mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          <span className="font-mono [overflow-wrap:anywhere]">
            {at.path}:{at.line}
            {at.side === 'base' ? ' (base)' : ''}
          </span>
          {onOpenFile && repo ? (
            <button type="button" className="inline-flex cursor-pointer items-center gap-0.5 text-primary hover:underline" onClick={() => setMissing(!onOpenFile(repo, at.path))}>
              Open in diff <ArrowUpRightIcon className="size-3" />
            </button>
          ) : null}
          {missing ? <span className="text-dimmer">not changed, so not in the diff</span> : null}
        </div>
      ) : null}
      {node.broken?.length ? (
        <div className="mt-3 rounded-md border border-destructive/40 bg-destructive/[0.06] px-2.5 py-1.5 text-xs">
          <div className="text-[0.6875rem] font-semibold tracking-wider text-destructive uppercase">Broken references {node.broken.length}</div>
          <ul className="mt-1 space-y-0.5">
            {node.broken.map((b) => (
              <li key={`${b.kind}:${b.name}`} className="[overflow-wrap:anywhere]">
                {b.kind} <span className="font-mono">{b.name}</span>
                <span className="text-muted-foreground"> · line {b.line} · </span>
                {b.target && map.nodes?.some((n) => n.id === b.target) ? (
                  <button type="button" onClick={() => onSelect(b.target)} className="cursor-pointer text-destructive hover:underline">
                    removed by this change
                  </button>
                ) : (
                  <span className="text-destructive">{b.target ? 'removed by this change' : 'no such module'}</span>
                )}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {node.kind === 'module' && !agentNode ? <ModuleConcepts map={map} module={node.id} onSelect={onSelect} /> : null}
      {inGroups.length ? (
        <div className="mt-2.5 flex flex-wrap items-center gap-1 text-xs">
          <span className="text-muted-foreground">in</span>
          {inGroups.map((g) => (
            <button key={g.id} type="button" onClick={() => onSelect(g.id)} className="cursor-pointer rounded-md border border-dashed border-agent/60 px-1.5 py-0.5 text-agent hover:bg-agent/10">
              {g.label}
            </button>
          ))}
        </div>
      ) : null}
      {agent && node.notes?.length ? <Notes notes={node.notes} authorName={authorName} onOpenAuthor={onOpenAuthor} /> : null}
      {groups.length ? (
        <div className="mt-3 space-y-2 border-t pt-2.5">
          {groups.map(([label, list]) => (
            <div key={label}>
              <div className={cn('mb-0.5 text-[0.6875rem] font-semibold tracking-wider text-muted-foreground uppercase', list.some((n) => isAgent(n.edge)) && 'text-agent')}>
                {label} <span className="font-normal">{list.length}</span>
              </div>
              <ul className="flex flex-wrap gap-1">
                {list.map(({ edge, node: other }) => (
                  <li key={edge.id}>
                    <button
                      type="button"
                      onClick={() => onSelect(other.id)}
                      title={[other.text, edge.via?.length ? edge.via.join(', ') : '', edge.why ?? '', edge.status !== 'same' ? `the link itself is ${edge.status}` : ''].filter(Boolean).join('\n\n')}
                      className={cn('inline-flex max-w-full cursor-pointer items-center gap-1 rounded-md border px-1.5 py-0.5 text-xs hover:bg-muted', edge.crossRepo && 'border-primary/50', (isAgent(edge) || isAgent(other)) && 'border-dashed border-agent/60')}
                    >
                      {/* The chip is the other node: its status. The link's own status, when it has one, comes apart. */}
                      <svg className="size-2 shrink-0" viewBox="0 0 8 8" aria-hidden>
                        <circle cx="4" cy="4" r="4" className={isAgent(other) && other.status === 'same' ? 'fill-agent' : STATUS_FILL[other.status]} />
                      </svg>
                      <span className={cn('truncate', other.status === 'removed' && 'line-through')}>{other.kind === 'module' && !isAgent(other) ? moduleParts(other.name).base : other.name}</span>
                      {other.repo && other.repo !== node.repo ? <span className="truncate font-mono text-[0.625rem] text-primary">{repoOf(map, other.repo)}</span> : null}
                      {other.status !== 'same' ? <span className={cn('text-[0.625rem] font-semibold uppercase', STATUS_TEXT[other.status])}>{other.status}</span> : null}
                      {edge.status !== 'same' ? (
                        <span className={cn('rounded-sm border px-1 text-[0.5625rem] uppercase', STATUS_TEXT[edge.status])} title={`the link is ${edge.status}`}>
                          link {edge.status}
                        </span>
                      ) : null}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  )
}

/** A module's concepts, every one (a big map's cards fold most of them away). */
function ModuleConcepts({ map, module, onSelect }: { map: SpecMapResponse; module: string; onSelect: (id: string) => void }) {
  const list = useMemo(() => (map.nodes ?? []).filter((n) => n.kind === 'concept' && n.module === module).sort((a, b) => (a.at?.line ?? 0) - (b.at?.line ?? 0)), [map, module])
  if (!list.length) return null
  return (
    <div className="mt-3 border-t pt-2.5">
      <div className="mb-0.5 text-[0.6875rem] font-semibold tracking-wider text-muted-foreground uppercase">
        Defines <span className="font-normal">{list.length}</span>
      </div>
      <ul className="flex flex-wrap gap-1">
        {list.map((n) => (
          <li key={n.id}>
            <button type="button" onClick={() => onSelect(n.id)} title={n.text} className="inline-flex max-w-full cursor-pointer items-center gap-1 rounded-md border px-1.5 py-0.5 text-xs hover:bg-muted">
              <svg className="size-2 shrink-0" viewBox="0 0 8 8" aria-hidden>
                <circle cx="4" cy="4" r="4" className={STATUS_FILL[n.status]} />
              </svg>
              <span className={cn('truncate', n.status === 'removed' && 'line-through')}>{n.name}</span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  )
}

function GroupPanel({ group, map, onSelect, ...author }: { group: SpecMapGroup; map: SpecMapResponse; onSelect: (id: string | null) => void } & AuthorProps) {
  const byId = new Map((map.nodes ?? []).map((n) => [n.id, n]))
  return (
    <div className="p-3 text-sm">
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <div className="text-[0.6875rem] font-semibold tracking-wider text-agent uppercase">
            {group.kind ?? 'group'} <span className="ml-1">added by the agent</span>
          </div>
          <div className="mt-0.5 font-semibold [overflow-wrap:anywhere]">{group.label}</div>
        </div>
        <button type="button" aria-label="Close" onClick={() => onSelect(null)} className="-mt-1 -mr-1 cursor-pointer rounded-lg p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground">
          <XIcon className="size-4" />
        </button>
      </div>
      <AgentBy author={group.author} why={group.why} {...author} />
      <div className="mt-3 border-t pt-2.5">
        <div className="mb-0.5 text-[0.6875rem] font-semibold tracking-wider text-muted-foreground uppercase">
          Members <span className="font-normal">{group.members.length}</span>
        </div>
        <ul className="flex flex-wrap gap-1">
          {group.members.map((id) => {
            const n = byId.get(id)
            return (
              <li key={id}>
                <button type="button" onClick={() => onSelect(id)} className={cn('inline-flex max-w-full cursor-pointer items-center gap-1 rounded-md border px-1.5 py-0.5 text-xs hover:bg-muted', n && isAgent(n) && 'border-dashed border-agent/60')}>
                  <span className="truncate">{n ? (n.kind === 'module' && !isAgent(n) ? moduleParts(n.name).base : n.name) : id}</span>
                  {n?.repo ? <span className="truncate font-mono text-[0.625rem] text-muted-foreground">{repoOf(map, n.repo)}</span> : null}
                </button>
              </li>
            )
          })}
        </ul>
        {group.missing.length ? <p className="mt-2 text-xs text-status-waiting">No longer in the map: <span className="font-mono">{group.missing.join(', ')}</span></p> : null}
      </div>
    </div>
  )
}

function EdgePanel({ edge, map, onSelect, onOpenFile, ...author }: { edge: SpecMapEdge; map: SpecMapResponse; onSelect: (id: string | null) => void; onOpenFile?: (repo: SpecMapRepo, path: string) => boolean } & AuthorProps) {
  const byId = new Map((map.nodes ?? []).map((n) => [n.id, n]))
  const agentEdge = isAgent(edge)
  const end = (id: string) => {
    const n = byId.get(id)
    return (
      <button type="button" onClick={() => onSelect(id)} className={cn('inline-flex max-w-full cursor-pointer items-center gap-1 rounded-md border px-1.5 py-0.5 text-xs hover:bg-muted', n && isAgent(n) && 'border-dashed border-agent/60')}>
        {n ? (
          <svg className="size-2 shrink-0" viewBox="0 0 8 8" aria-hidden>
            <circle cx="4" cy="4" r="4" className={isAgent(n) && n.status === 'same' ? 'fill-agent' : STATUS_FILL[n.status]} />
          </svg>
        ) : null}
        <span className="truncate">{n ? (n.kind === 'module' && !isAgent(n) ? moduleParts(n.name).base : n.name) : id}</span>
        {n?.repo ? <span className="truncate font-mono text-[0.625rem] text-muted-foreground">{repoOf(map, n.repo)}</span> : null}
      </button>
    )
  }
  const repo = edge.at ? (map.repos ?? []).find((r) => r.id === byId.get(edge.from)?.repo) : undefined
  const [missing, setMissing] = useState(false)
  return (
    <div className="p-3 text-sm">
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <div className="text-[0.6875rem] font-semibold tracking-wider text-muted-foreground uppercase">
            <span className={cn(agentEdge && 'text-agent')}>{agentEdge ? 'link' : `${edge.kind} link`}</span>
            {edge.status !== 'same' ? <span className={cn('ml-2', STATUS_TEXT[edge.status])}>{edge.status}</span> : null}
            {edge.crossRepo ? <span className="ml-2 text-primary">across repos</span> : null}
            {edge.broken ? <span className="ml-2 text-destructive">broken</span> : null}
            {agentEdge ? <span className="ml-2 text-agent">added by the agent</span> : null}
          </div>
          <div className="mt-0.5 font-semibold [overflow-wrap:anywhere]">{agentEdge ? (edge.label ?? 'linked') : KIND_LABEL[edge.kind]}</div>
        </div>
        <button type="button" aria-label="Close" onClick={() => onSelect(null)} className="-mt-1 -mr-1 cursor-pointer rounded-lg p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground">
          <XIcon className="size-4" />
        </button>
      </div>
      <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
        {end(edge.from)}
        <ArrowRightIcon className="size-3.5 shrink-0 text-muted-foreground" />
        {end(edge.to)}
      </div>
      {edge.broken ? <p className="mt-2 text-xs text-destructive">Broken: the change removed the module this points at, but the head still names it.</p> : null}
      {edge.via?.length ? <p className="mt-2 text-xs text-muted-foreground">via {edge.via.join(', ')}</p> : null}
      {agentEdge ? <AgentBy author={edge.author} why={edge.why} {...author} /> : null}
      {edge.at ? (
        <div className="mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          <span className="font-mono [overflow-wrap:anywhere]">
            {edge.at.path}:{edge.at.line}
            {edge.at.side === 'base' ? ' (base)' : ''}
          </span>
          {onOpenFile && repo ? (
            <button type="button" className="inline-flex cursor-pointer items-center gap-0.5 text-primary hover:underline" onClick={() => setMissing(!onOpenFile(repo, edge.at!.path))}>
              Open in diff <ArrowUpRightIcon className="size-3" />
            </button>
          ) : null}
          {missing ? <span className="text-dimmer">not changed, so not in the diff</span> : null}
        </div>
      ) : null}
      {edge.notes?.length ? <Notes notes={edge.notes} {...author} /> : null}
    </div>
  )
}

/** A repo as the map names it: its GitHub `owner/name`, else its label (a path). */
const repoName = (r: SpecMapRepo) => r.remote || r.label
const shortId = (id: string) => (id.length > 12 ? id.slice(0, 8) : id)
const repoOf = (map: SpecMapResponse, id: string) => {
  const r = map.repos?.find((x) => x.id === id)
  return r ? repoName(r) : id
}

