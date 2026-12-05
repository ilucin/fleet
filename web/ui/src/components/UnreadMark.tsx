import type { Session } from '@/api/types'
import { useUnread } from '@/hooks/useUnread'
import { cn } from '@/lib/utils'

const LABEL = 'New reply: the model answered since you last opened it'

/**
 * The unread mark on a session's row or card: a solid "New" pill, louder than the status dot.
 * Nothing when the session is read.
 */
export function UnreadBadge({ session, className }: { session: Session | null | undefined; className?: string }) {
  if (!useUnread(session)) return null
  return (
    <span
      role="img"
      aria-label={LABEL}
      title={LABEL}
      data-unread=""
      className={cn(
        'inline-flex h-4.5 shrink-0 items-center rounded-full bg-primary px-1.5 text-[0.625rem] leading-none font-bold tracking-wide text-primary-foreground uppercase shadow-sm shadow-primary/30',
        className,
      )}
    >
      New
    </span>
  )
}

/** The unread mark where only a dot fits (stack menus, collapsed stacks, the palette). */
export function UnreadDot({ session, className }: { session: Session | null | undefined; className?: string }) {
  if (!useUnread(session)) return null
  return <span role="img" aria-label={LABEL} title={LABEL} data-unread="" className={cn('inline-block size-2.5 shrink-0 rounded-full bg-primary ring-3 ring-primary/25', className)} />
}
