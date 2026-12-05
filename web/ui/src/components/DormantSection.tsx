import { useEffect, useRef, useState, type ReactNode } from 'react'
import { ChevronRightIcon, EyeIcon, Loader2Icon, MoonIcon, PlayIcon } from 'lucide-react'

import type { DormantView } from '@/api/types'
import { HostBadge } from '@/components/HostBadge'
import { ReasonBadge } from '@/components/ReasonBadge'
import { PeekDialog, type PeekTarget } from '@/components/PeekDialog'
import { Button } from '@/components/ui/button'
import { useDormant } from '@/hooks/useDormant'
import { byActivity, dormantMeta, dormantTitles, searchDormant, shownInStacks } from '@/lib/dormant'
import { cn } from '@/lib/utils'

/**
 * Two clicks, like Close session / Delete stack: the first arms for 5 s ("Confirm …"), the
 * second runs `onConfirm`. For Forget and Resume all.
 */
export function ArmButton({
  children,
  confirm,
  onConfirm,
  busy = false,
  className,
  variant = 'ghost',
  size = 'sm',
  title,
}: {
  children: ReactNode
  confirm: string
  onConfirm: () => void
  busy?: boolean
  className?: string
  variant?: 'ghost' | 'outline'
  size?: 'sm' | 'lg'
  title?: string
}) {
  const [armed, setArmed] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])
  return (
    <Button
      type="button"
      variant={variant}
      size={size}
      disabled={busy}
      title={title}
      onClick={(e) => {
        e.preventDefault()
        e.stopPropagation()
        clearTimeout(timer.current)
        if (!armed) {
          setArmed(true)
          timer.current = setTimeout(() => setArmed(false), 5000)
          return
        }
        setArmed(false)
        onConfirm()
      }}
      className={cn(armed && 'text-destructive hover:text-destructive', className)}
    >
      {busy ? <Loader2Icon className="animate-spin" /> : null}
      {armed ? confirm : children}
    </Button>
  )
}

/**
 * Sessions a reboot left dormant, every host in one list (most recently down first, each with its
 * host badge; Resume all per host above it): what they were (tmux name, Claude titles, panes, how
 * long ago) with Resume (brings the tmux session back and resumes its Claude sessions), Forget
 * (two clicks) and Resume all (two clicks). Nothing when no host has dormant sessions. Collapsed
 * until expanded, like Recently closed; a search shows its matches expanded.
 * Members a stack in the list shows (`inStacks`) are left out: the stack shows them.
 * `hosts`: only those (the list's host filter; null = all). `query`: the session search — only matching entries. `desktop`: the denser sidebar / board sizes.
 */
export function DormantSection({
  now,
  hosts: only = null,
  query = '',
  desktop = false,
  inStacks,
  className,
}: {
  now: number
  hosts?: ReadonlySet<string> | null
  query?: string
  desktop?: boolean
  /** `host/sessionId` of members a stack in the list already shows: their entries are left out here. */
  inStacks?: ReadonlySet<string>
  className?: string
}) {
  const { hosts: all, busy, resume, resumeAll, forget } = useDormant()
  const [open, setOpen] = useState(false)
  const [peek, setPeek] = useState<PeekTarget | null>(null)
  const shown = (only ? all.filter((h) => only.has(h.host)) : all)
    .map((h) => searchDormant(inStacks?.size ? { ...h, views: h.views.filter((v) => !shownInStacks(v, h.host, inStacks)) } : h, query))
    .filter((h) => h.views.length > 0)
  if (!shown.length) return null
  const total = shown.reduce((n, h) => n + h.views.length, 0)
  const size = desktop ? 'sm' : 'lg'
  // A search shows its matches without having to expand the section.
  const expanded = open || !!query.trim()
  return (
    <section aria-label="Paused sessions" className={cn('flex flex-col gap-2', className)}>
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setOpen((o) => !o)}
        title="Not done yet: paused by you, asleep until their connection wakes them, or stopped by a reboot"
        className="flex min-h-8 items-center gap-1.5 rounded-md px-1 text-left text-xs font-semibold text-muted-foreground outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
      >
        <ChevronRightIcon className={cn('size-3.5 transition-transform', expanded && 'rotate-90')} />
        <MoonIcon className="size-3.5" />
        Paused
        <span className="font-normal text-dimmer tabular-nums">· {total}</span>
      </button>
      {expanded ? (
        <>
          {shown
            .filter((h) => h.views.filter((v) => !v.slept).length > 1)
            .map((h) => (
              <div key={h.host} className="flex items-center gap-2 px-1">
                <HostBadge host={h.host} />
                <span className="text-xs text-dimmer tabular-nums">{h.views.length}</span>
                <ArmButton
                  confirm="Resume all?"
                  onConfirm={() => void resumeAll(h.host)}
                  busy={busy.has(`${h.host}/*`)}
                  size={size}
                  className="ml-auto text-muted-foreground"
                  title={`Bring back every session a reboot stopped on ${h.host}`}
                >
                  <PlayIcon /> Resume all
                </ArmButton>
              </div>
            ))}
          {byActivity(shown, (h) => h.views).map(({ host: h, view: v }) => (
            <DormantRow
              key={`${h}/${v.kind}/${v.target}`}
              host={h}
              view={v}
              now={now}
              size={size}
              busy={busy.has(`${h}/${v.target}`) || busy.has(`${h}/*`)}
              onResume={() => void resume(h, v.target)}
              onForget={() => void forget(h, v.target)}
              onPeek={() => setPeek({ host: h, view: v, closed: false })}
            />
          ))}
        </>
      ) : null}
      <PeekDialog
        target={peek}
        desktop={desktop}
        onClose={() => setPeek(null)}
        onResume={(t) => {
          setPeek(null)
          void resume(t.host, t.view.target)
        }}
      />
    </section>
  )
}

function DormantRow({
  host,
  view: v,
  now,
  size,
  busy,
  onResume,
  onForget,
  onPeek,
}: {
  host: string
  view: DormantView
  now: number
  size: 'sm' | 'lg'
  busy: boolean
  onResume: () => void
  onForget: () => void
  onPeek: () => void
}) {
  const titles = dormantTitles(v)
  return (
    <div className="rounded-lg border border-dashed border-border/70 bg-card/50 px-3 py-2">
      <div className="min-w-0 opacity-75">
        <div className="flex min-w-0 items-center gap-2">
          <p className="min-w-0 flex-1 truncate text-sm font-semibold" title={v.name}>
            {v.name}
          </p>
          <HostBadge host={host} />
        </div>
        {titles && titles !== v.name ? <p className="line-clamp-2 text-xs break-words text-muted-foreground">{titles}</p> : null}
        <div className="mt-0.5 flex min-w-0 items-center gap-1.5">
          <ReasonBadge view={v} closed={false} className="shrink-0" />
          <p className="min-w-0 truncate text-[0.6875rem] text-dimmer tabular-nums">{dormantMeta(v, now)}</p>
        </div>
      </div>
      <div className="mt-1.5 flex items-center justify-end gap-1">
        <Button type="button" variant="ghost" size={size} onClick={onPeek} className="mr-auto text-muted-foreground" title="Read its conversation without resuming it">
          <EyeIcon />
          Peek
        </Button>
        <ArmButton confirm="Forget?" onConfirm={onForget} busy={false} size={size} className="text-dimmer" title="Drop it without resuming">
          Forget
        </ArmButton>
        <Button type="button" variant="outline" size={size} disabled={busy} onClick={onResume} title="Recreate the tmux session and resume its Claude sessions">
          {busy ? <Loader2Icon className="animate-spin" /> : <PlayIcon />}
          Resume
        </Button>
      </div>
    </div>
  )
}
