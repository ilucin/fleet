import { CrosshairIcon } from 'lucide-react'
import type { ReactNode } from 'react'

import { splitMapTalk } from '@/lib/specMap'

/**
 * A user message; one sent from the review Map's chat shows its brief and focus line as chips
 * (lib/specMap.ts splitMapTalk) and only the words typed or spoken as text.
 */
export function MapTalkText({ text, render }: { text: string; render: (body: string) => ReactNode }) {
  const talk = splitMapTalk(text)
  if (!talk) return render(text)
  return (
    <>
      <span className="mb-1 flex flex-wrap gap-1 whitespace-normal">
        {talk.brief ? (
          <span title={talk.brief} className="rounded-md border border-primary/30 bg-background/60 px-1.5 py-px text-[0.6875rem] text-muted-foreground">
            map brief
          </span>
        ) : null}
        {talk.focus ? (
          <span title={talk.focus} className="inline-flex max-w-full items-center gap-1 rounded-md border border-primary/30 bg-background/60 px-1.5 py-px text-[0.6875rem] text-muted-foreground">
            <CrosshairIcon className="size-3 shrink-0" aria-hidden />
            <span className="truncate">{talk.name ?? 'map focus'}</span>
          </span>
        ) : null}
      </span>
      {render(talk.tag + talk.body)}
    </>
  )
}
