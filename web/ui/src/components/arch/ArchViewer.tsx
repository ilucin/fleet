import { AlertTriangleIcon, LoaderCircleIcon, RefreshCwIcon } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'

import { api, type ArchTarget } from '@/api/client'
import { Button } from '@/components/ui/button'
import { useArchBuild } from '@/hooks/useArchBuild'
import { useNow } from '@/hooks/useNow'
import { useTheme } from '@/hooks/useTheme'
import { relTime } from '@/lib/format'
import { cn } from '@/lib/utils'

/** What is selected on the map: a box (with its place in the model) or a bundle of relations. */
export interface ArchSelection {
  type: 'node' | 'bundle'
  id: string
  title: string
  kind: string
  /** the boxes above it, outermost first */
  path: string[]
  repo: string | null
  file: string | null
  line: number | null
  description: string | null
  diff: string | null
}

interface MapNode {
  id: string
  title?: string
  kind?: string
  parent?: string | null
  repo?: string | null
  file?: string | null
  line?: number | null
  description?: string | null
  diff?: string | null
}
interface MapHook {
  S?: { sel?: { type: string; id?: string; edgeIds?: string[] } | null }
  M?: { byId: Map<string, MapNode>; edges: { id: string; source: string; target: string; title?: string; kind?: string }[] }
}

/** The viewer's selection, read through its test hook (`window.__map`, same origin). */
function readSelection(win: Window | null | undefined): ArchSelection | null {
  let map: MapHook | undefined
  try {
    map = (win as unknown as { __map?: MapHook } | null)?.__map
  } catch {
    return null
  }
  const sel = map?.S?.sel
  if (!sel || !map?.M) return null
  const byId = map.M.byId
  if (sel.type === 'node' && sel.id) {
    const n = byId.get(sel.id)
    if (!n) return null
    const path: string[] = []
    for (let p = n.parent ? byId.get(n.parent) : undefined; p && p.id !== '__root'; p = p.parent ? byId.get(p.parent) : undefined) path.unshift(p.title ?? p.id)
    return { type: 'node', id: n.id, title: n.title ?? n.id, kind: n.kind ?? 'box', path, repo: n.repo ?? null, file: n.file ?? null, line: n.line ?? null, description: n.description ?? null, diff: n.diff ?? null }
  }
  if (sel.type === 'bundle' && sel.edgeIds?.length) {
    const e = map.M.edges.find((x) => x.id === sel.edgeIds![0])
    if (!e) return null
    const a = byId.get(e.source)?.title ?? e.source
    const b = byId.get(e.target)?.title ?? e.target
    return { type: 'bundle', id: sel.edgeIds.join(','), title: `${a} → ${b}`, kind: `${sel.edgeIds.length} relation${sel.edgeIds.length > 1 ? 's' : ''}`, path: [], repo: null, file: null, line: null, description: e.title ?? null, diff: null }
  }
  return null
}

const elapsed = (ms: number) => (ms < 60_000 ? `${Math.max(1, Math.round(ms / 1000))} s` : `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s`)

/**
 * One architecture build drawn by the viewer (web/arch-viewer, in a frame): a status line (building,
 * when it was built, what it holds, Rebuild, the command's output on a failure) over the map.
 */
export function ArchViewer({
  host,
  id,
  target,
  onSelect,
  toolbar,
  overlay,
  frameRef,
  className,
}: {
  host: string
  id: string
  target: ArchTarget
  /** the map's selection, as it changes */
  onSelect?: (sel: ArchSelection | null) => void
  /** more controls at the end of the status line */
  toolbar?: React.ReactNode
  /** drawn over the map (a caption) */
  overlay?: React.ReactNode
  /** the viewer's frame, for a caller that drives the map (same origin: `window.__map`) */
  frameRef?: React.RefObject<HTMLIFrameElement | null>
  className?: string
}) {
  const { build, error, rebuild } = useArchBuild(host, id, target)
  const { resolved } = useTheme()
  const now = useNow(1000)
  const [showLog, setShowLog] = useState(false)
  const ownFrame = useRef<HTMLIFrameElement>(null)
  const frame = frameRef ?? ownFrame
  const busy = build?.state === 'queued' || build?.state === 'building'
  const ready = !!build?.hasModel
  const src = ready ? api.archViewUrl(host, id, { ...target, theme: resolved, v: build?.builtAt ?? null }) : null

  // The selection, polled (the viewer posts nothing; it is read through its hook).
  const onSelectRef = useRef(onSelect)
  useEffect(() => {
    onSelectRef.current = onSelect
  }, [onSelect])
  useEffect(() => {
    if (!onSelect) return
    let last = ''
    const t = setInterval(() => {
      const sel = readSelection(frame.current?.contentWindow)
      const sig = sel ? `${sel.type}:${sel.id}` : ''
      if (sig !== last) {
        last = sig
        onSelectRef.current?.(sel)
      }
    }, 400)
    return () => {
      clearInterval(t)
      onSelectRef.current?.(null)
    }
  }, [onSelect, src, frame])

  const stats = build?.stats
  const what = target.kind === 'diff' ? 'diff' : 'map'
  let line: React.ReactNode
  if (error) line = <span className="text-destructive">{error}</span>
  else if (!build) line = <span>Asking {host}…</span>
  else if (build.state === 'queued') line = <span>Waiting for another build of {build.name} to finish…</span>
  else if (build.state === 'building')
    line = (
      <span>
        Building the {what} on {host}… {build.startedAt ? elapsed(now - build.startedAt) : ''}
        {ready ? ' · showing the previous one' : ''}
      </span>
    )
  else if (build.state === 'error') line = <span className="text-destructive">The {what} did not build: {build.error}</span>
  else if (build.builtAt)
    line = (
      <span>
        Built {relTime(build.builtAt, now)} on {host}
        {build.durationMs ? ` in ${elapsed(build.durationMs)}` : ''}
        {stats ? ` · ${stats.boxes} boxes · ${stats.relations} relations` : ''}
        {stats?.counts ? ` · ${stats.counts.added} added, ${stats.counts.changed} changed, ${stats.counts.removed} removed` : ''}
      </span>
    )
  else line = <span>Not built yet</span>

  return (
    <div className={cn('flex min-h-0 min-w-0 flex-1 flex-col', className)}>
      <div className="flex min-h-10 flex-wrap items-center gap-2 border-b px-3 py-1.5 text-xs text-muted-foreground">
        {busy ? <LoaderCircleIcon className="size-3.5 shrink-0 animate-spin" /> : build?.state === 'error' ? <AlertTriangleIcon className="size-3.5 shrink-0 text-destructive" /> : null}
        <span className="min-w-0 flex-1 truncate" title={build?.prs.length ? build.prs.join(' + ') : undefined}>
          {line}
        </span>
        {stats?.notice ? <span className="truncate text-amber-600 dark:text-amber-400">{stats.notice}</span> : null}
        {build?.log && (build.state === 'error' || busy) ? (
          <Button variant="ghost" size="sm" className="h-7" onClick={() => setShowLog((v) => !v)}>
            {showLog ? 'Hide output' : 'Output'}
          </Button>
        ) : null}
        <Button variant="ghost" size="sm" className="h-7" disabled={busy || !build} title={`Build the ${what} again now`} onClick={() => void rebuild()}>
          <RefreshCwIcon className="size-3.5" />
          Rebuild
        </Button>
        {toolbar}
      </div>
      {showLog && build?.log ? <pre className="max-h-48 shrink-0 overflow-auto border-b bg-muted/40 px-3 py-2 font-mono text-[11px] leading-4 whitespace-pre-wrap">{build.log}</pre> : null}
      <div className="relative min-h-0 flex-1">
        {src ? (
          <iframe key={src} ref={frame} src={src} title={`${build?.name ?? id} architecture ${what}`} className="absolute inset-0 size-full border-0 bg-background" />
        ) : (
          <div className="absolute inset-0 grid place-items-center p-6 text-center text-sm text-muted-foreground">
            {busy ? `The first ${what} is building on ${host}. It shows here when it is done.` : build?.state === 'error' ? `No ${what} yet: the build failed (Output shows why).` : ''}
          </div>
        )}
        {overlay}
      </div>
    </div>
  )
}
