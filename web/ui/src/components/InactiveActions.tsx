import type { ReactNode } from 'react'
import { EyeIcon, Loader2Icon, PlayIcon } from 'lucide-react'

import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

/**
 * The action pair every paused / closed session carries (Paused and Closed rows, the Board's
 * inactive cards, inactive stack members, Peek's header), always in this order: Peek (quiet,
 * read-only) then Resume (the primary: tinted). `compact`: icon-only, for narrow cards.
 * `size`: sm on desktop, lg on touch.
 */
type Size = 'sm' | 'lg'

const iconSize = (size: Size): 'icon-sm' | 'icon-lg' => (size === 'sm' ? 'icon-sm' : 'icon-lg')

/** Resume's tint: the one emphasised action on an inactive card, calm in light and dark. */
const RESUME_TONE = 'border-primary/35 text-primary hover:bg-primary/10 hover:text-primary dark:border-primary/35 dark:bg-transparent dark:hover:bg-primary/15'

export function PeekButton({ size, compact = false, onClick, className }: { size: Size; compact?: boolean; onClick: () => void; className?: string }) {
  return (
    <Button
      type="button"
      variant="ghost"
      size={compact ? iconSize(size) : size}
      onClick={(e) => {
        e.stopPropagation()
        onClick()
      }}
      aria-label={compact ? 'Peek' : undefined}
      title="Peek: read its conversation without resuming it"
      className={cn('text-muted-foreground', className)}
    >
      <EyeIcon />
      {compact ? null : 'Peek'}
    </Button>
  )
}

export function ResumeButton({ size, compact = false, busy = false, onClick, title, className }: { size: Size; compact?: boolean; busy?: boolean; onClick: () => void; title: string; className?: string }) {
  return (
    <Button
      type="button"
      variant="outline"
      size={compact ? iconSize(size) : size}
      disabled={busy}
      onClick={(e) => {
        e.stopPropagation()
        onClick()
      }}
      aria-label={compact ? 'Resume' : undefined}
      title={title}
      className={cn(RESUME_TONE, className)}
    >
      {busy ? <Loader2Icon className="animate-spin" /> : <PlayIcon />}
      {compact ? null : 'Resume'}
    </Button>
  )
}

/**
 * A Paused / Closed row's action bar, right-aligned in one group: the quiet extras (Forget) and a
 * hairline, then Peek and Resume.
 */
export function InactiveActions({ extra, children, className }: { extra?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <div className={cn('flex items-center justify-end gap-1', className)}>
      {extra ? (
        <>
          {extra}
          <span aria-hidden className="mx-0.5 h-4 w-px bg-border" />
        </>
      ) : null}
      {children}
    </div>
  )
}
