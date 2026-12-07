import type { ReactNode } from 'react'

/** A titled group of rows on a Settings page. */
export function Section({ title, children, action }: { title: string; children: ReactNode; action?: ReactNode }) {
  return (
    <section className="py-1">
      <div className="flex items-end gap-2 pt-3 pb-1">
        <h2 className="min-w-0 flex-1 text-[0.6875rem] font-semibold tracking-wider text-dimmer uppercase">{title}</h2>
        {action}
      </div>
      <div className="divide-y divide-border/60">{children}</div>
    </section>
  )
}
