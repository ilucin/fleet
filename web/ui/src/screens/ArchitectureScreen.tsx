import { ChevronLeftIcon, BoxesIcon, BotIcon, Settings2Icon } from 'lucide-react'
import { useCallback, useMemo, useRef, useState } from 'react'
import { useLocation } from 'wouter'

import { ArchAsk } from '@/components/arch/ArchAsk'
import { ArchTalk } from '@/components/arch/ArchTalk'
import { ArchViewer, type ArchSelection } from '@/components/arch/ArchViewer'
import { FeatureOffNotice } from '@/components/FeaturePage'
import { Button } from '@/components/ui/button'
import { useArchTalk } from '@/hooks/useArchTalk'
import { useFleet } from '@/hooks/useFleet'
import { useNow } from '@/hooks/useNow'
import { useSettings } from '@/hooks/useSettings'
import { archHref, fleetArchitectures, parseArchLocation } from '@/lib/architectures'
import { cn } from '@/lib/utils'

const MAP = { kind: 'map' } as const

/**
 * `#/arch[/<host>/<id>]`: each configured architecture's current state, drawn by the viewer
 * (web/arch-viewer). The map is built on the host that has the checkouts (Settings → Architectures).
 */
export function ArchitectureScreen() {
  const [location, navigate] = useLocation()
  const loc = parseArchLocation(location) ?? { host: null, id: null }
  const { fleet } = useFleet()
  const settings = useSettings()
  const archs = useMemo(() => fleetArchitectures(fleet?.hosts).filter((a) => a.map), [fleet])
  const current = archs.find((a) => a.host === loc.host && a.id === loc.id) ?? (loc.host ? null : (archs[0] ?? null))
  const [selection, setSelection] = useState<ArchSelection | null>(null)
  const onSelect = useCallback((s: ArchSelection | null) => setSelection(s), [])

  return (
    <div className="flex h-dvh min-h-0 min-w-0 flex-1 flex-col bg-background">
      <header className="flex min-h-12 items-center gap-1 border-b px-2 pt-safe">
        <Button variant="ghost" size="icon" aria-label="Back" onClick={() => navigate('/')} className="size-10 shrink-0 rounded-xl">
          <ChevronLeftIcon className="size-6" />
        </Button>
        <BoxesIcon className="size-4 shrink-0 text-muted-foreground" />
        <h1 className="mr-2 shrink-0 text-sm font-semibold">Architecture</h1>
        <nav aria-label="Architectures" className="flex min-w-0 flex-1 gap-1 overflow-x-auto">
          {archs.map((a) => {
            const active = current === a
            const multiHost = new Set(archs.map((x) => x.host)).size > 1
            return (
              <a
                key={`${a.host}/${a.id}`}
                href={`#${archHref(a.host, a.id)}`}
                aria-current={active ? 'page' : undefined}
                className={cn('shrink-0 rounded-lg px-2.5 py-1 text-sm', active ? 'bg-muted font-medium' : 'text-muted-foreground hover:bg-muted/60')}
              >
                {a.name}
                {multiHost ? <span className="ml-1 text-xs text-muted-foreground">· {a.host}</span> : null}
              </a>
            )
          })}
        </nav>
        <Button variant="ghost" size="sm" onClick={() => navigate('/settings/architectures')} title="Settings → Architectures">
          <Settings2Icon />
          <span className="max-sm:hidden">Configure</span>
        </Button>
      </header>
      {settings.loaded && !settings.architectures ? (
        <div className="grid flex-1 place-items-center p-6">
          <FeatureOffNotice id="architectures" label="Architectures" className="max-w-md" />
        </div>
      ) : current ? (
        <MapWithTalk key={`${current.host}/${current.id}`} host={current.host} id={current.id} name={current.name} selection={selection} onSelect={onSelect} onOpenSession={(href) => navigate(href)} />
      ) : (
        <div className="grid flex-1 place-items-center p-6 text-center text-sm text-muted-foreground">
          <div className="max-w-md space-y-3">
            <p>{loc.host ? `No architecture "${loc.id}" on ${loc.host}.` : 'No architecture is configured yet.'}</p>
            <p>
              An architecture names the repos it spans and a command that writes its model as JSON (Fleet’s architecture model contract). Fleet runs it on the host with the checkouts and draws the result.
            </p>
            <Button variant="outline" onClick={() => navigate('/settings/architectures')}>
              <Settings2Icon />
              Add one in Settings
            </Button>
          </div>
        </div>
      )}
    </div>
  )
}

/**
 * The map, and beside it (below it on a phone) the conversation with an agent about it: Connect
 * agent opens the panel, the agent's map moves show as a caption over the map.
 */
function MapWithTalk({
  host,
  id,
  name,
  selection,
  onSelect,
  onOpenSession,
}: {
  host: string
  id: string
  name: string
  selection: ArchSelection | null
  onSelect: (s: ArchSelection | null) => void
  onOpenSession: (href: string) => void
}) {
  const frame = useRef<HTMLIFrameElement>(null)
  const talk = useArchTalk({ host, archId: id, name, frame })
  const [open, setOpen] = useState(false)
  const caption = talk.caption
  const now = useNow(1000)
  const showCaption = !!caption && now - caption.at < 8000
  return (
    <div className="flex min-h-0 flex-1 max-md:flex-col">
      <ArchViewer
        host={host}
        id={id}
        target={MAP}
        onSelect={onSelect}
        frameRef={frame}
        overlay={
          caption && showCaption && talk.session ? (
            <div className="pointer-events-none absolute bottom-5 left-1/2 max-w-[min(560px,90%)] -translate-x-1/2 rounded-xl border border-primary/40 bg-background/95 px-3.5 py-2 text-sm shadow-lg">
              <b className="text-primary">{talk.session.label}</b> <span className="text-foreground">{caption.text}</span>
            </div>
          ) : null
        }
        toolbar={
          <>
            <ArchAsk selection={selection} ctx={{ name, host, id, kind: 'map' }} onOpenSession={onOpenSession} />
            <Button variant={open ? 'secondary' : 'ghost'} size="sm" className="h-7" title="Talk with a local agent about the map" aria-pressed={open} onClick={() => setOpen((v) => !v)}>
              <BotIcon className="size-3.5" />
              {talk.session ? talk.session.label : 'Connect agent'}
            </Button>
          </>
        }
      />
      {open ? <ArchTalk talk={talk} name={name} onClose={() => setOpen(false)} className="md:w-96 md:shrink-0 max-md:h-[45dvh] max-md:border-t max-md:border-l-0" /> : null}
    </div>
  )
}
