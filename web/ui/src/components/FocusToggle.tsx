import { MoonIcon } from 'lucide-react'

import { Button } from '@/components/ui/button'
import { DropdownMenuItem } from '@/components/ui/dropdown-menu'
import { focusLeft, toggleFocus, useFocus, type FocusState } from '@/hooks/useFocus'
import { useNow } from '@/hooks/useNow'
import { cn } from '@/lib/utils'

function label(focus: FocusState, remaining: string | null): string {
  if (focus.status?.active) return remaining ? `Focus on — ${remaining} left on ${focus.host} (click to stop)` : `Focus on on ${focus.host} (click to stop)`
  return `Focus mode on ${focus.host}: runs your focus command there`
}

/** The Focus mode button (the desktop sidebar, the rail): nothing when no host runs focus commands. */
export function FocusToggle({ size = 'icon', className }: { size?: 'icon' | 'icon-sm'; className?: string }) {
  const focus = useFocus()
  const now = useNow(30 * 1000)
  if (!focus.host) return null
  const remaining = focusLeft(focus, now)
  const on = Boolean(focus.status?.active)
  return (
    <Button
      variant="ghost"
      size={remaining ? 'sm' : size}
      aria-label="Focus mode"
      aria-pressed={on}
      title={label(focus, remaining)}
      disabled={focus.busy}
      onClick={() => void toggleFocus(focus)}
      className={cn('text-dimmer hover:text-foreground', on && 'text-primary hover:text-primary', remaining && 'h-7 gap-1 px-1.5', className)}
    >
      <MoonIcon className={cn(on && 'fill-current')} />
      {remaining ? <span className="text-xs tabular-nums">{remaining}</span> : null}
    </Button>
  )
}

/** The same as a menu item (the mobile ⋯ menu). */
export function FocusMenuItem({ className }: { className?: string }) {
  const focus = useFocus()
  const now = useNow(30 * 1000)
  if (!focus.host) return null
  const remaining = focusLeft(focus, now)
  const on = Boolean(focus.status?.active)
  return (
    <DropdownMenuItem disabled={focus.busy} onSelect={() => void toggleFocus(focus)} className={className}>
      <MoonIcon className={cn(on && 'fill-current text-primary')} />
      {on ? `Focus on${remaining ? ` · ${remaining}` : ''}` : 'Focus mode'}
    </DropdownMenuItem>
  )
}
