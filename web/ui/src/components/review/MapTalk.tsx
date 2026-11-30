import { CrosshairIcon, XIcon } from 'lucide-react'

import type { MapFocus } from '@/lib/specMap'
import { cn } from '@/lib/utils'

/** Whom the Map's chat talks to while the enrich session is live. */
export type TalkTarget = 'enrich' | 'reviewed'

/** Above the Map chat's composer: what the next message is about (the map's selection), and whom it goes to. */
export function FocusBanner({ focus, onClear, target, onTarget }: { focus: MapFocus | null; onClear: () => void; target: TalkTarget | null; onTarget: (t: TalkTarget) => void }) {
  return (
    <div className="shrink-0 border-t bg-muted/40 px-3 py-1.5 px-safe text-xs">
      <div className="mx-auto flex w-full max-w-4xl items-center gap-2">
        <CrosshairIcon className={cn('size-3.5 shrink-0', focus ? 'text-primary' : 'text-muted-foreground')} aria-hidden />
        {focus ? (
          <span className="flex min-w-0 flex-1 items-center gap-1" title={focus.line}>
            <span className="shrink-0 text-muted-foreground">About</span>
            <span className="truncate font-medium text-foreground">{focus.label}</span>
            <button type="button" aria-label="Clear the map focus" onClick={onClear} className="shrink-0 cursor-pointer rounded-md p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground">
              <XIcon className="size-3.5" />
            </button>
          </span>
        ) : (
          <span className="min-w-0 flex-1 truncate text-muted-foreground">Select a node, link or group on the map to ask about it</span>
        )}
        {target ? (
          <div role="group" aria-label="Talk to" className="flex shrink-0 items-center gap-0.5 rounded-lg bg-muted p-0.5">
            {(
              [
                ['enrich', 'Enrich', 'The session enriching the map'],
                ['reviewed', 'Reviewed', 'The session whose change this is'],
              ] as const
            ).map(([v, label, title]) => (
              <button
                key={v}
                type="button"
                aria-pressed={target === v}
                title={title}
                onClick={() => onTarget(v)}
                className={cn('h-6 cursor-pointer rounded-md px-2 font-medium text-muted-foreground', target === v && 'bg-background text-foreground shadow-sm dark:bg-accent')}
              >
                {label}
              </button>
            ))}
          </div>
        ) : null}
      </div>
    </div>
  )
}
