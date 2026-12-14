import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  AlarmClockIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ClockPlusIcon,
  ExternalLinkIcon,
  GitPullRequestIcon,
  Link2Icon,
  ListTodoIcon,
  Loader2Icon,
  type LucideIcon,
  MessagesSquareIcon,
  MoonIcon,
  RefreshCwIcon,
  SearchIcon,
  SunIcon,
  UnlinkIcon,
  UsersRoundIcon,
  XIcon,
} from 'lucide-react'
import { toast } from 'sonner'
import { useLocation } from 'wouter'

import { api } from '@/api/client'
import type { ConnectionsSettings, GithubLink, GithubStatus, ProductiveLink, VerandaLink } from '@/api/types'
import { HostBadge } from '@/components/HostBadge'
import { ScreenHeader } from '@/components/ScreenHeader'
import { StatusDot } from '@/components/StatusDot'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { useFleet } from '@/hooks/useFleet'
import { refreshGithub, useGithub } from '@/hooks/useGithub'
import { useNow } from '@/hooks/useNow'
import { useSettings } from '@/hooks/useSettings'
import { refreshProductive, useProductive } from '@/hooks/useProductive'
import { refreshSlack, SLACK_DURATIONS, slackLeft, useSlack } from '@/hooks/useSlack'
import { useSwipeBack } from '@/hooks/useSwipeBack'
import { refreshVeranda, useVeranda } from '@/hooks/useVeranda'
import { connectionRows, countStates, sortRows, type ConnectionRow, type ConnectionState } from '@/lib/connectionRows'
import { CONNECTION_KINDS, CONNECTION_LABEL, DEFAULT_KEEP_OPTIONS, KEEP_OPTIONS, keepLabel, keepValue, minutesLabel } from '@/lib/connections'
import { relTime } from '@/lib/format'
import type { ConnectionKind } from '@/lib/sessions'
import { cn } from '@/lib/utils'

const ICON: Record<ConnectionKind, LucideIcon> = { slack: MessagesSquareIcon, github: GitPullRequestIcon, productive: ListTodoIcon, veranda: UsersRoundIcon }

const STATE_LABEL: Record<ConnectionState, string> = { waking: 'Waking', awake: 'Awake', asleep: 'Asleep', ended: 'Ended' }
const STATE_HINT: Record<ConnectionState, string> = {
  waking: 'Something came in for these; their sessions are being brought back.',
  awake: 'The session is running. It goes to sleep after its idle time; the connection stays.',
  asleep: 'The session is closed but the connection holds: the next message, mention or review wakes it.',
  ended: 'Disconnected, expired, or its PR / task closed. Nothing wakes these.',
}
const STATE_ICON: Record<ConnectionState, LucideIcon> = { waking: AlarmClockIcon, awake: SunIcon, asleep: MoonIcon, ended: UnlinkIcon }

const END_LABEL: Record<string, string> = {
  expired: 'expired',
  unlinked: 'disconnected',
  'room-closed': 'room closed',
  'session-gone': 'session could not be woken',
  closed: 'closed',
  merged: 'merged',
  'closed-by-owner': 'session closed by you',
  gone: 'session gone',
}

const chip = 'h-8 rounded-full border border-border bg-card px-3 text-xs data-[state=on]:border-primary/50 data-[state=on]:bg-accent'

type StateFilter = 'live' | ConnectionState | 'all'

/**
 * `#/connections`: every connection across the fleet — Slack threads, GitHub PRs, Productive tasks,
 * Veranda rooms — grouped by what their session is doing (waking, awake, asleep) with the ended
 * ones last. A connection outlives its session: closing a session only puts it to sleep, the next
 * event wakes it, so this is where you manage what reaches the fleet. Per connection: how long its
 * session may idle before it sleeps, extend (Slack, Veranda), disconnect, reconnect. Settings on
 * top: the default idle time for every connection and each bridge's state.
 */
export function ConnectionsScreen({ layout = 'screen' }: { layout?: 'screen' | 'pane' }) {
  const pane = layout === 'pane'
  const [, navigate] = useLocation()
  const slack = useSlack()
  const github = useGithub()
  const productive = useProductive()
  const veranda = useVeranda()
  const { fleet } = useFleet()
  const now = useNow(30_000)
  const [kind, setKind] = useState<ConnectionKind | 'all'>('all')
  const [stateFilter, setStateFilter] = useState<StateFilter>('live')
  const [query, setQuery] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)

  const available = CONNECTION_KINDS.filter((k) =>
    k === 'slack' ? Boolean(slack?.enabled) : k === 'veranda' ? Boolean(veranda?.configured && veranda.enabled) : k === 'github' ? Boolean(github?.enabled) : Boolean(productive?.enabled),
  )
  const all = useMemo(
    () => sortRows(connectionRows({ slack, github, productive, veranda: veranda?.configured ? veranda : null }, fleet?.hosts)),
    [slack, github, productive, veranda, fleet?.hosts],
  )
  const ofKind = kind === 'all' ? all : all.filter((r) => r.kind === kind)
  const counts = countStates(ofKind)
  const q = query.trim().toLowerCase()
  const shown = ofKind.filter(
    (r) =>
      (stateFilter === 'all' || (stateFilter === 'live' ? r.state !== 'ended' : r.state === stateFilter)) &&
      (!q || [r.place, r.title, r.sessionName, r.host, r.task, r.session].some((x) => x?.toLowerCase().includes(q))),
  )
  const groups = (['waking', 'awake', 'asleep', 'ended'] as ConnectionState[]).map((st) => [st, shown.filter((r) => r.state === st)] as const).filter(([, rs]) => rs.length)

  const refresh = async () => {
    setRefreshing(true)
    await Promise.all([refreshSlack(), refreshGithub(), refreshProductive(), refreshVeranda()]).finally(() => setRefreshing(false))
  }

  const act = async (key: string, what: string, fn: () => Promise<unknown>) => {
    if (busy) return
    setBusy(key)
    try {
      await fn()
    } catch (err) {
      toast.error(`${what} failed`, { description: err instanceof Error ? err.message : String(err) })
    } finally {
      setBusy(null)
    }
  }
  const refreshKind = (k: ConnectionKind) => (k === 'slack' ? refreshSlack() : k === 'github' ? refreshGithub() : k === 'productive' ? refreshProductive() : refreshVeranda())

  const setKeep = (r: ConnectionRow, keep: string) =>
    act(r.id, 'Sleep after idle', async () => {
      const k = keep === 'default' ? null : keep
      if (r.kind === 'slack') await api.slackKeep(r.id, k)
      else if (r.kind === 'github') await api.githubKeep(r.id, k, r.bridge)
      else if (r.kind === 'productive') await api.productiveKeep(r.id, k, r.bridge)
      else await api.verandaKeep((r.raw as VerandaLink).room, k)
      toast.success(keep === 'never' ? 'Never sleeps' : keep === 'default' ? 'Sleeps after the default idle time' : `Sleeps after ${minutesLabel(parseInt(keep, 10))} idle`, { description: r.place })
      await refreshKind(r.kind)
    })

  const disconnect = (r: ConnectionRow) =>
    act(r.id, 'Disconnect', async () => {
      if (r.kind === 'slack') await api.slackUnlink(r.id)
      else if (r.kind === 'github') await api.githubUnlink(r.id, r.bridge)
      else if (r.kind === 'productive') await api.productiveUnlink(r.id, r.bridge)
      else await api.verandaUnlink((r.raw as VerandaLink).room)
      toast.success('Disconnected', { description: `${CONNECTION_LABEL[r.kind]} · ${r.place}` })
      await refreshKind(r.kind)
    })

  const extend = (r: ConnectionRow, minutes: number | 'forever') =>
    act(r.id, 'Extend', async () => {
      if (r.kind === 'slack') {
        const l = await api.slackRelink(r.id, minutes)
        toast.success('Slack connection extended', { description: l.until == null ? 'no end' : `${slackLeft(l.until, Date.now())} left` })
      } else if (r.kind === 'veranda' && minutes !== 'forever') {
        const l = await api.verandaExtend((r.raw as VerandaLink).room, minutes)
        toast.success('Veranda connection extended', { description: `${slackLeft(l.until, Date.now())} left` })
      }
      await refreshKind(r.kind)
    })

  const reconnect = (r: ConnectionRow) =>
    act(r.id, 'Reconnect', async () => {
      if (r.kind === 'slack') await api.slackRelink(r.id)
      else if (r.kind === 'github' || r.kind === 'productive') {
        const l = r.raw as GithubLink | ProductiveLink
        const body = { host: r.host, session: r.session, url: l.url, task: l.task, keep: keepValue(l.keep) }
        if (r.kind === 'github') await api.githubLink(body)
        else await api.productiveLink(body)
      }
      toast.success('Reconnected', { description: `${CONNECTION_LABEL[r.kind]} · ${r.place}` })
      await refreshKind(r.kind)
    })

  const back = () => {
    if (!pane && window.history.length > 1) window.history.back()
    else navigate('/', { replace: !pane })
  }
  const screenRef = useRef<HTMLDivElement>(null)
  useSwipeBack(screenRef, back, !pane)

  const loading = !slack && !github && !productive && !veranda
  const refreshButton = (
    <Button variant="ghost" size="icon" aria-label="Refresh connections" title="Refresh" onClick={() => void refresh()} disabled={refreshing} className={cn('shrink-0 size-11 rounded-xl', !pane && '-my-1.5')}>
      <RefreshCwIcon className={cn('size-5', refreshing && 'animate-spin')} />
    </Button>
  )

  const content = (
    <div className={cn('mx-auto w-full space-y-4 px-4 pt-3 pb-[max(1.5rem,env(safe-area-inset-bottom))]', pane ? 'max-w-5xl' : 'max-w-lg md:max-w-3xl')}>
      <SettingsCard available={available} slack={slack} github={github} productive={productive} veranda={veranda} />

      <div className="space-y-2">
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          {(['waking', 'awake', 'asleep', 'ended'] as ConnectionState[]).map((st) => {
            const Icon = STATE_ICON[st]
            const on = stateFilter === st
            return (
              <button
                key={st}
                type="button"
                onClick={() => setStateFilter(on ? 'live' : st)}
                aria-pressed={on}
                className={cn('flex items-center gap-2.5 rounded-xl border bg-card px-3 py-2 text-left transition-colors hover:bg-accent/60', on && 'border-primary/50 bg-accent')}
              >
                <Icon className={cn('size-4 shrink-0', st === 'awake' ? 'text-status-busy' : st === 'waking' ? 'text-status-waiting' : 'text-dimmer')} />
                <span className="min-w-0">
                  <span className="block text-lg leading-tight font-semibold tabular-nums">{counts[st]}</span>
                  <span className="block text-xs text-muted-foreground">{STATE_LABEL[st]}</span>
                </span>
              </button>
            )
          })}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <ToggleGroup type="single" value={kind} onValueChange={(v) => v && setKind(v as ConnectionKind | 'all')} aria-label="Kind" className="flex-wrap justify-start">
            <ToggleGroupItem value="all" className={chip}>
              All
            </ToggleGroupItem>
            {CONNECTION_KINDS.filter((k) => available.includes(k) || all.some((r) => r.kind === k)).map((k) => {
              const Icon = ICON[k]
              const n = all.filter((r) => r.kind === k && r.state !== 'ended').length
              return (
                <ToggleGroupItem key={k} value={k} className={chip}>
                  <Icon className="size-3.5" />
                  {CONNECTION_LABEL[k]}
                  {n ? <span className="text-dimmer tabular-nums">{n}</span> : null}
                </ToggleGroupItem>
              )
            })}
          </ToggleGroup>
          <div className="relative ml-auto w-full sm:w-56">
            <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-dimmer" />
            <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Find a connection" className="h-8 pl-8 text-sm" aria-label="Find a connection" />
          </div>
        </div>
        {stateFilter !== 'live' ? (
          <button type="button" onClick={() => setStateFilter('live')} className="text-xs text-primary hover:underline">
            Showing {stateFilter === 'all' ? 'all' : STATE_LABEL[stateFilter as ConnectionState].toLowerCase()} — show the active ones
          </button>
        ) : null}
      </div>

      {loading ? <p className="py-8 text-center text-sm text-muted-foreground">Loading connections…</p> : null}
      {!loading && !available.length && !all.length ? (
        <p className="py-8 text-center text-sm text-muted-foreground">No connection bridge runs in this fleet (slack.host, github.host, productive.host or veranda in the config).</p>
      ) : null}
      {!loading && available.length && !shown.length ? (
        <p className="py-8 text-center text-sm text-muted-foreground">
          {q ? 'Nothing matches.' : stateFilter === 'live' ? 'No active connections. Connect a session from its Details → Connections.' : `No ${STATE_LABEL[stateFilter as ConnectionState]?.toLowerCase() ?? ''} connections.`}
          {stateFilter === 'live' && counts.ended ? (
            <>
              {' '}
              <button type="button" className="text-primary hover:underline" onClick={() => setStateFilter('ended')}>
                {counts.ended} ended
              </button>
            </>
          ) : null}
        </p>
      ) : null}

      {groups.map(([st, rows]) => (
        <section key={st} aria-label={STATE_LABEL[st]} className="space-y-1.5">
          <div className="flex items-baseline gap-2 px-1">
            <h2 className="text-xs font-semibold tracking-wider text-muted-foreground uppercase">
              {STATE_LABEL[st]} <span className="text-dimmer tabular-nums">{rows.length}</span>
            </h2>
            <p className="hidden min-w-0 truncate text-xs text-dimmer sm:block">{STATE_HINT[st]}</p>
          </div>
          <div className="divide-y divide-border/60 overflow-hidden rounded-xl border bg-card">
            {rows.map((r) => (
              <Row key={`${r.kind}:${r.id}`} r={r} now={now} busy={busy === r.id} disabled={busy != null} onKeep={setKeep} onDisconnect={disconnect} onExtend={extend} onReconnect={reconnect} />
            ))}
          </div>
        </section>
      ))}
      {stateFilter === 'live' && counts.ended && shown.length ? (
        <button type="button" className="px-1 text-xs text-dimmer hover:text-foreground hover:underline" onClick={() => setStateFilter('ended')}>
          {counts.ended} ended connection{counts.ended === 1 ? '' : 's'} →
        </button>
      ) : null}
    </div>
  )

  if (pane) {
    return (
      <section aria-label="Connections" className="flex h-full min-w-0 flex-1 flex-col bg-background">
        <header data-tauri-drag-region="deep" className="titlebar titlebar-lead flex shrink-0 items-center gap-1 border-b py-1.5 pr-2 pl-4 [--titlebar-pad:1rem]">
          <h1 className="min-w-0 flex-1 text-[0.9375rem] leading-tight font-bold">Connections</h1>
          {refreshButton}
          <Button variant="ghost" size="icon" aria-label="Close connections" title="Close (Esc)" onClick={back} className="size-11 shrink-0 rounded-xl">
            <XIcon className="size-5" />
          </Button>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto">{content}</div>
      </section>
    )
  }

  return (
    <div ref={screenRef} className="flex min-h-app flex-col bg-background">
      <ScreenHeader>
        <div className="-ml-2 flex min-h-8 items-center gap-1">
          <Button variant="ghost" size="icon" aria-label="Back" onClick={back} className="-my-1.5 size-11 shrink-0 rounded-xl">
            <ChevronLeftIcon className="size-6" />
          </Button>
          <h1 className="flex-1 text-xl font-bold tracking-tight">Connections</h1>
          {refreshButton}
        </div>
      </ScreenHeader>
      {content}
    </div>
  )
}

function Row({
  r,
  now,
  busy,
  disabled,
  onKeep,
  onDisconnect,
  onExtend,
  onReconnect,
}: {
  r: ConnectionRow
  now: number
  busy: boolean
  disabled: boolean
  onKeep: (r: ConnectionRow, keep: string) => void
  onDisconnect: (r: ConnectionRow) => void
  onExtend: (r: ConnectionRow, minutes: number | 'forever') => void
  onReconnect: (r: ConnectionRow) => void
}) {
  const Icon = ICON[r.kind]
  const ended = r.state === 'ended'
  const sessionHref = `#/s/${encodeURIComponent(r.host)}/${encodeURIComponent(r.session)}`
  const status = r.live?.status ?? null
  const life = ended
    ? `${END_LABEL[r.endReason ?? ''] ?? r.endReason ?? 'ended'} ${relTime(r.endedAt, now)}`
    : r.until == null
      ? r.kind === 'github'
        ? 'until merged or closed'
        : r.kind === 'productive'
          ? 'until the task closes'
          : 'no end'
      : `${slackLeft(r.until, now)} left`
  const sleep =
    r.state === 'asleep'
      ? r.kind === 'veranda'
        ? 'wakes on the next guest message'
        : r.kind === 'slack'
          ? r.mode === 'proactive'
            ? 'wakes on the next message'
            : 'wakes when mentioned'
          : 'wakes on the next event'
      : r.state === 'waking'
        ? r.wakingWhy
          ? `waking — ${r.wakingWhy}`
          : 'waking…'
        : ended
          ? null
          : keepLabel(r.sleepsAfter)
  const traffic = [r.delivered ? `${r.delivered} in` : null, r.replies ? `${r.replies} out` : null, r.pending ? `${r.pending} waiting` : null].filter(Boolean).join(' · ')

  return (
    <div className={cn('flex flex-col gap-2 px-3 py-2.5 sm:flex-row sm:items-center', ended && 'opacity-70')}>
      <div className="flex min-w-0 flex-1 gap-2.5">
        <span className={cn('mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg border', r.state === 'awake' ? 'bg-accent text-primary' : 'text-dimmer')}>
          <Icon className="size-3.5" aria-label={CONNECTION_LABEL[r.kind]} />
        </span>
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex min-w-0 items-center gap-1.5 text-sm">
            {r.href ? (
              <a href={r.href} target="_blank" rel="noreferrer" className="inline-flex min-w-0 items-center gap-1 font-medium hover:underline">
                <span className="truncate">{r.place}</span>
                <ExternalLinkIcon className="size-3 shrink-0 text-dimmer" />
              </a>
            ) : (
              <span className="truncate font-medium">{r.place}</span>
            )}
            {r.title ? <span className="min-w-0 truncate text-muted-foreground">{r.title}</span> : null}
          </div>
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
            <a href={sessionHref} className="inline-flex min-w-0 items-center gap-1.5 hover:text-foreground hover:underline" title={r.live ? 'Open the session' : 'Open the session (asleep: restore it from there)'}>
              {r.live ? <StatusDot status={status} className="size-2" /> : <MoonIcon className="size-3 text-dimmer" />}
              <span className="max-w-[16rem] truncate">{r.sessionName ?? r.session.slice(0, 8)}</span>
            </a>
            {r.host ? <HostBadge host={r.host} className="h-4 px-1 text-[0.625rem]" /> : null}
            <span>{life}</span>
            {sleep ? <span className={cn(r.state === 'waking' && 'text-status-waiting')}>{sleep}</span> : null}
            {r.kind === 'slack' && !ended ? <span>{r.mode === 'proactive' ? 'proactive' : 'when mentioned'}</span> : null}
            {traffic ? <span className="tabular-nums">{traffic}</span> : null}
          </div>
          {r.task ? <div className="truncate text-xs text-dimmer" title={r.task}>{r.task}</div> : null}
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-1.5 pl-9 sm:pl-0">
        {ended ? (
          r.kind !== 'veranda' ? (
            <Button variant="outline" size="xs" disabled={disabled} onClick={() => onReconnect(r)} title="Connect the same session here again">
              {busy ? <Loader2Icon className="animate-spin" /> : <Link2Icon />}
              Reconnect
            </Button>
          ) : null
        ) : (
          <>
            <KeepMenu r={r} disabled={disabled} onKeep={onKeep} />
            {r.kind === 'slack' || r.kind === 'veranda' ? <ExtendMenu r={r} disabled={disabled} onExtend={onExtend} /> : null}
            <Button variant="outline" size="xs" disabled={disabled} onClick={() => onDisconnect(r)} title="End the connection: nothing reaches the session from here any more (the session itself stays)">
              {busy ? <Loader2Icon className="animate-spin" /> : <UnlinkIcon />}
              Disconnect
            </Button>
          </>
        )}
      </div>
    </div>
  )
}

function KeepMenu({ r, disabled, onKeep }: { r: ConnectionRow; disabled: boolean; onKeep: (r: ConnectionRow, keep: string) => void }) {
  const value = keepValue(r.keep)
  const known = KEEP_OPTIONS.some((o) => o.value === value)
  const label = r.keep == null ? 'Default' : r.keep === 0 ? 'Never' : minutesLabel(r.keep)
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" size="xs" disabled={disabled} title="How long the session may idle before it sleeps (the connection stays; the next event wakes it)">
          <MoonIcon />
          {label}
          <ChevronDownIcon className="text-dimmer" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuLabel className="text-xs text-muted-foreground">Sleep after idle</DropdownMenuLabel>
        <DropdownMenuRadioGroup value={value} onValueChange={(v) => v !== value && onKeep(r, v)}>
          {KEEP_OPTIONS.map((o) => (
            <DropdownMenuRadioItem key={o.value} value={o.value}>
              {o.value === 'default' ? `Default${r.keep == null && r.sleepsAfter ? ` (${minutesLabel(r.sleepsAfter)})` : r.keep == null ? ' (never)' : ''}` : o.label}
            </DropdownMenuRadioItem>
          ))}
          {!known ? <DropdownMenuRadioItem value={value}>{label}</DropdownMenuRadioItem> : null}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function ExtendMenu({ r, disabled, onExtend }: { r: ConnectionRow; disabled: boolean; onExtend: (r: ConnectionRow, minutes: number | 'forever') => void }) {
  const options =
    r.kind === 'slack'
      ? SLACK_DURATIONS
      : [
          { label: '1h', minutes: 60 },
          { label: '4h', minutes: 240 },
          { label: '1d', minutes: 1440 },
          { label: '1w', minutes: 10080 },
        ]
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" size="xs" disabled={disabled} title={r.kind === 'slack' ? 'Connected from now for…' : 'Keep the room open longer'}>
          <ClockPlusIcon />
          {r.kind === 'slack' ? 'Duration' : 'Extend'}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuLabel className="text-xs text-muted-foreground">{r.kind === 'slack' ? 'Connected from now for' : 'Longer by'}</DropdownMenuLabel>
        <DropdownMenuSeparator />
        {options.map((o) => (
          <DropdownMenuItem key={String(o.minutes)} onSelect={() => onExtend(r, o.minutes)}>
            {o.label === 'Always' ? 'Always (no end)' : o.label}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** The default idle time for every connection, and each bridge's state. */
function SettingsCard({
  available,
  slack,
  github,
  productive,
  veranda,
}: {
  available: ConnectionKind[]
  slack: ReturnType<typeof useSlack>
  github: ReturnType<typeof useGithub>
  productive: ReturnType<typeof useProductive>
  veranda: ReturnType<typeof useVeranda>
}) {
  const [settings, setSettings] = useState<ConnectionsSettings | null>(null)
  const [saving, setSaving] = useState(false)
  const [open, setOpen] = useState(false)
  useEffect(() => {
    api
      .connectionsSettings()
      .then(setSettings)
      .catch(() => {})
  }, [])

  const save = async (minutes: number) => {
    setSaving(true)
    try {
      const s = await api.setConnectionsSettings(minutes === 0 ? 'never' : minutes)
      setSettings(s)
      if (s.failed?.length) toast.warning('Saved, but not everywhere', { description: s.failed.map((f) => `${f.host}: ${f.error}`).join('; ') })
      else toast.success(minutes ? `Connected sessions sleep after ${minutesLabel(minutes)} idle` : 'Connected sessions never sleep')
      await Promise.all([refreshSlack(), refreshGithub(), refreshProductive(), refreshVeranda()])
    } catch (err) {
      toast.error('Not saved', { description: err instanceof Error ? err.message : String(err) })
    } finally {
      setSaving(false)
    }
  }

  // Slack or GitHub switched off on this server (Settings, Features group): not listed at all.
  const { slack: slackOn, github: githubOn } = useSettings()
  type BridgeRow = { kind: ConnectionKind; on: boolean; host: string | null; who: ReactNode; error: string | null }
  const allBridges: BridgeRow[] = [
    {
      kind: 'slack',
      on: Boolean(slack?.enabled),
      host: slack?.host ?? null,
      who: slack?.bot?.team ? `app in ${slack.bot.team}${slack.socket && !slack.socket.connected ? ' · socket down' : ''}` : null,
      error: slack?.error ?? slack?.socket?.error ?? null,
    },
    { kind: 'github', on: Boolean(github?.enabled), host: github?.host ?? null, who: githubWho(github), error: github?.error ?? null },
    { kind: 'productive', on: Boolean(productive?.enabled), host: productive?.host ?? null, who: productive?.me?.name ?? null, error: productive?.error ?? null },
    ...(veranda?.configured ? [{ kind: 'veranda' as const, on: Boolean(veranda.enabled), host: veranda.host, who: veranda.url ?? null, error: veranda.error ?? null }] : []),
  ]
  const bridges = allBridges.filter((b) => (b.kind !== 'slack' || slackOn) && (b.kind !== 'github' || githubOn))
  const keep = settings?.keep

  return (
    <section aria-label="Connection settings" className="rounded-xl border bg-card">
      <div className="flex flex-col gap-3 p-3 sm:flex-row sm:items-center">
        <div className="min-w-0 flex-1">
          <div className="text-sm font-medium">Sleep after idle</div>
          <p className="text-xs text-muted-foreground">
            A connected session that idles this long is closed; its connection stays and the next message, mention or review wakes it. Close sessions freely — only Disconnect ends a connection.
          </p>
        </div>
        <ToggleGroup
          type="single"
          value={keep == null ? '' : String(keep)}
          onValueChange={(v) => v !== '' && Number(v) !== keep && void save(Number(v))}
          disabled={!settings || saving}
          aria-label="Default sleep after idle"
          className="flex-wrap justify-start"
        >
          {DEFAULT_KEEP_OPTIONS.map((o) => (
            <ToggleGroupItem key={o.minutes} value={String(o.minutes)} className={chip}>
              {o.label}
            </ToggleGroupItem>
          ))}
          {keep != null && keep !== 0 && !DEFAULT_KEEP_OPTIONS.some((o) => o.minutes === keep) ? (
            <ToggleGroupItem value={String(keep)} className={chip}>
              {minutesLabel(keep)}
            </ToggleGroupItem>
          ) : null}
        </ToggleGroup>
      </div>
      <button type="button" onClick={() => setOpen((o) => !o)} className="flex w-full items-center gap-2 border-t px-3 py-2 text-left text-xs text-muted-foreground hover:text-foreground" aria-expanded={open}>
        <span className="flex flex-1 flex-wrap items-center gap-x-3 gap-y-1">
          {bridges.map((b) => {
            const Icon = ICON[b.kind]
            return (
              <span key={b.kind} className="inline-flex items-center gap-1">
                <Icon className="size-3.5" />
                {CONNECTION_LABEL[b.kind]}
                <span className={cn('inline-block size-1.5 rounded-full', b.on && !b.error ? 'bg-status-busy' : b.on ? 'bg-status-waiting' : 'bg-muted-foreground/40')} />
              </span>
            )
          })}
        </span>
        <ChevronDownIcon className={cn('size-3.5 transition-transform', open && 'rotate-180')} />
      </button>
      {open ? (
        <div className="space-y-1.5 border-t px-3 py-2.5 text-xs">
          {bridges.map((b) => (
            <div key={b.kind} className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
              <span className="w-20 font-medium">{CONNECTION_LABEL[b.kind]}</span>
              {b.on ? (
                <>
                  {b.host ? <HostBadge host={b.host} className="h-4 px-1 text-[0.625rem]" /> : null}
                  {b.who ? <span className="text-muted-foreground">{b.who}</span> : null}
                  {b.error ? <span className="text-status-error">{b.error}</span> : null}
                </>
              ) : (
                <span className="text-dimmer">{b.host ? `off (${b.error ?? `served by ${b.host}`})` : 'not set up'}</span>
              )}
            </div>
          ))}
          {available.includes('slack') ? (
            <a href="#/settings/slack" className="inline-block pt-1 text-primary hover:underline">
              Slack: sessions started from a mention →
            </a>
          ) : null}
          {settings?.bridges.length ? <p className="pt-1 text-dimmer">The idle time is saved in the config of every bridge server: {settings.bridges.join(', ')}.</p> : null}
        </div>
      ) : null}
    </section>
  )
}

/** The GitHub bridge's state (§ghc.ui): its account, `<awake>/<max> awake` under `github.spawn.max`, and what waits to start. */
function githubWho(github: GithubStatus | null | undefined): ReactNode {
  if (!github) return null
  const max = github.spawn?.max
  const held = github.held ?? []
  const parts = [
    github.login ? `@${github.login}` : null,
    max ? `${github.awake ?? '?'}/${max} awake` : null,
    held.length ? `${held.length} waiting to start` : null,
  ].filter(Boolean)
  if (!parts.length) return null
  return (
    <span className="inline-flex flex-col gap-0.5">
      <span>{parts.join(' · ')}</span>
      {held.map((h) => (
        <a key={`${h.bridge ?? ''}${h.repo}#${h.number}`} href={h.url} target="_blank" rel="noreferrer" className="text-dimmer hover:underline">
          {`${h.repo}#${h.number} · ${h.why === 'room' ? 'no room' : 'heavy load'}`}
        </a>
      ))}
    </span>
  )
}
