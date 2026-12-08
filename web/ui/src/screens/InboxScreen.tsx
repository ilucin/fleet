import { useRef, useState, type DragEvent, type FormEvent } from 'react'
import { CheckIcon, ChevronLeftIcon, GripVerticalIcon, InboxIcon, RefreshCwIcon, SendIcon, TerminalSquareIcon, TriangleAlertIcon } from 'lucide-react'
import { useLocation } from 'wouter'

import { api, ApiError } from '@/api/client'
import type { InboxHorizon, InboxItem, InboxPlan, InboxResponse } from '@/api/types'
import { NewSessionDialog, NewSessionDrawer, type SpawnPrefill } from '@/components/NewSessionDrawer'
import { ScreenHeader } from '@/components/ScreenHeader'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
import { useInbox } from '@/hooks/useInbox'
import { useNow } from '@/hooks/useNow'
import { useSwipeBack } from '@/hooks/useSwipeBack'
import { relTime } from '@/lib/format'
import {
  HORIZONS,
  closedByLabel,
  dayLabel,
  effortLabel,
  hhmm,
  horizonCounts,
  itemTarget,
  itemsIn,
  minutesLabel,
  planBar,
  planRows,
  planSummary,
  proposals,
  sessionChip,
  sourceChips,
  sourceLines,
  stewardLine,
} from '@/lib/inbox'
import { cn } from '@/lib/utils'

const panel = 'min-w-0 rounded-xl border bg-card p-3'
const panelTitle = 'mb-2 flex items-baseline justify-between gap-2 text-sm font-semibold'
const empty = 'py-3 text-sm text-dimmer'
const chip = 'inline-flex items-center rounded-full bg-muted px-2 text-[0.6875rem] leading-5 text-muted-foreground whitespace-nowrap'
const smallBtn = 'h-8 px-2 text-xs'

/**
 * `#/inbox`: the to-do ledger the inbox host keeps (rules + the steward session). The steward bar
 * on top; the open items of one horizon beside today's plan; then the steward's proposals and
 * what was closed today, each with Undo. `pane` = the desktop layout, `screen` = mobile.
 */
export function InboxScreen({ layout = 'screen' }: { layout?: 'screen' | 'pane' }) {
  const pane = layout === 'pane'
  const [, navigate] = useLocation()
  const inbox = useInbox()
  const { data, error, loading, refresh, refreshing } = inbox
  const now = useNow(30_000)
  const [newSession, setNewSession] = useState<SpawnPrefill | null>(null)

  const back = () => {
    if (!pane && window.history.length > 1) window.history.back()
    else navigate('/', { replace: !pane })
  }
  const screenRef = useRef<HTMLDivElement>(null)
  useSwipeBack(screenRef, back, !pane)

  const refreshButton = (
    <Button
      variant="outline"
      size="sm"
      title="Re-read every source and send the steward its digest now"
      onClick={() => void refresh()}
      disabled={refreshing || data?.enabled === false}
      aria-label="Refresh"
      className={cn('shrink-0', !pane && '-my-1 size-8 px-0')}
    >
      <RefreshCwIcon className={cn(refreshing && 'animate-spin')} />
      {pane ? 'Refresh' : null}
    </Button>
  )

  const lines = sourceLines(data?.sources, now)
  const steward = stewardLine(data?.steward)
  const top = (
    <div className="space-y-1">
      <h2 className="text-2xl font-bold tracking-tight">
        Today <span className="text-base font-normal text-muted-foreground">{dayLabel(now)}</span>
      </h2>
      <div className="space-y-0.5 text-xs text-dimmer">
        {error ? (
          <p className="inline-flex items-start gap-1 text-status-waiting">
            <TriangleAlertIcon className="mt-px size-3.5 shrink-0" />
            {error}
          </p>
        ) : null}
        {data?.error && data.enabled ? <p className="text-status-waiting">{data.error}</p> : null}
        {lines.length || steward ? (
          <p className="flex flex-wrap gap-x-3 gap-y-0.5">
            {lines.map((l) => (
              <span key={l.key} className={cn(l.warn && 'text-status-waiting')} title={l.warn ? l.text : undefined}>
                <span className="text-muted-foreground">{l.label}</span> <span className={cn(l.warn && 'line-clamp-1 inline')}>{l.text}</span>
              </span>
            ))}
            {data?.host ? <span>on {data.host}</span> : null}
            {steward ? <span className={cn(steward.warn && 'text-status-waiting')}>{steward.text}</span> : null}
            {data?.steward?.sessionId && data.steward.host ? (
              <a className="underline-offset-2 hover:underline" href={`#/s/${encodeURIComponent(data.steward.host)}/${encodeURIComponent(data.steward.sessionId)}`}>
                open session
              </a>
            ) : null}
          </p>
        ) : null}
      </div>
    </div>
  )

  const skeleton = (
    <div className="space-y-2">
      {[0, 1, 2, 3].map((i) => (
        <div key={i} className="space-y-2 rounded-lg border p-3">
          <Skeleton className="h-3 w-1/3" />
          <Skeleton className="h-4 w-full" />
        </div>
      ))}
    </div>
  )

  const NewSession = pane ? NewSessionDialog : NewSessionDrawer
  const body =
    data?.enabled === false ? (
      <div className="space-y-1 rounded-lg border border-dashed p-4 text-sm">
        <p className="font-medium">The inbox is not set up</p>
        <p className="text-muted-foreground">{data.error ?? 'No server runs the inbox.'}</p>
        <p className="text-xs text-dimmer">
          Pick the always-on host that builds it: <code className="font-mono">fleet config set inbox.host &lt;host&gt;</code>
        </p>
      </div>
    ) : loading && !data && !error ? (
      skeleton
    ) : data ? (
      <>
        <StewardBar data={data} now={now} onChanged={inbox.reload} onTake={inbox.take} />
        <div className="grid grid-cols-1 gap-4 min-[760px]:grid-cols-[minmax(0,1.15fr)_minmax(0,0.85fr)]">
          <ItemList
            items={data.items}
            plan={data.plan}
            now={now}
            onDone={(id) => void inbox.dismiss(id)}
            onMove={(id, h, before) => void inbox.move(id, h, before)}
            onMinutes={(id, minutes) => void inbox.update(id, { minutes })}
            onSession={(it) => setNewSession({ host: '', dir: null, prompt: '', title: `Session for #${it.id} “${it.title}”`, inboxItem: it.id })}
          />
          <DayPlan plan={data.plan} items={data.items} calendar={data.calendar} />
        </div>
        <div className="grid grid-cols-1 gap-4 min-[760px]:grid-cols-2">
          <Proposals items={data.items} onAccept={(id) => void inbox.update(id, { state: 'open' })} onDrop={(id) => void inbox.update(id, { state: 'dropped' })} onMerge={(id, into) => void inbox.merge(id, into)} />
          <Closed items={data.closed} now={now} onUndone={inbox.reload} />
        </div>
      </>
    ) : null

  const sessionForm = (
    <NewSession
      key={newSession?.inboxItem ?? 'none'}
      open={!!newSession}
      onOpenChange={(o) => {
        if (!o) {
          setNewSession(null)
          inbox.reload()
        }
      }}
      onOpenSession={(href) => navigate(href)}
      prefill={newSession}
    />
  )

  if (pane) {
    return (
      <section aria-label="Inbox" className="flex h-full min-w-0 flex-1 flex-col bg-background">
        <header
          data-tauri-drag-region="deep"
          className="titlebar titlebar-lead flex shrink-0 items-center gap-2 border-b py-1.5 pr-2 pl-4 [--titlebar-pad:1rem]"
        >
          <h1 className="flex shrink-0 items-center gap-1.5 text-[0.9375rem] font-bold">
            <InboxIcon className="size-4 text-muted-foreground" /> Inbox
          </h1>
          <div className="flex-1" />
          {refreshButton}
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto w-full max-w-6xl space-y-4 px-4 pt-3 pb-6">
            {top}
            {body}
          </div>
        </div>
        {sessionForm}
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
          <h1 className="min-w-0 flex-1 truncate text-xl font-bold tracking-tight">Inbox</h1>
          {refreshButton}
        </div>
      </ScreenHeader>
      <div className="mx-auto w-full max-w-6xl space-y-4 px-4 pt-3 pb-[max(1.5rem,env(safe-area-inset-bottom))]">
        {top}
        {body}
      </div>
      {sessionForm}
    </div>
  )
}

/** §stew.screen-bar: tell the steward; its latest reply under the field. */
function StewardBar({ data, now, onChanged, onTake }: { data: InboxResponse; now: number; onChanged: () => void; onTake: (d: InboxResponse) => void }) {
  const st = data.steward ?? null
  const running = st?.state === 'running'
  const [text, setText] = useState('')
  const [sentAt, setSentAt] = useState<number | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [restarting, setRestarting] = useState(false)
  const reply = st?.reply ?? null
  // On it: from Send until a reply newer than the message shows.
  const onIt = sentAt != null && !(reply && reply.at >= sentAt)

  const send = async (e: FormEvent) => {
    e.preventDefault()
    const t = text.trim()
    if (!t || !running) return
    setErr(null)
    try {
      await api.sayInbox(t)
      setText('')
      setSentAt(Date.now())
      onChanged()
    } catch (e2) {
      setErr((e2 as Error)?.message || 'could not reach the steward')
    }
  }
  const restart = async () => {
    setRestarting(true)
    setErr(null)
    try {
      onTake(await api.restartSteward())
    } catch (e2) {
      setErr((e2 as Error)?.message || 'could not restart the steward')
    } finally {
      setRestarting(false)
    }
  }

  return (
    <section aria-label="Steward" className="space-y-1.5">
      <form onSubmit={(e) => void send(e)} className="flex gap-2 rounded-xl border bg-card p-1.5 focus-within:border-primary/60">
        <Input
          id="inbox-steward-say"
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="Tell the steward what you did, promised or want to know…"
          aria-label="Tell the steward"
          disabled={!running}
          maxLength={4000}
          className="h-10 flex-1 border-0 bg-transparent text-base shadow-none focus-visible:ring-0 md:text-sm"
        />
        <Button type="submit" disabled={!running || !text.trim()} className="h-10 shrink-0">
          <SendIcon /> Send
        </Button>
      </form>
      {!running ? (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span className="text-status-waiting">The steward is not running</span>
          {st?.error ? <span className="text-xs text-dimmer">{st.error}</span> : null}
          <Button variant="outline" size="sm" className="h-8" onClick={() => void restart()} disabled={restarting}>
            <RefreshCwIcon className={cn(restarting && 'animate-spin')} /> Restart
          </Button>
        </div>
      ) : onIt ? (
        <p className="text-sm text-muted-foreground">The steward is on it…</p>
      ) : reply ? (
        <p className="text-sm whitespace-pre-wrap">
          {reply.text} <span className="text-xs text-dimmer tabular-nums">{relTime(reply.at, now)} ago</span>
        </p>
      ) : null}
      {err ? <p className="text-xs text-status-error">{err}</p> : null}
    </section>
  )
}

function Chips({ item }: { item: InboxItem }) {
  return (
    <>
      {sourceChips(item).map((c) => (
        <span key={c.source} className={chip}>
          {c.label}
        </span>
      ))}
    </>
  )
}

/** §inbox.screen-list: one horizon's open items, dragged into order. */
function ItemList({
  items,
  plan,
  now,
  onDone,
  onMove,
  onMinutes,
  onSession,
}: {
  items: InboxItem[]
  plan: InboxPlan | null
  now: number
  onDone: (id: number) => void
  onMove: (id: number, horizon: InboxHorizon, before: number | null) => void
  onMinutes: (id: number, minutes: number) => void
  onSession: (item: InboxItem) => void
}) {
  const [tab, setTab] = useState<InboxHorizon>('today')
  const [dragId, setDragId] = useState<number | null>(null)
  const [overId, setOverId] = useState<number | null>(null)
  const counts = horizonCounts(items)
  const rows = itemsIn(items, tab)
  const overflow = new Set(plan?.overflow ?? [])

  const onDrop = (e: DragEvent, target: number) => {
    e.preventDefault()
    if (dragId != null && dragId !== target) onMove(dragId, tab, target)
    setDragId(null)
    setOverId(null)
  }

  return (
    <section aria-label="Items" className={panel}>
      <div role="tablist" aria-label="Horizon" className="mb-2 flex w-fit max-w-full flex-wrap gap-0.5 rounded-lg bg-muted p-0.5">
        {HORIZONS.map((h) => (
          <button
            key={h.id}
            type="button"
            role="tab"
            aria-selected={tab === h.id}
            onClick={() => setTab(h.id)}
            className={cn(
              'h-8 rounded-md px-2.5 text-xs text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/50',
              tab === h.id && 'bg-background font-semibold text-foreground shadow-sm dark:bg-accent',
            )}
          >
            {h.title} <span className="ml-0.5 text-dimmer tabular-nums">{counts[h.id]}</span>
          </button>
        ))}
      </div>
      {rows.length ? (
        <ol className="divide-y">
          {rows.map((it) => (
            <ItemRow
              key={it.id}
              item={it}
              tab={tab}
              now={now}
              overflow={overflow.has(it.id)}
              dragging={dragId === it.id}
              over={overId === it.id && dragId !== it.id}
              onDragStart={() => setDragId(it.id)}
              onDragOver={(e) => {
                e.preventDefault()
                setOverId(it.id)
              }}
              onDrop={(e) => onDrop(e, it.id)}
              onDragEnd={() => {
                setDragId(null)
                setOverId(null)
              }}
              onDone={() => onDone(it.id)}
              onMove={() => onMove(it.id, tab === 'today' ? 'tomorrow' : 'today', null)}
              onMinutes={(m) => onMinutes(it.id, m)}
              onSession={() => onSession(it)}
            />
          ))}
        </ol>
      ) : (
        <p className={empty}>Nothing here.</p>
      )}
    </section>
  )
}

function ItemRow({
  item: it,
  tab,
  overflow,
  dragging,
  over,
  onDragStart,
  onDragOver,
  onDrop,
  onDragEnd,
  onDone,
  onMove,
  onMinutes,
  onSession,
}: {
  item: InboxItem
  tab: InboxHorizon
  now: number
  overflow: boolean
  dragging: boolean
  over: boolean
  onDragStart: () => void
  onDragOver: (e: DragEvent) => void
  onDrop: (e: DragEvent) => void
  onDragEnd: () => void
  onDone: () => void
  onMove: () => void
  onMinutes: (m: number) => void
  onSession: () => void
}) {
  const target = itemTarget(it)
  const session = sessionChip(it)
  const [editing, setEditing] = useState(false)
  const [mins, setMins] = useState(String(it.minutes))
  const saveMinutes = () => {
    setEditing(false)
    const n = Number(mins)
    if (Number.isInteger(n) && n >= 1 && n <= 480 && n !== it.minutes) onMinutes(n)
    else setMins(String(it.minutes))
  }
  const title = target ? (
    <a href={target.href} {...(target.external ? { target: '_blank', rel: 'noreferrer' } : {})} className="font-medium text-foreground hover:underline">
      {it.title}
    </a>
  ) : (
    <span className="font-medium">{it.title}</span>
  )
  return (
    <li
      draggable
      onDragStart={(e) => {
        e.dataTransfer.effectAllowed = 'move'
        onDragStart()
      }}
      onDragOver={onDragOver}
      onDrop={onDrop}
      onDragEnd={onDragEnd}
      className={cn('grid grid-cols-[16px_minmax(0,1fr)] gap-2 py-2.5', dragging && 'opacity-40', over && 'shadow-[inset_0_2px_0_var(--color-primary)]')}
    >
      <GripVerticalIcon className="mt-0.5 size-4 cursor-grab text-dimmer" aria-hidden />
      <div className="min-w-0 space-y-1">
        <div className="text-sm">{title}</div>
        {it.why ? <p className="text-xs text-muted-foreground">{it.why}</p> : null}
        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          <Chips item={it} />
          {editing ? (
            <Input
              id={`inbox-minutes-${it.id}`}
              type="number"
              min={1}
              max={480}
              value={mins}
              autoFocus
              onChange={(e) => setMins(e.target.value)}
              onBlur={saveMinutes}
              onKeyDown={(e) => {
                if (e.key === 'Enter') saveMinutes()
                if (e.key === 'Escape') {
                  setMins(String(it.minutes))
                  setEditing(false)
                }
              }}
              aria-label="Minutes"
              className="h-7 w-20 text-base md:text-xs"
            />
          ) : (
            <button type="button" onClick={() => setEditing(true)} title="Change the estimate" className="font-semibold whitespace-nowrap text-muted-foreground hover:text-foreground">
              {effortLabel(it)}
            </button>
          )}
          {it.due ? <span className="whitespace-nowrap text-status-waiting">due {it.due}</span> : null}
          {overflow ? <span className="whitespace-nowrap text-status-error">doesn't fit today</span> : null}
          {session ? <span className={cn(chip, it.waiting && 'bg-primary/15 text-primary')}>{session}</span> : null}
        </div>
        <div className="flex flex-wrap gap-1 pt-0.5">
          <Button variant="outline" size="sm" className={cn(smallBtn, 'text-primary')} onClick={onDone} aria-label={`Done: ${it.title}`}>
            <CheckIcon /> Done
          </Button>
          <Button variant="outline" size="sm" className={smallBtn} onClick={onMove}>
            {tab === 'today' ? 'Tomorrow' : 'Today'}
          </Button>
          {it.session ? null : (
            <Button variant="outline" size="sm" className={smallBtn} onClick={onSession}>
              <TerminalSquareIcon /> Session
            </Button>
          )}
        </div>
      </div>
    </li>
  )
}

/** §inbox.screen-plan: today's items laid into the calendar's gaps. */
function DayPlan({ plan, items, calendar }: { plan: InboxPlan | null; items: InboxItem[]; calendar: InboxResponse['calendar'] }) {
  return (
    <section aria-label="Day plan" className={panel}>
      <h2 className={panelTitle}>Day plan</h2>
      {plan ? <PlanBody plan={plan} items={items} /> : null}
      {!calendar ? <p className={empty}>No calendar yet — the steward reads it at the next digest</p> : null}
    </section>
  )
}

function PlanBody({ plan, items }: { plan: InboxPlan; items: InboxItem[] }) {
  const s = planSummary(plan, items)
  const bar = planBar(plan)
  const rows = planRows(plan)
  return (
    <div className="space-y-3">
      <div className="space-y-1 text-xs text-muted-foreground">
        <div className="flex flex-wrap justify-between gap-x-3">
          <span>{s.work}</span>
          <span className={cn(s.overflow && 'font-semibold text-status-error')}>{s.fit}</span>
        </div>
        <div className="flex h-2.5 overflow-hidden rounded-full bg-muted" aria-hidden>
          <span className="h-full bg-muted-foreground/40" style={{ width: `${bar.meetings * 100}%` }} />
          <span className="h-full bg-primary" style={{ width: `${bar.planned * 100}%` }} />
        </div>
      </div>
      <ol className="space-y-0.5">
        {rows.map((r, n) => (
          <li key={`${r.kind}-${r.start}-${n}`} className="grid grid-cols-[3.25rem_minmax(0,1fr)] gap-2">
            <time className="pt-1.5 text-right text-xs whitespace-nowrap text-muted-foreground tabular-nums">{hhmm(r.start)}</time>
            {r.kind === 'free' ? (
              <div className="rounded-r-lg border-l-2 border-dashed border-border px-2.5 py-1 text-xs text-dimmer">free {minutesLabel(r.minutes)}</div>
            ) : (
              <div className={cn('rounded-r-lg border-l-[3px] px-2.5 py-1 text-sm', r.kind === 'event' ? 'border-border bg-muted text-muted-foreground' : 'border-primary bg-primary/10')}>
                {r.title} <span className="text-xs whitespace-nowrap text-dimmer">{minutesLabel(Math.round((r.end - r.start) / 60_000))}</span>
              </div>
            )}
          </li>
        ))}
      </ol>
    </div>
  )
}

/** §inbox.screen-proposals: what the steward is not sure of. */
function Proposals({ items, onAccept, onDrop, onMerge }: { items: InboxItem[]; onAccept: (id: number) => void; onDrop: (id: number) => void; onMerge: (id: number, into: number) => void }) {
  const list = proposals(items)
  const open = items.filter((i) => i.state === 'open')
  return (
    <section aria-label="Proposals" className={panel}>
      <h2 className={panelTitle}>
        Proposals {list.length ? <span className="text-xs font-normal text-dimmer tabular-nums">{list.length}</span> : null}
      </h2>
      {list.length ? (
        <ul className="divide-y">
          {list.map((p) => (
            <li key={p.id} className="space-y-1 py-2.5">
              <div className="flex items-baseline justify-between gap-2">
                <span className="text-sm font-medium">{p.title}</span>
                {p.confidence != null ? <span className="shrink-0 text-xs text-dimmer tabular-nums">{Math.round(p.confidence * 100)}% sure</span> : null}
              </div>
              {p.why ? <p className="text-xs text-muted-foreground">{p.why}</p> : null}
              <div className="flex flex-wrap items-center gap-1.5 text-xs">
                <Chips item={p} />
                <span className="font-semibold whitespace-nowrap text-muted-foreground">{effortLabel(p)}</span>
                <span className="text-muted-foreground">{HORIZONS.find((h) => h.id === p.horizon)?.title.toLowerCase()}</span>
              </div>
              <div className="flex flex-wrap gap-1 pt-0.5">
                <Button size="sm" className={smallBtn} onClick={() => onAccept(p.id)}>
                  Accept
                </Button>
                <Button variant="outline" size="sm" className={smallBtn} onClick={() => onDrop(p.id)}>
                  Not mine
                </Button>
                {open.length ? (
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button variant="outline" size="sm" className={smallBtn}>
                        Merge with …
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="start" className="max-h-80 max-w-80 overflow-y-auto">
                      <DropdownMenuLabel className="text-xs text-dimmer">Merge into</DropdownMenuLabel>
                      {open.map((o) => (
                        <DropdownMenuItem key={o.id} onSelect={() => onMerge(p.id, o.id)}>
                          <span className="truncate">
                            #{o.id} {o.title}
                          </span>
                        </DropdownMenuItem>
                      ))}
                    </DropdownMenuContent>
                  </DropdownMenu>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <p className={empty}>No new proposals.</p>
      )}
    </section>
  )
}

/** §inbox.screen-closed: closed today, each with Undo of its latest change. */
function Closed({ items, now, onUndone }: { items: InboxItem[]; now: number; onUndone: () => void }) {
  const [errors, setErrors] = useState<Record<number, string>>({})
  const undo = async (id: number) => {
    setErrors((e) => ({ ...e, [id]: '' }))
    try {
      const { changes } = await api.inboxChanges(id, 1)
      const latest = changes[0]
      if (!latest) throw new Error(`no change of #${id} to undo`)
      await api.undoInbox(latest.id)
      onUndone()
    } catch (err) {
      const msg = err instanceof ApiError || err instanceof Error ? err.message : String(err)
      setErrors((e) => ({ ...e, [id]: msg }))
    }
  }
  return (
    <section aria-label="Closed" className={panel}>
      <h2 className={panelTitle}>Closed today</h2>
      {items.length ? (
        <ul className="divide-y">
          {items.map((c) => (
            <li key={c.id} className="space-y-1 py-2.5">
              <div className="flex items-baseline justify-between gap-2">
                <span className="text-sm text-muted-foreground line-through decoration-primary">{c.title}</span>
                <Button variant="outline" size="sm" className={cn(smallBtn, 'shrink-0')} onClick={() => void undo(c.id)}>
                  Undo
                </Button>
              </div>
              <div className="flex flex-wrap items-center gap-1.5 text-xs">
                <Chips item={c} />
                {c.closeNote ? <span className="text-primary">{c.closeNote}</span> : null}
                <span className="text-dimmer">{closedByLabel(c.closedBy)}</span>
                {c.closedAt ? <span className="text-dimmer tabular-nums">{relTime(c.closedAt, now)} ago</span> : null}
              </div>
              {errors[c.id] ? <p className="text-xs text-status-error">{errors[c.id]}</p> : null}
            </li>
          ))}
        </ul>
      ) : (
        <p className={empty}>Nothing closed today.</p>
      )}
    </section>
  )
}
