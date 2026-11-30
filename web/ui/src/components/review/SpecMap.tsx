import { ArrowUpRightIcon, LocateFixedIcon, MinusIcon, PlusIcon, XIcon } from 'lucide-react'
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'

import type { SpecMapNode, SpecMapRepo, SpecMapResponse, SpecMapStatus } from '@/api/types'
import { inlineParts } from '@/lib/plain'
import { CARD_HEAD, ROW_H, clip, layoutMap, moduleParts, neighbours, visibleIds, type MapLayout } from '@/lib/specMap'
import { cn } from '@/lib/utils'

// The review's Map view: the spec map (GET …/spec-map) drawn as bands of module cards, the
// concepts each defines as rows, coloured by what the change did. Drag to pan, wheel / pinch /
// buttons to zoom. A click selects a card or row (`focus`): its text, source and neighbours open
// beside the map. Items from another layer than the files (`source` other than `spec`) are drawn
// dashed, so a later agent layer reads apart.

export interface SpecMapViewProps {
  map: SpecMapResponse
  /** the selected node (controlled when given) */
  focus?: string | null
  onFocus?: (id: string | null) => void
  /** open an item's file in the diff; false when that file is not in it */
  onOpenFile?: (repo: SpecMapRepo, path: string) => boolean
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

interface View {
  x: number
  y: number
  k: number
}
const MIN_K = 0.15
const MAX_K = 2.5
const clampK = (k: number) => Math.min(MAX_K, Math.max(MIN_K, k))

function fitView(layout: MapLayout, w: number, h: number): View {
  if (!layout.width || !layout.height || !w || !h) return { x: 16, y: 16, k: 1 }
  const pad = 24
  const k = clampK(Math.min((w - pad * 2) / layout.width, (h - pad * 2) / layout.height, 1))
  return { x: Math.round((w - layout.width * k) / 2), y: pad, k }
}

export function SpecMapView({ map, focus, onFocus, onOpenFile }: SpecMapViewProps) {
  const changes = (map.stats?.changed ?? 0) > 0
  const [changedOnly, setChangedOnly] = useState(changes)
  const [hidden, setHidden] = useState<ReadonlySet<string>>(() => new Set())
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
  const filter = useMemo(() => ({ changedOnly: changedOnly && changes, hidden }), [changedOnly, changes, hidden])
  const visible = useMemo(() => visibleIds(map, filter, selected), [map, filter, selected])
  const layout = useMemo(() => layoutMap(map, visible, selected), [map, visible, selected])
  const linked = useMemo(() => {
    if (!selected) return null
    const s = new Set([selected])
    for (const e of map.edges ?? []) {
      if (e.from === selected) s.add(e.to)
      if (e.to === selected) s.add(e.from)
    }
    return s
  }, [map, selected])

  // --- pan / zoom -------------------------------------------------------------
  const boxRef = useRef<HTMLDivElement>(null)
  const [view, setView] = useState<View>({ x: 16, y: 16, k: 1 })
  const fit = useCallback(() => {
    const el = boxRef.current
    if (el) setView(fitView(layout, el.clientWidth, el.clientHeight))
  }, [layout])
  // Fit when what is drawn changes shape (a filter, new data), not on every selection.
  const shape = `${filter.changedOnly}|${[...hidden].join(',')}|${layout.bands.length}|${layout.cards.length}`
  const fitted = useRef<string | null>(null)
  useEffect(() => {
    if (fitted.current === shape) return
    fitted.current = shape
    fit()
  }, [shape, fit])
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
  const dim = (id: string) => linked != null && !linked.has(id)
  const repos = map.repos ?? []

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div className="flex flex-wrap items-center gap-1.5 border-b px-2 py-1.5 text-xs">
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
        <span className="ml-auto text-muted-foreground tabular-nums">
          {map.stats ? `${map.stats.modules} modules · ${map.stats.concepts} concepts${map.stats.crossRepo ? ` · ${map.stats.crossRepo} across repos` : ''}` : null}
        </span>
      </div>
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
        {!layout.cards.length ? (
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
          </defs>
          <g transform={`translate(${view.x},${view.y}) scale(${view.k})`}>
            {layout.bands.map((b) => (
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
            ))}
            {layout.edges.map(({ edge: e, d }) => {
              const on = selected != null && (e.from === selected || e.to === selected)
              return (
                <path
                  key={e.id}
                  d={d}
                  fill="none"
                  className={cn(e.crossRepo ? 'stroke-primary' : EDGE_STROKE[e.status], on && e.status === 'same' && !e.crossRepo && 'stroke-foreground/70', selected && !on && 'opacity-15')}
                  strokeWidth={(e.crossRepo ? 2 : e.kind === 'refers' ? 1.25 : 1.6) * (on ? 1.6 : 1)}
                  strokeDasharray={e.source !== 'spec' ? '8 5' : DASH[e.kind]}
                  markerEnd={`url(#sm-arrow-${e.crossRepo ? 'cross' : e.status})`}
                >
                  <title>{`${byId.get(e.from)?.name ?? e.from} ${KIND_LABEL[e.kind] ?? e.kind} ${byId.get(e.to)?.name ?? e.to}${e.crossRepo ? ' (across repos)' : ''}${e.status !== 'same' ? ` — ${e.status}` : ''}`}</title>
                </path>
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
                      {clip(`${dir}${dir ? ' · ' : ''}${m.stats?.concepts ?? 0} concepts · ${m.stats?.specs ?? 0} specs`, 38)}
                    </text>
                    {m.status !== 'same' ? (
                      <text x={c.x + c.w - 10} y={c.y + 20} textAnchor="end" className={cn('text-[9.5px] font-semibold tracking-wider uppercase', STATUS_FILL[m.status])}>
                        {m.status}
                      </text>
                    ) : null}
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
                      </g>
                    )
                  })}
                  {c.more > 0 ? (
                    <text x={c.x + 25} y={c.y + CARD_HEAD + c.rows.length * ROW_H + 15} className="fill-muted-foreground text-[11px] italic">
                      +{c.more} more {c.rows.length ? '' : 'concepts'}
                    </text>
                  ) : null}
                </g>
              )
            })}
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
        <Legend />
        {sel ? (
          <div onClick={(e) => e.stopPropagation()} onPointerDown={(e) => e.stopPropagation()} className="absolute inset-x-2 bottom-2 max-h-[48%] cursor-auto overflow-y-auto rounded-xl border bg-background/95 shadow-lg backdrop-blur select-text md:inset-x-auto md:top-2 md:right-2 md:bottom-2 md:max-h-none md:w-96">
            <NodePanel node={sel} map={map} repo={repoById.get(sel.repo) ?? null} onSelect={select} onOpenFile={onOpenFile} />
          </div>
        ) : null}
      </div>
    </div>
  )
}

function MapButton({ label, onClick, children }: { label: string; onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" aria-label={label} title={label} onClick={onClick} className="flex size-9 items-center justify-center rounded-xl border bg-background/90 text-muted-foreground shadow-sm backdrop-blur hover:text-foreground [&_svg]:size-4">
      {children}
    </button>
  )
}

function Legend() {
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

function NodePanel({ node, map, repo, onSelect, onOpenFile }: { node: SpecMapNode; map: SpecMapResponse; repo: SpecMapRepo | null; onSelect: (id: string | null) => void; onOpenFile?: (repo: SpecMapRepo, path: string) => boolean }) {
  const near = useMemo(() => neighbours(map, node.id), [map, node.id])
  const groups = useMemo(() => {
    const g = new Map<string, typeof near>()
    for (const n of near) {
      const label = n.out ? KIND_LABEL[n.edge.kind] : KIND_LABEL_IN[n.edge.kind]
      g.set(label, [...(g.get(label) ?? []), n])
    }
    return [...g.entries()]
  }, [near])
  const findTerm = (name: string) => {
    const own = `c:${node.repo}:${name}`
    const hit = map.nodes?.find((n) => n.id === own) ?? map.nodes?.find((n) => n.kind === 'concept' && n.name === name)
    if (hit) onSelect(hit.id)
  }
  const module = node.module ? map.nodes?.find((n) => n.id === node.module) : null
  const [missing, setMissing] = useState(false)
  return (
    <div className="p-3 text-sm">
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <div className="text-[0.6875rem] font-semibold tracking-wider text-muted-foreground uppercase">
            {node.kind}
            {node.status !== 'same' ? <span className={cn('ml-2', STATUS_TEXT[node.status])}>{node.status}</span> : null}
            {node.source !== 'spec' ? <span className="ml-2 text-primary">{node.source}</span> : null}
          </div>
          <div className="mt-0.5 font-semibold [overflow-wrap:anywhere]">{node.kind === 'module' ? `${node.name}.plain` : node.name}</div>
          <div className="mt-0.5 truncate font-mono text-xs text-muted-foreground" title={repo?.root ?? undefined}>
            {repo ? repoName(repo) : node.repo}
            {module ? ` · ${moduleParts(module.name).base}` : ''}
          </div>
        </div>
        <button type="button" aria-label="Close" onClick={() => onSelect(null)} className="-mt-1 -mr-1 cursor-pointer rounded-lg p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground">
          <XIcon className="size-4" />
        </button>
      </div>
      {node.text ? (
        <p className={cn('mt-2.5 font-serif leading-relaxed [font-family:ui-serif,Georgia,serif]', node.status === 'removed' && 'text-muted-foreground line-through decoration-diff-del/60')}>
          <Inline text={node.text} onTerm={findTerm} />
        </p>
      ) : null}
      {node.oldText != null ? (
        <div className="mt-2 rounded-md border border-diff-del/25 bg-diff-del/[0.05] px-2.5 py-1.5">
          <div className="text-[0.6875rem] font-semibold tracking-wider text-diff-del uppercase">Before</div>
          <p className="font-serif text-[0.92em] leading-relaxed text-muted-foreground [font-family:ui-serif,Georgia,serif]">
            <Inline text={node.oldText} onTerm={findTerm} />
          </p>
        </div>
      ) : null}
      <div className="mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
        <span className="font-mono [overflow-wrap:anywhere]">
          {node.at.path}:{node.at.line}
          {node.at.side === 'base' ? ' (base)' : ''}
        </span>
        {onOpenFile && repo ? (
          <button
            type="button"
            className="inline-flex cursor-pointer items-center gap-0.5 text-primary hover:underline"
            onClick={() => setMissing(!onOpenFile(repo, node.at.path))}
          >
            Open in diff <ArrowUpRightIcon className="size-3" />
          </button>
        ) : null}
        {missing ? <span className="text-dimmer">not changed, so not in the diff</span> : null}
      </div>
      {groups.length ? (
        <div className="mt-3 space-y-2 border-t pt-2.5">
          {groups.map(([label, list]) => (
            <div key={label}>
              <div className="mb-0.5 text-[0.6875rem] font-semibold tracking-wider text-muted-foreground uppercase">
                {label} <span className="font-normal">{list.length}</span>
              </div>
              <ul className="flex flex-wrap gap-1">
                {list.map(({ edge, node: other }) => (
                  <li key={edge.id}>
                    <button
                      type="button"
                      onClick={() => onSelect(other.id)}
                      title={`${other.text}${edge.via?.length ? `\n\n${edge.via.join(', ')}` : ''}`}
                      className={cn('inline-flex max-w-full cursor-pointer items-center gap-1 rounded-md border px-1.5 py-0.5 text-xs hover:bg-muted', edge.crossRepo && 'border-primary/50', edge.status !== 'same' && STATUS_TEXT[edge.status])}
                    >
                      <span className="truncate">{other.kind === 'module' ? moduleParts(other.name).base : other.name}</span>
                      {other.repo !== node.repo ? <span className="truncate font-mono text-[0.625rem] text-primary">{repoOf(map, other.repo)}</span> : null}
                      {edge.status !== 'same' ? <span className="text-[0.625rem] uppercase">{edge.status}</span> : null}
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

/** A repo as the map names it: its GitHub `owner/name`, else its label (a path). */
const repoName = (r: SpecMapRepo) => r.remote || r.label
const repoOf = (map: SpecMapResponse, id: string) => {
  const r = map.repos?.find((x) => x.id === id)
  return r ? repoName(r) : id
}

