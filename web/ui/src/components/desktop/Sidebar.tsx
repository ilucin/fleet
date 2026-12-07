import { useEffect, useRef } from 'react'
import { BrainIcon } from 'lucide-react'

import { DormantCard } from '@/components/board/DormantCard'
import { GroupedList } from '@/components/board/GroupedList'
import { ClosedSection } from '@/components/ClosedSection'
import { DormantSection } from '@/components/DormantSection'
import { SnoozedSection } from '@/components/SnoozedSection'
import { SessionListSkeleton } from '@/components/SessionListSkeleton'
import type { Session } from '@/api/types'
import { SessionRow } from '@/components/SessionRow'
import { StackGroup } from '@/components/stack/StackGroup'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { useNotesHosts } from '@/hooks/useNotes'
import { useFlip } from '@/hooks/useFlip'
import { useStackDormant } from '@/hooks/useStackDormant'
import type { SessionListState } from '@/hooks/useSessionList'
import type { BoardColumn } from '@/lib/groups'
import { allSessions, stackRuns } from '@/lib/sessions'
import { stackHome } from '@/lib/stacks'
import { sessionKey, withHint } from '@/lib/shortcuts'
import { cn } from '@/lib/utils'

export interface SidebarProps {
  list: SessionListState
  now: number
  cursorKey: string | null
  selectedKey: string | null
  /** Grouped by topic / lane: the sections (useBoardColumns); null = the flat list. */
  columns?: BoardColumn[] | null
  /** The sections' collapsed ids and toggle (the shell keeps the cursor off collapsed ones). */
  collapse?: [string[], (id: string) => void]
}

/** Desktop left column under the top bar (TopBar): the session list (flat, or in sections when grouped), snoozed, dormant and recently closed. */
export function Sidebar({ list, now, cursorKey, selectedKey, columns = null, collapse }: SidebarProps) {
  const { fleet, error, query, hostSet, view, snoozed, unreachable, setFrozen } = list
  const listRef = useRef<HTMLDivElement>(null)
  useFlip(listRef, view.sessions.map(sessionKey).join(' '))
  // A stack shows its inactive members too (the flat list only; grouped sections show the live ones).
  const stackDormant = useStackDormant(columns ? [] : view.sessions.filter((s) => s.stack?.id).map(stackHome))
  const entries = stackRuns(view.sessions, new Set(stackDormant.keys()))
  const inStacks = new Set(entries.flatMap((e) => (e.kind === 'stack' ? (stackDormant.get(e.key) ?? []).map((m) => `${m.host}/${m.id}`) : [])))

  // Keep the cursor row visible (j/k past the edge).
  useEffect(() => {
    if (!cursorKey) return
    const el = listRef.current?.querySelector<HTMLElement>(`[data-session-key="${CSS.escape(cursorKey)}"]`)
    el?.scrollIntoView({ block: 'nearest' })
  }, [cursorKey])

  return (
    <div className="flex h-full min-w-0 flex-col">
      <div
        ref={listRef}
        data-session-list
        onPointerEnter={(e) => e.pointerType === 'mouse' && setFrozen(true)}
        onPointerLeave={() => setFrozen(false)}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 py-2"
      >
        {error ? (
          <Alert variant="destructive" className="mb-2">
            <AlertDescription>
              {fleet ? `Refresh failed: ${error} — showing last known data` : `Could not reach fleet web: ${error}`}
            </AlertDescription>
          </Alert>
        ) : null}
        {/* An unreachable host shows in the top bar (HostRail), not here. */}
        {!fleet ? (
          <SessionListSkeleton />
        ) : columns && columns.length > 0 ? (
          <nav aria-label="Sessions">
            <GroupedList columns={columns} now={now} selectedKey={selectedKey} cursorKey={cursorKey} collapse={collapse} desktop />
          </nav>
        ) : view.sessions.length > 0 ? (
          <nav aria-label="Sessions" className="flex flex-col gap-1.5">
            {entries.map((e) => {
              const row = (s: Session, inStack?: boolean) => {
                const key = sessionKey(s)
                return <SessionRow key={key} session={s} now={now} selected={key === selectedKey} cursor={key === cursorKey && key !== selectedKey} inStack={inStack} />
              }
              return e.kind === 'stack' ? (
                <StackGroup
                  key={e.key}
                  stackKey={e.key}
                  sessions={e.sessions}
                  renderRow={(s) => row(s, true)}
                  pinned={[selectedKey, cursorKey].filter((k): k is string => !!k)}
                  dormant={stackDormant.get(e.key)}
                  renderDormant={(m) => <DormantCard key={`${m.host}/${m.id}`} member={m} now={now} desktop />}
                />
              ) : (
                row(e.session)
              )
            })}
          </nav>
        ) : (
          <div className="px-4 py-10 text-center text-sm text-dimmer">
            {allSessions(fleet).length > 0 ? 'Nothing matches.' : unreachable.length ? 'No sessions from the reachable hosts.' : 'No Claude sessions running.'}
          </div>
        )}
        {fleet ? <SnoozedSection sessions={snoozed} now={now} query={query} selectedKey={selectedKey} className="mt-4" /> : null}
        {fleet ? <DormantSection now={now} hosts={hostSet} query={query} inStacks={inStacks} desktop className={snoozed.length ? 'mt-3' : 'mt-4'} /> : null}
        {fleet ? <ClosedSection now={now} hosts={hostSet} query={query} desktop className="mt-3" /> : null}
      </div>

    </div>
  )
}

/** Link to the Brain explorer; nothing when no host has a brain. */
export function NotesLink({ className, size = 'icon' }: { className?: string; size?: 'icon' | 'icon-sm' }) {
  const hosts = useNotesHosts()
  if (!hosts.length) return null
  return (
    <Button asChild variant="ghost" size={size} className={cn('text-dimmer hover:text-foreground', className)}>
      <a href="#/brain" aria-label="Brain" title={withHint('Brain', 'notes')}>
        <BrainIcon />
      </a>
    </Button>
  )
}

