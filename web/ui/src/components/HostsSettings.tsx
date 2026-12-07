import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { CheckIcon, ChevronRightIcon, CircleAlertIcon, Loader2Icon, LockIcon, RotateCwIcon } from 'lucide-react'
import { toast } from 'sonner'

import { ApiError, api } from '@/api/client'
import type { HostEntry, HostRole, HostsResponse } from '@/api/types'
import { ArchitecturesEditor } from '@/components/ArchitecturesEditor'
import { HostBadge } from '@/components/HostBadge'
import { HostLoadPanel } from '@/components/HostLoadPanel'
import { ReposEditor } from '@/components/ReposEditor'
import { Section } from '@/components/SettingsSection'
import { SpawnDirsEditor } from '@/components/SpawnDirsEditor'
import { UsageFallbackPanel } from '@/components/UsageFallbackPanel'
import { Button } from '@/components/ui/button'
import { useFleet } from '@/hooks/useFleet'
import { useInbox } from '@/hooks/useInbox'
import { featureActive, useSettings } from '@/hooks/useSettings'
import { ROLE_LABELS, carriedInbox, hostRows, roleDisagreements, roleTargets, sessionsText, uptimeText, type HostRow, type InfoLoad } from '@/lib/hostsSettings'
import { cn } from '@/lib/utils'

const INFO_POLL_MS = 60 * 1000

const why = (err: unknown) => (err instanceof ApiError && (err.status === 404 || err.status === 501) ? 'its server is too old to tell — update fleet there' : (err as Error)?.message || 'unreachable')

/** The serving server's view of the hosts (GET /api/hosts) and every host's own info, polled. */
function useHostsData() {
  const { fleet } = useFleet()
  const [view, setView] = useState<HostsResponse | null>(null)
  const [viewError, setViewError] = useState<string | null>(null)
  const [infos, setInfos] = useState<Record<string, InfoLoad>>({})
  // Hosts with a web server: the fleet's, which the poll lists.
  const namesKey = (fleet?.hosts ?? []).map((h) => h.name).join('\n')

  const loadView = useCallback(async () => {
    try {
      setView(await api.hostsConfig())
      setViewError(null)
    } catch (err) {
      setViewError(why(err))
    }
  }, [])

  const loadInfos = useCallback(async () => {
    const names = namesKey ? namesKey.split('\n') : []
    const got = await Promise.all(
      names.map(async (h): Promise<[string, InfoLoad]> => {
        try {
          return [h, { state: 'ok', info: await api.hostInfo(h) }]
        } catch (err) {
          return [h, { state: 'error', error: why(err) }]
        }
      }),
    )
    setInfos(Object.fromEntries(got))
  }, [namesKey])

  useEffect(() => {
    const t = setTimeout(() => void loadView(), 0)
    return () => clearTimeout(t)
  }, [loadView])
  useEffect(() => {
    if (!namesKey) return
    const first = setTimeout(() => void loadInfos(), 0)
    const t = setInterval(() => void loadInfos(), INFO_POLL_MS)
    return () => {
      clearTimeout(first)
      clearInterval(t)
    }
  }, [namesKey, loadInfos])

  const reload = useCallback(() => {
    void loadView()
    void loadInfos()
  }, [loadView, loadInfos])
  return { fleet, view, viewError, infos, reload }
}

const reachClass: Record<HostRow['reach'], string> = {
  ok: 'bg-status-busy',
  down: 'bg-destructive',
  'no-web': 'bg-muted-foreground/40',
  unknown: 'bg-muted-foreground/40',
}

function ReachDot({ reach }: { reach: HostRow['reach'] }) {
  const label = reach === 'ok' ? 'reachable' : reach === 'down' ? 'unreachable' : reach === 'no-web' ? 'ssh only' : 'unknown'
  return <span role="img" aria-label={label} title={label} className={cn('inline-block size-2 shrink-0 rounded-full', reachClass[reach])} />
}

function RoleChips({ roles, className }: { roles: HostRole[]; className?: string }) {
  if (!roles.length) return null
  return (
    <span className={cn('flex flex-wrap gap-1', className)}>
      {roles.map((r) => (
        <span key={`${r.id}-${r.detail ?? ''}`} title={r.detail} data-role={r.id} className="rounded-md bg-muted px-1.5 py-0.5 text-[0.6875rem] leading-tight text-muted-foreground">
          {r.label}
        </span>
      ))}
    </span>
  )
}

function loadText(r: HostRow): { text: string; tone: string } | null {
  if (!r.load) return null
  if (r.load.override) return { text: 'load: allowed (override)', tone: 'text-dimmer' }
  if (r.load.state === 'ok') return { text: 'load ok', tone: 'text-dimmer' }
  return { text: `${r.load.state}${r.load.reasons.length ? `: ${r.load.reasons.join(', ')}` : ''}`, tone: r.load.state === 'critical' ? 'text-destructive' : 'text-status-waiting' }
}

/** One line under a host's name: reachability, sessions, load, build. */
function statusLine(r: HostRow): ReactNode {
  if (r.reach === 'down') return <span className="text-destructive">unreachable: {r.error}</span>
  if (r.reach === 'no-web') return <span>ssh only — no web server in the config</span>
  const load = loadText(r)
  return (
    <>
      <span>{sessionsText(r)}</span>
      {load ? <span className={load.tone}> · {load.text}</span> : null}
      {r.commit ? <span className={r.otherBuild ? 'text-status-waiting' : undefined}> · {r.commit}{r.otherBuild ? ' (another build)' : ''}</span> : null}
    </>
  )
}

/**
 * Settings → Hosts: every host of the fleet — reachable or not, its sessions, load, build and
 * roles — each opening its page (`#/settings/hosts/<name>`), then the Roles: which host does what
 * for the whole fleet.
 */
export function HostsSettings() {
  const { fleet, view, viewError, infos, reload } = useHostsData()
  const rows = useMemo(() => hostRows(view, fleet?.hosts ?? [], infos), [view, fleet, infos])
  if (!fleet && !view) return <p className="py-3 text-sm text-dimmer">Loading hosts…</p>
  return (
    <>
      <Section title="Hosts">
        {viewError ? <p className="py-2 text-xs text-status-waiting">This server can’t list its config’s hosts ({viewError}); showing the fleet’s.</p> : null}
        {rows.map((r) => (
          <a key={r.name} href={`#/settings/hosts/${encodeURIComponent(r.name)}`} data-host-row={r.name} className="flex min-h-14 items-center gap-3 py-2.5 hover:bg-muted/40">
            <ReachDot reach={r.reach} />
            <span className="min-w-0 flex-1 space-y-1">
              <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <HostBadge host={r.name} />
                <RoleChips roles={r.roles} />
              </span>
              <span className="block truncate text-xs text-dimmer tabular-nums">{statusLine(r)}</span>
            </span>
            <ChevronRightIcon className="size-4 shrink-0 text-dimmer" />
          </a>
        ))}
      </Section>
      <RolesEditor view={view} infos={infos} onSaved={reload} />
    </>
  )
}

/** A label / value row. */
function Field({ label, children, hint }: { label: string; children: ReactNode; hint?: string }) {
  return (
    <div className="flex min-h-11 items-start justify-between gap-4 py-2">
      <div className="min-w-0 shrink-0 text-sm">
        {label}
        {hint ? <div className="text-xs text-dimmer">{hint}</div> : null}
      </div>
      <div className="min-w-0 text-right text-sm break-all text-muted-foreground">{children}</div>
    </div>
  )
}

const mono = (v: string | null | undefined, empty = '—') => (v ? <span className="font-mono text-[0.8125rem]">{v}</span> : <span className="text-dimmer">{empty}</span>)

/**
 * Settings → Hosts → <host>: everything about one host — its status and build, how this server
 * reaches it (read-only), its roles, and the settings each host keeps for itself, with the same
 * editors as their own sections, scoped to this host.
 */
export function HostPage({ name }: { name: string }) {
  const { fleet, view, infos } = useHostsData()
  const settings = useSettings()
  const rows = useMemo(() => hostRows(view, fleet?.hosts ?? [], infos), [view, fleet, infos])
  const row = rows.find((r) => r.name === name)
  const entry = view?.hosts.find((h) => h.name === name)
  const info = infos[name]
  const inFleet = Boolean(fleet?.hosts.some((h) => h.name === name))

  if (!row) {
    return fleet && view ? (
      <p className="py-3 text-sm text-dimmer">
        No host {name} in this fleet. <a href="#/settings/hosts" className="text-primary hover:underline">All hosts</a>
      </p>
    ) : (
      <p className="py-3 text-sm text-dimmer">Loading…</p>
    )
  }

  return (
    <>
      <Section title="Status">
        <Field label="Reachable">
          <span className="inline-flex items-center gap-2">
            <ReachDot reach={row.reach} />
            {row.reach === 'ok' ? 'yes' : row.reach === 'down' ? <span className="text-destructive">no — {row.error}</span> : row.reach === 'no-web' ? 'over ssh only' : 'not known yet'}
          </span>
        </Field>
        {inFleet ? <Field label="Sessions">{sessionsText(row)}</Field> : null}
        {info?.state === 'ok' ? (
          <>
            <Field label="Fleet" hint={row.otherBuild ? 'Another build than this server’s: deploy to bring them in step' : undefined}>
              <span className={row.otherBuild ? 'text-status-waiting' : undefined}>
                {info.info.version}
                {info.info.commit ? <> · {mono(info.info.commit)}</> : null}
                {info.info.committedAt ? <span className="text-dimmer"> ({new Date(info.info.committedAt).toLocaleDateString()})</span> : null}
              </span>
            </Field>
            <Field label="Web server">
              up {uptimeText(info.info.uptime)} · {info.info.platform}
              {info.info.restart ? '' : ' · restarts by hand'}
            </Field>
          </>
        ) : info?.state === 'error' ? (
          <Field label="Fleet">
            <span className="text-dimmer">{info.error}</span>
          </Field>
        ) : null}
      </Section>

      <Section title="Roles">
        {row.roles.length ? (
          row.roles.map((r) => (
            <Field key={`${r.id}-${r.detail ?? ''}`} label={r.label}>
              <span className="text-xs">{r.detail}</span>
            </Field>
          ))
        ) : (
          <p className="py-3 text-sm text-dimmer">No fleet-wide role.</p>
        )}
        <p className="py-2 text-xs text-dimmer">
          Who does what for the fleet is picked in <a href="#/settings/hosts" className="text-primary hover:underline">Hosts → Roles</a>.
        </p>
      </Section>

      <Connection entry={entry} />

      {inFleet ? (
        <>
          <Section title="Host load">
            <HostLoadPanel host={name} />
          </Section>
          <Section title="Start directories">
            {row.shared ? (
              <p className="py-3 text-sm text-dimmer">A shared shed keeps its own list; it is not written from here.</p>
            ) : (
              <SpawnDirsEditor host={name} />
            )}
          </Section>
          <Section title="Git repos">
            <ReposEditor host={name} />
          </Section>
          <Section title="Usage limits">
            <UsageFallbackPanel host={name} />
          </Section>
          {featureActive(settings.features, 'architectures', settings.architectures) ? (
            <Section title="Architectures">
              <ArchitecturesEditor host={name} />
            </Section>
          ) : null}
          <p className="pt-4 text-xs text-dimmer">
            Models and Session stacks are one setting for the whole fleet: <a href="#/settings/models" className="text-primary hover:underline">Settings → Models</a> writes them to every host.
          </p>
        </>
      ) : (
        <p className="pt-4 text-sm text-dimmer">This server reaches {name} over ssh only (no web URL in the config), so its settings can’t be edited here.</p>
      )}
    </>
  )
}

/** How this server reaches the host, read-only (editing comes later): ssh, web, proxy, token source. */
function Connection({ entry }: { entry: HostEntry | undefined }) {
  const c = entry?.connection
  return (
    <Section title="Connection">
      {!c ? (
        <p className="py-3 text-sm text-dimmer">Not in this server’s config.</p>
      ) : (
        <>
          <Field label="ssh">{entry.self && !c.ssh ? <span className="text-dimmer">this machine</span> : mono(c.ssh)}</Field>
          {c.editorSsh ? <Field label="Editor ssh" hint="What “Open in editor” links use">{mono(c.editorSsh)}</Field> : null}
          <Field label="Web URL">{mono(c.web, 'none (ssh only)')}</Field>
          {c.webProxy ? <Field label="Through proxy">{mono(c.webProxy)}</Field> : null}
          {c.webConnect ? <Field label="Dials" hint="Instead of the URL’s own name">{mono(c.webConnect)}</Field> : null}
          {entry.self ? null : (
            <Field label="Token" hint="What its web server asks for">
              {c.token ? (
                <span className="inline-flex items-center gap-1.5">
                  <LockIcon className="size-3.5" />
                  {c.token.source === 'keychain' ? <>set · Keychain {mono(c.token.service)}</> : <>set · file {mono(c.token.file)}</>}
                </span>
              ) : (
                <span className="text-dimmer">none</span>
              )}
            </Field>
          )}
          {c.fleetBin ? <Field label="fleet binary">{mono(c.fleetBin)}</Field> : null}
          <p className="py-2 text-xs text-dimmer">
            From this server’s config (<span className="font-mono">hosts.{entry.name}</span>); change it with <span className="font-mono">fleet config set</span>.
          </p>
        </>
      )}
    </Section>
  )
}

type Result = { host: string; ok: boolean; message: string }

const CORE_ROLES: string[] = ['grouping', 'inbox', 'slack']

/**
 * Hosts → Roles: which host does grouping, the Inbox, each bridge, Focus and the default host, as
 * this server's config says. A movable role (the server's `editable`) has a picker: Save checks
 * the move on every own reachable host (a dry run), then writes it to each, carrying the Inbox's
 * settings to the new Inbox host; each applies it when its web server restarts, which the
 * results offer. The others are read-only, with why. A host whose own config says otherwise is
 * flagged.
 */
function RolesEditor({ view, infos, onSaved }: { view: HostsResponse | null; infos: Record<string, InfoLoad>; onSaved: () => void }) {
  const { fleet } = useFleet()
  const { data: inboxData } = useInbox()
  const [draft, setDraft] = useState<Record<string, string>>({})
  const [saving, setSaving] = useState(false)
  const [results, setResults] = useState<Result[] | null>(null)
  const [restartable, setRestartable] = useState<string[]>([])
  const [restarting, setRestarting] = useState(false)
  const targets = useMemo(() => roleTargets(view, fleet?.hosts ?? []), [view, fleet])
  const disagreements = useMemo(() => roleDisagreements(view?.roles, infos, targets.all), [view, infos, targets])
  if (!view) return null

  const names = view.hosts.map((h) => h.name)
  const changed = Object.entries(draft).filter(([role, v]) => (v || null) !== (view.roles[role as keyof typeof view.roles] ?? null))

  const save = async () => {
    setSaving(true)
    setResults(null)
    setRestartable([])
    const roles = Object.fromEntries(changed.map(([role, v]) => [role, v || null]))
    const inbox = 'inbox' in roles && roles.inbox ? carriedInbox(inboxData?.enabled ? inboxData.settings : undefined) : undefined
    try {
      // 1. every own reachable host must accept it — else nothing is written anywhere.
      const checks = await Promise.all(
        targets.reachable.map(async (h) => {
          try {
            await api.saveHostRoles(h, { roles, inbox, dryRun: true })
            return null
          } catch (err) {
            return `${h}: ${why(err)}`
          }
        }),
      )
      const refused = checks.filter(Boolean)
      if (refused.length) {
        toast.error('Not saved', { description: `${refused.join('\n')}\nNo host was changed.` })
        return
      }
      // 2. the same move on each of them.
      const out: Result[] = await Promise.all(
        targets.all.map(async (h): Promise<Result> => {
          if (!targets.reachable.includes(h)) return { host: h, ok: false, message: 'skipped — unreachable; set it there by hand or save again once it answers' }
          try {
            const r = await api.saveHostRoles(h, { roles, inbox })
            return { host: h, ok: true, message: r.restart ? 'saved — applies when its web server restarts' : 'saved — restart its web server by hand to apply' }
          } catch (err) {
            return { host: h, ok: false, message: why(err) }
          }
        }),
      )
      setResults(out)
      setRestartable(out.filter((r) => r.ok).map((r) => r.host).filter((h) => infos[h]?.state !== 'ok' || (infos[h] as { info: { restart: boolean } }).info.restart))
      setDraft({})
      onSaved()
      const failed = out.filter((r) => !r.ok)
      if (!failed.length) toast.success('Roles saved', { description: `On ${out.map((r) => r.host).join(' and ')}; restart their web servers to apply.` })
      else toast.warning('Saved on some hosts only', { description: failed.map((r) => `${r.host}: ${r.message}`).join('\n') })
    } finally {
      setSaving(false)
    }
  }

  const restartAll = async () => {
    setRestarting(true)
    // This server last: the page loses it for a moment.
    const order = [...restartable.filter((h) => h !== view.self), ...restartable.filter((h) => h === view.self)]
    const failed: string[] = []
    for (const h of order) {
      try {
        await api.restartHostWeb(h)
      } catch (err) {
        failed.push(`${h}: ${why(err)}`)
      }
    }
    setRestarting(false)
    setRestartable([])
    if (failed.length) toast.error('Some did not restart', { description: failed.join('\n') })
    else toast.success('Restarting', { description: `${order.join(', ')} — they answer again in a few seconds.` })
  }

  const select = 'h-8 min-w-0 max-w-[11rem] rounded-md border bg-card px-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/50'
  return (
    <Section title="Roles">
      <p className="py-2 text-xs text-dimmer">
        Which host does what for the whole fleet, as {view.self}’s config says. A move is written to every one of your hosts (shared sheds keep their own config) and applies when each web server restarts.
      </p>
      {ROLE_LABELS.map(([role, label]) => {
        const current = view.roles[role] as string | null
        const editable = role in view.editable
        // A read-only role nobody has (an unused bridge) is left out; grouping, Inbox and Slack always show.
        if (!editable && !current && !CORE_ROLES.includes(role)) return null
        const value = draft[role] ?? current ?? ''
        const off = disagreements.filter((d) => d.role === role)
        return (
          <div key={role} className="space-y-1 py-2.5" data-role-row={role}>
            <div className="flex min-h-8 items-center justify-between gap-3">
              <label htmlFor={`role-${role}`} className="text-sm">
                {label}
              </label>
              {editable ? (
                <select id={`role-${role}`} value={value} disabled={saving} onChange={(e) => setDraft((d) => ({ ...d, [role]: e.target.value }))} className={select}>
                  <option value="">Not set</option>
                  {[...new Set([...names, ...(value ? [value] : [])])].map((h) => (
                    <option key={h} value={h}>
                      {h}
                    </option>
                  ))}
                </select>
              ) : (
                <span id={`role-${role}`} className="inline-flex items-center gap-1.5 text-sm text-muted-foreground">
                  {current ?? <span className="text-dimmer">not set</span>}
                  <LockIcon aria-label="read-only" className="size-3.5 text-dimmer" />
                </span>
              )}
            </div>
            {editable && role === 'inbox' ? (
              <p className="text-xs text-dimmer">Its schedule, models and rules move with it; dismissed items and usage history stay on the old host. The new host needs a token for a source.</p>
            ) : !editable && view.locked[role] ? (
              <p className="text-xs text-dimmer">{view.locked[role]}</p>
            ) : null}
            {off.map((d) => (
              <p key={d.host} role="status" className="flex items-start gap-1.5 text-xs text-status-waiting">
                <CircleAlertIcon className="mt-px size-3.5 shrink-0" />
                <span>
                  {d.host}’s own config says {d.says ?? 'not set'}.
                </span>
              </p>
            ))}
          </div>
        )
      })}
      {view.roles.operator.length ? (
        <div className="flex min-h-11 items-center justify-between gap-3 py-2">
          <span className="text-sm">Voice operator</span>
          <span className="inline-flex items-center gap-1.5 text-sm text-muted-foreground">
            {view.roles.operator.join(' → ')}
            <LockIcon aria-label="read-only" className="size-3.5 text-dimmer" />
          </span>
        </div>
      ) : null}
      {Object.keys(view.editable).length ? (
        <div className="flex flex-wrap items-center gap-2 py-3">
          <span className="flex-1" />
          {changed.length ? <span className="text-xs text-status-waiting">Unsaved changes</span> : null}
          <Button variant="ghost" size="sm" disabled={!changed.length || saving} onClick={() => setDraft({})}>
            Revert
          </Button>
          <Button size="sm" disabled={!changed.length || saving || !targets.reachable.length} onClick={() => void save()}>
            {saving ? <Loader2Icon className="animate-spin" /> : null}
            Save{targets.reachable.length > 1 ? ` to ${targets.reachable.length} hosts` : ''}
          </Button>
        </div>
      ) : null}
      {results ? (
        <div className="space-y-2 py-2">
          <ul aria-label="Save results" className="space-y-1 text-xs">
            {results.map((r) => (
              <li key={r.host} className={cn('flex items-start gap-1.5', r.ok ? 'text-muted-foreground' : 'text-destructive')}>
                {r.ok ? <CheckIcon className="mt-px size-3.5 shrink-0 text-status-idle" /> : <CircleAlertIcon className="mt-px size-3.5 shrink-0" />}
                <span className="min-w-0">
                  <span className="font-medium">{r.host}</span> {r.message}
                </span>
              </li>
            ))}
          </ul>
          {restartable.length ? (
            <Button variant="outline" size="sm" disabled={restarting} onClick={() => void restartAll()}>
              {restarting ? <Loader2Icon className="animate-spin" /> : <RotateCwIcon />}
              Restart {restartable.length === 1 ? `${restartable[0]}’s web server` : `${restartable.length} web servers`}
            </Button>
          ) : null}
        </div>
      ) : null}
    </Section>
  )
}
