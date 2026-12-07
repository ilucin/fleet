import { useState } from 'react'
import { PinIcon, SignpostIcon, SparklesIcon } from 'lucide-react'

import type { Session } from '@/api/types'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { useGroups } from '@/hooks/useGroups'
import { laneOf, lanesOf, memberId } from '@/lib/groups'
import { cn } from '@/lib/utils'

const AUTO = '__auto__'

/**
 * The session's lane in its header: a small chip (the lane's label, a pin when the user pinned it)
 * whose menu pins it to another lane or sets it back to Auto (the classifier decides again).
 * Nothing while lanes are off. It keeps /api/groups polled only while lanes exist.
 */
export function LanePicker({ session, className }: { session: Pick<Session, 'host' | 'session_id' | 'pid'>; className?: string }) {
  const [want, setWant] = useState(false)
  const { groups, edit } = useGroups(want)
  const lanes = lanesOf(groups)
  if (want !== lanes.length > 0) setWant(lanes.length > 0)
  if (!lanes.length || !session.session_id) return null
  const cur = laneOf(lanes, session)
  const manual = cur?.source === 'manual'
  const label = cur ? cur.lane.label || cur.lane.id : 'No lane'
  const pick = (v: string) => {
    const lane = v === AUTO ? null : v
    if (lane === (manual ? cur!.lane.id : null)) return
    void edit({ op: 'lane', host: session.host, session: memberId(session), lane })
  }
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger
        aria-label={`Lane: ${label}${manual ? ' (pinned)' : ''}`}
        title={manual ? `Lane: ${label} — pinned by you` : cur ? `Lane: ${label} — chosen automatically` : 'In no lane yet'}
        className={cn(
          'relative inline-flex h-4 max-w-36 shrink-0 items-center gap-0.5 rounded-[5px] border border-border px-1 text-[0.6875rem] text-muted-foreground',
          'outline-none after:absolute after:-inset-1.5 hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring/50',
          !cur && 'border-dashed text-dimmer',
          className,
        )}
      >
        <SignpostIcon className="size-3 shrink-0" />
        <span className="truncate">{label}</span>
        {manual ? <PinIcon aria-hidden className="size-2.5 shrink-0" /> : null}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-60">
        <DropdownMenuLabel className="text-xs text-dimmer">Lane</DropdownMenuLabel>
        <DropdownMenuRadioGroup value={manual ? cur!.lane.id : AUTO} onValueChange={pick}>
          <DropdownMenuRadioItem value={AUTO} className="gap-2">
            <SparklesIcon className="size-4 text-muted-foreground" />
            <span className="flex min-w-0 flex-1 flex-col">
              <span>Auto</span>
              <span className="truncate text-[0.6875rem] text-dimmer">{manual ? 'Let the classifier choose again' : cur ? `Chosen: ${label}` : 'Not classified yet'}</span>
            </span>
          </DropdownMenuRadioItem>
          <DropdownMenuSeparator />
          {lanes.map((l) => (
            <DropdownMenuRadioItem key={l.id} value={l.id} className="gap-2">
              <PinIcon className={cn('size-4', manual && cur?.lane.id === l.id ? 'text-primary' : 'text-muted-foreground')} />
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate">{l.label || l.id}</span>
                {l.description ? <span className="truncate text-[0.6875rem] text-dimmer">{l.description}</span> : null}
              </span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
