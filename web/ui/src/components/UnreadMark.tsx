import type { Session } from '@/api/types'
import { useUnread } from '@/hooks/useUnread'
import { UNREAD_DOT } from '@/lib/styles'
import { cn } from '@/lib/utils'

const LABEL = 'Unread: the model replied since you last opened it'

/**
 * The unread mark (§life.unread-shown): a small filled dot in the primary colour, like an unread
 * channel in Slack or thread in Messages, next to a heavier title (UNREAD_TITLE). Nothing when the
 * session is read.
 */
export function UnreadDot({ session, className }: { session: Session | null | undefined; className?: string }) {
  if (!useUnread(session)) return null
  return <span role="img" aria-label={LABEL} title={LABEL} data-unread="" className={cn(UNREAD_DOT, className)} />
}
