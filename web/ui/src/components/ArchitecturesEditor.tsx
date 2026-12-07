import { CircleAlertIcon, Loader2Icon, BoxesIcon, PlusIcon, Trash2Icon } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import { useLocation } from 'wouter'

import { ApiError, api } from '@/api/client'
import type { ArchitectureEntry, ArchitecturesResponse } from '@/api/types'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { useFleet } from '@/hooks/useFleet'
import { archHref } from '@/lib/architectures'

const segItem =
  'h-8 flex-1 rounded-md px-2 text-[0.8125rem] text-muted-foreground data-[state=on]:bg-background data-[state=on]:text-foreground data-[state=on]:shadow-sm dark:data-[state=on]:bg-accent'

/** The editor's row: repos as text, one checkout per line. */
interface Draft {
  id: string
  name: string
  repos: string
  central: string
  map: string
  diff: string
  /** keys this editor does not show, carried through a save */
  extra: Record<string, unknown>
  /** what the host says of each repo (exists, remote), by path */
  checks: Record<string, { exists: boolean; remote: string | null }>
}

const toDraft = (a: ArchitecturesResponse['architectures'][number]): Draft => {
  const { id, name, repos, central, map, diff, lastMap: _lastMap, ...extra } = a
  void _lastMap
  return {
    id,
    name,
    repos: repos.map((r) => r.path).join('\n'),
    central: central ?? '',
    map: map ?? '',
    diff: diff ?? '',
    extra: Object.fromEntries(Object.entries(extra).filter(([k, v]) => k !== 'timeoutMinutes' || v != null)),
    checks: Object.fromEntries(repos.map((r) => [r.path, { exists: r.exists, remote: r.remote }])),
  }
}

const fromDraft = (d: Draft, before: ArchitecturesResponse['architectures'][number] | undefined): ArchitectureEntry => {
  // a remote set by hand in the config (`{ path, remote }`) stays with its path
  const overrides = new Map((before?.repos ?? []).flatMap((r) => (r.remoteOverride ? [[r.path, r.remoteOverride] as const] : [])))
  return {
    ...d.extra,
    id: d.id.trim(),
    name: d.name.trim(),
    repos: d.repos
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .map((path) => (overrides.has(path) ? { path, remote: overrides.get(path) } : { path })),
    central: d.central.trim() || null,
    map: d.map.trim() || null,
    diff: d.diff.trim() || null,
  }
}

const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)

const EXAMPLE: Draft = {
  id: '',
  name: '',
  repos: '',
  central: '',
  map: '',
  diff: '',
  extra: {},
  checks: {},
}

/**
 * Settings → Architectures: per host, the architectures whose checkouts live there (config
 * `architectures`): a name, the repos it spans, an optional central folder, and the commands that
 * write its model JSON — `map` (the current state) and `diff` (what PRs change; `{prs}` gets the PR
 * links). Both write to `{out}` (or stdout). Fleet runs them on that host; nothing here is tied to
 * one tool.
 */
export function ArchitecturesEditor({ host: only }: { host?: string } = {}) {
  const { fleet } = useFleet()
  const [, navigate] = useLocation()
  const hostsKey = (fleet?.hosts ?? [])
    .filter((h) => h.ok !== false && (!only || h.name === only))
    .map((h) => h.name)
    .join('\n')
  const hosts = useMemo(() => (hostsKey ? hostsKey.split('\n') : []), [hostsKey])
  const [host, setHost] = useState<string | null>(null)
  // `host`: that host alone, no picker (its page in Settings → Hosts).
  const current = only ?? host ?? fleet?.self ?? hosts[0] ?? null
  const [data, setData] = useState<Record<string, ArchitecturesResponse | { error: string }>>({})
  const [drafts, setDrafts] = useState<Record<string, Draft[]>>({})
  const [saving, setSaving] = useState(false)
  const [errors, setErrors] = useState<string[]>([])

  const requested = useRef(new Set<string>())
  const load = useCallback(async (h: string) => {
    requested.current.add(h)
    try {
      const r = await api.architectures(h)
      setData((d) => ({ ...d, [h]: r }))
      setDrafts((d) => ({ ...d, [h]: r.architectures.map(toDraft) }))
    } catch (err) {
      const error = err instanceof ApiError && err.status === 501 ? `${h}’s Fleet is too old for architecture maps — update it there` : (err as Error)?.message || 'unreachable'
      setData((d) => ({ ...d, [h]: { error } }))
    }
  }, [])
  useEffect(() => {
    if (current && !requested.current.has(current)) void load(current)
  }, [current, load])

  const loaded = current ? data[current] : undefined
  const list = current ? drafts[current] : undefined
  const setList = (f: (l: Draft[]) => Draft[]) => current && setDrafts((d) => ({ ...d, [current]: f(d[current] ?? []) }))
  const patch = (i: number, p: Partial<Draft>) => setList((l) => l.map((d, j) => (j === i ? { ...d, ...p } : d)))

  const save = async () => {
    if (!current || !list || !loaded || 'error' in loaded) return
    setSaving(true)
    setErrors([])
    try {
      const body = list.map((d) => fromDraft({ ...d, id: d.id.trim() || slug(d.name) }, loaded.architectures.find((a) => a.id === d.id)))
      const r = await api.saveArchitectures(current, body)
      setData((d) => ({ ...d, [current]: r }))
      setDrafts((d) => ({ ...d, [current]: r.architectures.map(toDraft) }))
      toast.success(`Saved on ${current}`)
    } catch (err) {
      const errs = (err instanceof ApiError && (err.data as { errors?: string[] } | null)?.errors) || [(err as Error)?.message || 'could not save']
      setErrors(errs)
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="space-y-4">
      <p className="text-xs text-muted-foreground">
        An architecture is a map of a system that spans several repos. Fleet runs its commands on the host that has the checkouts and draws the model they write (Fleet’s architecture model JSON). The <b>map</b> command builds the current state; the <b>diff</b> command builds what a set of PRs changes, for Code Review. Put <code>{'{out}'}</code> where the model file goes (else Fleet reads stdout) and{' '}
        <code>{'{prs}'}</code> where the PR links go. They run in the central folder (else the home folder) with <code>FLEET_ARCH_*</code> variables set.
      </p>
      {hosts.length > 1 ? (
        <ToggleGroup type="single" value={current ?? ''} onValueChange={(v) => v && setHost(v)} spacing={0} aria-label="Host" className="w-full rounded-lg bg-muted p-1">
          {hosts.map((h) => (
            <ToggleGroupItem key={h} value={h} className={segItem}>
              {h}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      ) : null}
      {!loaded ? (
        <p className="flex items-center gap-2 text-xs text-muted-foreground">
          <Loader2Icon className="size-3.5 animate-spin" /> Loading…
        </p>
      ) : 'error' in loaded ? (
        <p className="flex items-start gap-1.5 text-xs text-status-waiting">
          <CircleAlertIcon className="mt-0.5 size-3.5 shrink-0" />
          {loaded.error}
        </p>
      ) : (
        <>
          {(list ?? []).map((d, i) => (
            <fieldset key={i} className="space-y-2 rounded-xl border p-3">
              <div className="flex items-center gap-2">
                <Input aria-label="Name" placeholder="Name (e.g. Shop)" value={d.name} onChange={(e) => patch(i, { name: e.target.value })} className="h-8 flex-1" />
                <Input aria-label="Id" placeholder={slug(d.name) || 'id'} value={d.id} onChange={(e) => patch(i, { id: e.target.value })} className="h-8 w-36 font-mono text-xs" title="Id (lower-case, dashes): stays the same when the name changes" />
                {d.id && loaded.architectures.some((a) => a.id === d.id) ? (
                  <Button variant="ghost" size="icon" className="size-8" title="Open on the Architecture screen" onClick={() => navigate(archHref(current, d.id))}>
                    <BoxesIcon />
                  </Button>
                ) : null}
                <Button variant="ghost" size="icon" className="size-8" aria-label="Remove" onClick={() => setList((l) => l.filter((_, j) => j !== i))}>
                  <Trash2Icon />
                </Button>
              </div>
              <label className="block space-y-1">
                <span className="text-xs text-muted-foreground">Repos: a checkout per line, on {current}</span>
                <Textarea value={d.repos} onChange={(e) => patch(i, { repos: e.target.value })} rows={Math.max(2, d.repos.split('\n').length)} placeholder={'~/Code/shop-api\n~/Code/shop-web'} className="font-mono text-xs" />
              </label>
              {Object.keys(d.checks).length ? (
                <ul className="space-y-0.5 text-[11px] text-muted-foreground">
                  {Object.entries(d.checks).map(([p, c]) => (
                    <li key={p} className={c.exists ? '' : 'text-status-waiting'}>
                      <span className="font-mono">{p}</span> → {c.exists ? (c.remote ?? 'no GitHub remote: its PRs are not matched') : 'missing'}
                    </li>
                  ))}
                </ul>
              ) : null}
              <label className="block space-y-1">
                <span className="text-xs text-muted-foreground">Central folder (optional): where the commands run, e.g. a repo with shared architecture files</span>
                <Input value={d.central} onChange={(e) => patch(i, { central: e.target.value })} placeholder="~/Code/shop-architecture" className="h-8 font-mono text-xs" />
              </label>
              <label className="block space-y-1">
                <span className="text-xs text-muted-foreground">Map command: writes the current model to {'{out}'}</span>
                <Input value={d.map} onChange={(e) => patch(i, { map: e.target.value })} placeholder="node tools/arch.mjs map --out {out}" className="h-8 font-mono text-xs" />
              </label>
              <label className="block space-y-1">
                <span className="text-xs text-muted-foreground">Diff command: writes what {'{prs}'} change to {'{out}'}</span>
                <Input value={d.diff} onChange={(e) => patch(i, { diff: e.target.value })} placeholder="node tools/arch.mjs diff {prs} --out {out}" className="h-8 font-mono text-xs" />
              </label>
            </fieldset>
          ))}
          {errors.length ? (
            <ul role="alert" className="space-y-0.5 text-xs text-destructive">
              {errors.map((e) => (
                <li key={e}>{e}</li>
              ))}
            </ul>
          ) : null}
          <div className="flex items-center gap-2">
            <Button variant="outline" size="sm" onClick={() => setList((l) => [...l, { ...EXAMPLE }])}>
              <PlusIcon />
              Add architecture
            </Button>
            <div className="flex-1" />
            <Button variant="ghost" size="sm" disabled={saving} onClick={() => current && void load(current)}>
              Revert
            </Button>
            <Button size="sm" disabled={saving} onClick={() => void save()}>
              {saving ? <Loader2Icon className="animate-spin" /> : null}
              Save on {current}
            </Button>
          </div>
        </>
      )}
    </div>
  )
}
