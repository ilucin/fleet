import { useState } from 'react'
import { MoonIcon } from 'lucide-react'

import { HostBadge } from '@/components/HostBadge'
import { PeekButton, ResumeButton } from '@/components/InactiveActions'
import { PeekDialog, type PeekTarget } from '@/components/PeekDialog'
import { useDormant } from '@/hooks/useDormant'
import { findEntry, type DormantMember } from '@/lib/dormant'
import { relTime } from '@/lib/format'
import { cn } from '@/lib/utils'

/**
 * A group or stack member that is inactive (paused, asleep, left by a reboot), on the Board, the
 * mobile grouped list and open stacks: dimmed, with Peek (its conversation, read-only — when its
 * host lists the entry) and Resume (`fleet restore <session id>` on its host — its whole tmux
 * session comes back), icon-only side by side on the right.
 */
export function DormantCard({ member: m, now, desktop = false }: { member: DormantMember; now: number; desktop?: boolean }) {
  const { hosts, busy, resume, resumeClosed } = useDormant()
  const [peek, setPeek] = useState<PeekTarget | null>(null)
  const working = busy.has(`${m.host}/${m.id}`) || busy.has(`${m.host}/*`)
  const since = relTime(m.since, now)
  const entry = findEntry(hosts, m.host, m.id)
  const size = desktop ? 'sm' : 'lg'
  return (
    <div className={cn('flex items-center gap-2 rounded-lg border border-dashed border-border/70 pr-2 pl-3', desktop ? 'py-2' : 'min-h-14 py-2')}>
      <div className="min-w-0 flex-1 opacity-60">
        <div className="flex min-w-0 items-start gap-2">
          <MoonIcon aria-label="inactive" className="mt-1 size-3 shrink-0 text-dimmer" />
          <span className="min-w-0 line-clamp-2 text-sm font-semibold break-words" title={m.title}>
            {m.title}
          </span>
        </div>
        <div className="mt-1 flex min-w-0 items-center gap-1.5 text-[0.6875rem] text-dimmer">
          <span className="min-w-0 truncate">{since ? `inactive · down ${since}` : 'inactive'}</span>
          <HostBadge host={m.host} className="ml-auto h-4.5 shrink-0 px-1 text-[0.625rem]" />
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-0.5">
        {entry ? <PeekButton size={size} compact onClick={() => setPeek(entry)} /> : null}
        <ResumeButton size={size} compact busy={working} onClick={() => void resume(m.host, m.id)} title="Resume: recreate its tmux session and resume Claude" />
      </div>
      <PeekDialog
        target={peek}
        desktop={desktop}
        onClose={() => setPeek(null)}
        onResume={(t) => {
          setPeek(null)
          void (t.closed ? resumeClosed(t.host, t.view.target) : resume(t.host, t.view.target))
        }}
      />
    </div>
  )
}
