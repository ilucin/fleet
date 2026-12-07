import { ChevronRightIcon, LayersIcon } from 'lucide-react'

import type { Session } from '@/api/types'
import { DormantCard } from '@/components/board/DormantCard'
import { StatusSummaryDots } from '@/components/board/StatusSummaryDots'
import { SessionRow } from '@/components/SessionRow'
import { StackColumnMenu } from '@/components/stack/StackColumnMenu'
import { StackGroup } from '@/components/stack/StackGroup'
import { useCollapsedGroups } from '@/hooks/useGroups'
import { useStackLabel } from '@/hooks/useStackLabels'
import type { BoardColumn } from '@/lib/groups'
import { sessionKey } from '@/lib/shortcuts'
import { cn } from '@/lib/utils'

export interface GroupedListProps {
  columns: BoardColumn[]
  now: number
  /** Desktop sidebar: the open session and the keyboard cursor. */
  selectedKey?: string | null
  cursorKey?: string | null
  /** Controlled collapse (the desktop shell keeps its cursor off collapsed sections); default: its own. */
  collapse?: [string[], (id: string) => void]
  desktop?: boolean
}

/**
 * The grouped list (phone: the board and a grouped list; desktop: the sidebar grouped by topic or
 * lane): one collapsible section per group / session stack / lane (collapsed ids persist in
 * `fleet.groupsCollapsed`); stack sections get a ⋯ menu. In a lane section a session stack stays
 * together as one sub-block (StackGroup), and a session pinned to its lane by hand shows a pin.
 */
export function GroupedList({ columns, now, selectedKey = null, cursorKey = null, collapse, desktop = false }: GroupedListProps) {
  const own = useCollapsedGroups()
  const [collapsed, toggle] = collapse ?? own
  const row = (c: BoardColumn, s: Session, inStack?: boolean) => {
    const key = sessionKey(s)
    return (
      <SessionRow
        key={key}
        session={s}
        now={now}
        selected={key === selectedKey}
        cursor={key === cursorKey && key !== selectedKey}
        inStack={inStack}
        pinned={!!c.pinned?.has(key)}
      />
    )
  }

  return (
    <div className="flex flex-col gap-3">
      {columns.map((c) => {
        const open = !collapsed.includes(c.id)
        const bodyId = `group-${c.id}`
        return (
          <section key={c.id} aria-label={c.label} className="relative">
            <button
              type="button"
              aria-expanded={open}
              aria-controls={bodyId}
              onClick={() => toggle(c.id)}
              className="flex min-h-11 w-full items-center gap-2 rounded-lg px-1 text-left outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
            >
              <ChevronRightIcon className={cn('size-4 shrink-0 text-dimmer transition-transform', open && 'rotate-90')} />
              <span className="min-w-0 flex-1">
                <span className={cn('flex min-w-0 items-center gap-1.5 text-[0.9375rem] font-semibold', c.ungrouped && 'text-muted-foreground')}>
                  {c.stack ? <LayersIcon aria-label="Session stack" className="size-3.5 shrink-0 text-primary" /> : null}
                  <ColumnLabel column={c} />
                </span>
                {c.description ? <span className="block truncate text-xs text-dimmer">{c.description}</span> : null}
              </span>
              <StatusSummaryDots summary={c.summary} />
              <span className="rounded-md bg-muted px-1.5 text-xs text-muted-foreground tabular-nums">{c.sessions.length}</span>
              {/* Room for the stack menu, which sits over the button (no button inside a button). */}
              {c.stack ? <span aria-hidden className="w-9 shrink-0" /> : null}
            </button>
            {c.stack ? (
              <div className="absolute top-0 right-0 flex h-11 items-center">
                <StackColumnMenu stack={c.stack} label={c.label} sessions={c.sessions} className="size-10 rounded-lg" />
              </div>
            ) : null}
            {open ? (
              <div id={bodyId} className={cn('mt-1 flex flex-col', desktop ? 'gap-1.5' : 'gap-2')}>
                {c.blocks
                  ? c.blocks.map((b) =>
                      b.kind === 'stack' ? (
                        <StackGroup
                          key={b.key}
                          stackKey={b.key}
                          sessions={b.sessions}
                          renderRow={(s) => row(c, s, true)}
                          pinned={[selectedKey, cursorKey].filter((k): k is string => !!k)}
                        />
                      ) : (
                        row(c, b.session)
                      ),
                    )
                  : c.sessions.map((s) => row(c, s))}
                {c.dormant?.map((m) => <DormantCard key={`${m.host}/${m.id}`} member={m} now={now} desktop={desktop} />)}
              </div>
            ) : null}
          </section>
        )
      })}
    </div>
  )
}

/** A section's name — a stack's optimistic label while a rename is in flight (hooks/useStackLabels.ts). */
function ColumnLabel({ column: c }: { column: BoardColumn }) {
  const { label } = useStackLabel(c.stack?.host, c.stack?.id, c.label)
  return <span className="min-w-0 truncate">{label}</span>
}
