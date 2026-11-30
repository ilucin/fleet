import { ChevronLeftIcon, BoxesIcon, Settings2Icon } from 'lucide-react'
import { useCallback, useMemo, useState } from 'react'
import { useLocation } from 'wouter'

import { ArchAsk } from '@/components/arch/ArchAsk'
import { ArchViewer, type ArchSelection } from '@/components/arch/ArchViewer'
import { Button } from '@/components/ui/button'
import { useFleet } from '@/hooks/useFleet'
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
      {current ? (
        <ArchViewer
          key={`${current.host}/${current.id}`}
          host={current.host}
          id={current.id}
          target={MAP}
          onSelect={onSelect}
          toolbar={<ArchAsk selection={selection} ctx={{ name: current.name, host: current.host, id: current.id, kind: 'map' }} onOpenSession={(href) => navigate(href)} />}
        />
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
