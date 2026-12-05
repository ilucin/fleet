import type { DormantView } from '@/api/types'
import { reasonInfo } from '@/lib/dormant'
import { cn } from '@/lib/utils'

const TONE = {
  paused: 'border-primary/40 text-primary',
  asleep: 'border-status-idle/40 text-status-idle',
  muted: 'border-border text-dimmer',
  done: 'border-border text-muted-foreground',
  auto: 'border-status-busy/40 text-status-busy',
  warn: 'border-status-waiting/50 text-status-waiting',
} as const

/** Why a Paused or Closed entry ended: `paused`, `asleep · Slack: a mention wakes it`, `by you`, `auto · PR #12 merged`, `ended on its own`. */
export function ReasonBadge({ view, closed, className }: { view: Pick<DormantView, 'reason' | 'reasonNote' | 'slept'>; closed: boolean; className?: string }) {
  const r = reasonInfo(view, closed)
  return (
    <span title={r.title} className={cn('inline-flex max-w-full min-w-0 items-center truncate rounded-full border px-1.5 py-px text-[0.6875rem] leading-4 font-medium', TONE[r.tone], className)}>
      <span className="truncate">{r.label}</span>
    </span>
  )
}
