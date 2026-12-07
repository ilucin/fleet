import { ChevronDownIcon, ListIcon, SignpostIcon, TagIcon } from 'lucide-react'

import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import type { GroupBy } from '@/lib/groups'
import { cn } from '@/lib/utils'

const OPTIONS: Record<GroupBy, { label: string; hint: string; Icon: typeof ListIcon }> = {
  none: { label: 'None', hint: 'Every session in one list', Icon: ListIcon },
  topic: { label: 'Topic', hint: 'The smart groups', Icon: TagIcon },
  lane: { label: 'Lane', hint: 'Your lanes (My work, Reviewing…)', Icon: SignpostIcon },
}

/**
 * Group by: None / Topic / Lane (the options the view offers, lib/groups.ts groupByOptions), beside
 * the List | Board toggle. `size="lg"` on mobile (44px, icon only); the desktop one names the choice.
 */
export function GroupByMenu({
  value,
  options,
  onChange,
  size = 'sm',
  className,
}: {
  value: GroupBy
  options: GroupBy[]
  onChange: (v: GroupBy) => void
  size?: 'sm' | 'lg'
  className?: string
}) {
  if (options.length < 2) return null
  const { label, Icon } = OPTIONS[value]
  const lg = size === 'lg'
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          aria-label={`Group by: ${label}`}
          title={`Group by: ${label}`}
          className={cn(
            'shrink-0 gap-1 rounded-lg border border-border bg-card font-normal text-muted-foreground hover:text-foreground',
            lg ? 'h-[2.875rem] w-11 p-0' : 'h-8 px-2 text-xs',
            value !== 'none' && 'text-foreground',
            className,
          )}
        >
          <Icon className={lg ? 'size-4' : 'size-3.5'} />
          {lg ? null : (
            <>
              {label}
              <ChevronDownIcon className="size-3 text-dimmer" />
            </>
          )}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-60">
        <DropdownMenuLabel className="text-xs text-dimmer">Group by</DropdownMenuLabel>
        <DropdownMenuRadioGroup value={value} onValueChange={(v) => onChange(v as GroupBy)}>
          {options.map((o) => {
            const { label: l, hint, Icon: I } = OPTIONS[o]
            return (
              <DropdownMenuRadioItem key={o} value={o} className="gap-2">
                <I className="size-4 text-muted-foreground" />
                <span className="flex min-w-0 flex-1 flex-col">
                  <span>{l}</span>
                  <span className="truncate text-[0.6875rem] text-dimmer">{hint}</span>
                </span>
              </DropdownMenuRadioItem>
            )
          })}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
