import { useState, type ReactNode } from 'react'

import { api } from '@/api/client'
import type { Feature, FeatureId, FeatureSetting } from '@/api/types'
import { BetaBadge } from '@/components/ModuleNav'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { useFeatures } from '@/hooks/useFeatures'
import { useSettings } from '@/hooks/useSettings'
import { featureState, switchedOn } from '@/lib/settingsNav'
import { ROLE_SETTING_KEYS } from '@/lib/hostsSettings'
import { cn } from '@/lib/utils'

const toneCls = {
  on: 'text-emerald-600 dark:text-emerald-400',
  warn: 'text-amber-600 dark:text-amber-400',
  off: 'text-dimmer',
} as const

/** A feature's state at a glance in Settings' nav: a dot (filled when on), and the word for screen readers and on hover. */
export function FeatureStateDot({ feature, saved, className }: { feature: Pick<Feature, 'enabled' | 'ready'>; saved?: boolean; className?: string }) {
  const state = featureState(feature, saved)
  return (
    <span title={state.text} data-state={state.tone} className={cn('inline-flex shrink-0 items-center', className)}>
      <span
        aria-hidden
        className={cn(
          'size-2 rounded-full',
          state.tone === 'on' && 'bg-emerald-500',
          state.tone === 'warn' && 'bg-amber-500',
          state.tone === 'off' && 'border border-dimmer/70',
        )}
      />
      <span className="sr-only">{state.text}</span>
    </span>
  )
}

/**
 * Settings → <feature>: the feature's switch on top (with its state, summary and what it needs),
 * then its configuration: its config keys (lib/features.mjs `settings`) and `children`, the
 * feature's own editor (Inbox's schedule, the lanes…). While the switch is off the configuration
 * stays in place, dimmed and inert. Switches and settings are written to this server's config and
 * apply when it restarts, which the page offers.
 */
export function FeaturePage({ id, children }: { id: FeatureId; children?: ReactNode }) {
  const store = useFeatures()
  if (!store) return null
  const { data, error } = store
  if (error && !data) return <p className="py-3 text-sm text-destructive">{error}</p>
  if (!data) return <p className="py-3 text-sm text-dimmer">Loading…</p>
  const f = data.features.find((x) => x.id === id)
  if (!f) return <p className="py-3 text-sm text-dimmer">This server has no such feature.</p>
  const saved = store.saved[f.id]
  const on = switchedOn(f, saved)
  const hasConfig = Boolean(f.settings?.length) || children != null
  return (
    <div className="flex flex-col gap-3 py-3" data-feature-page={f.id}>
      <FeatureCard feature={f} saved={saved} busy={store.busy === f.id} host={data.host} onFlip={(v) => void store.flip(f, v)} />
      {store.pending ? (
        <div className="flex items-center gap-3 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm">
          <span className="min-w-0 flex-1">Saved. The server reads features when it starts.</span>
          {data.restart ? (
            <Button size="sm" onClick={() => void store.restart()} disabled={store.restarting}>
              {store.restarting ? 'Restarting…' : 'Restart now'}
            </Button>
          ) : (
            <span className="text-xs text-dimmer">Restart it to apply.</span>
          )}
        </div>
      ) : null}
      {error ? <p className="text-sm text-destructive">{error}</p> : null}
      {hasConfig ? (
        <>
          {!on ? <p className="text-xs text-dimmer">{f.label} is off. Switch it on to change its settings.</p> : null}
          <div data-feature-config aria-disabled={!on || undefined} inert={!on} className={cn('transition-opacity', !on && 'opacity-50 select-none')}>
            {f.settings?.length ? <FeatureSettingsForm key={f.id} feature={f} onSaved={() => store.configured(f.id)} /> : null}
            {children}
          </div>
        </>
      ) : null}
    </div>
  )
}

function FeatureCard({ feature: f, saved, busy, host, onFlip }: { feature: Feature; saved: boolean | undefined; busy: boolean; host: string; onFlip: (on: boolean) => void }) {
  const on = switchedOn(f, saved)
  const state = featureState(f, saved)
  // Running (switched on here): what it still lacks; otherwise what it takes.
  const running = on && f.enabled
  const needs = running ? f.missing : f.requires
  return (
    <div className="rounded-xl border bg-card p-3" data-feature={f.id}>
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium">{f.label}</span>
            {f.beta ? <BetaBadge /> : null}
            <span className={cn('text-[0.6875rem]', toneCls[state.tone])}>{state.text}</span>
          </div>
          <p className="mt-1 text-xs text-muted-foreground">{f.summary}</p>
        </div>
        <Switch checked={on} disabled={busy} onCheckedChange={onFlip} aria-label={`${f.label}: ${on ? 'on' : 'off'}`} />
      </div>
      {needs.length ? (
        <div className="mt-2 text-xs text-dimmer">
          <span className="font-medium">{running ? 'Still needs' : 'Needs'}:</span>
          <ul className="mt-0.5 list-disc pl-4">
            {needs.map((n) => (
              <li key={n} className="font-mono text-[0.6875rem] break-words">
                {n}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {f.whenOff?.length ? (
        <div className="mt-2 text-xs text-dimmer" data-feature-off>
          <span className="font-medium">When it is off:</span>
          <ul className="mt-0.5 list-disc pl-4">
            {f.whenOff.map((line) => (
              <li key={line} className="break-words">
                {line}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <p className="mt-2 text-[0.6875rem] text-dimmer">
        On <span className="font-medium text-muted-foreground">{host}</span>; it runs when it is switched on and has what it needs.
      </p>
    </div>
  )
}

const show = (v: FeatureSetting['value']) => (v == null ? '' : String(v))

/** A feature's settings (config keys), under its switch; Save writes what changed. */
function FeatureSettingsForm({ feature: f, onSaved }: { feature: Feature; onSaved: () => void }) {
  const { hosts } = useSettings()
  const [stored, setStored] = useState<FeatureSetting[]>(f.settings ?? [])
  const [draft, setDraft] = useState<Record<string, string>>(() => Object.fromEntries(stored.map((s) => [s.key, show(s.value)])))
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState(false)
  const changed = stored.filter((s) => (draft[s.key] ?? '').trim() !== show(s.value))

  const save = async () => {
    setSaving(true)
    setError(null)
    try {
      const values = Object.fromEntries(changed.map((s) => [s.key, (draft[s.key] ?? '').trim() || null]))
      const r = await api.setFeatureSettings(f.id, values)
      setStored(r.settings)
      setDraft(Object.fromEntries(r.settings.map((s) => [s.key, show(s.value)])))
      setDone(true)
      onSaved()
    } catch (err) {
      setError((err as Error)?.message || 'could not save')
    } finally {
      setSaving(false)
    }
  }

  return (
    <form
      className="flex flex-col gap-2.5 rounded-xl border bg-card p-3"
      onSubmit={(e) => {
        e.preventDefault()
        if (changed.length) void save()
      }}
    >
      {stored.map((s) => {
        const id = `feature-${f.id}-${s.key}`
        const value = draft[s.key] ?? ''
        const set = (v: string) => {
          setDone(false)
          setDraft((d) => ({ ...d, [s.key]: v }))
        }
        return (
          <div key={s.key} className="flex flex-col gap-1">
            <label htmlFor={id} className="text-xs font-medium text-muted-foreground">
              {s.label} <span className="font-mono text-[0.625rem] font-normal text-dimmer">{s.key}</span>
            </label>
            {ROLE_SETTING_KEYS.includes(s.key) ? (
              <p id={id} className="text-sm">
                {value || <span className="text-dimmer">Not set</span>}{' '}
                <a href="#/settings/hosts" className="text-xs text-primary hover:underline">
                  Change in Hosts → Roles
                </a>
              </p>
            ) : s.kind === 'host' ? (
              <select
                id={id}
                value={value}
                onChange={(e) => set(e.target.value)}
                className="h-8 rounded-md border bg-transparent px-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
              >
                <option value="">Not set</option>
                {[...new Set([...hosts, ...(value ? [value] : [])])].map((h) => (
                  <option key={h} value={h}>
                    {h}
                  </option>
                ))}
              </select>
            ) : (
              <Input
                id={id}
                value={value}
                inputMode={s.kind === 'number' ? 'numeric' : undefined}
                placeholder={s.placeholder}
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
                onChange={(e) => set(e.target.value)}
                className={cn('h-8 placeholder:text-dimmer/70', (s.kind === 'command' || s.kind === 'path') && 'font-mono md:text-xs')}
              />
            )}
            {s.hint ? <p className="text-[0.6875rem] text-dimmer">{s.hint}</p> : null}
          </div>
        )
      })}
      <div className="flex items-center gap-3">
        <Button type="submit" size="sm" variant="secondary" disabled={!changed.length || saving}>
          {saving ? 'Saving…' : 'Save'}
        </Button>
        {error ? <span className="text-xs text-destructive">{error}</span> : done && !changed.length ? <span className="text-xs text-dimmer">Saved</span> : null}
      </div>
    </form>
  )
}

/** A screen of a feature switched off on this server: what to do instead of an empty or failing screen. */
export function FeatureOffNotice({ id, label, className }: { id: FeatureId; label: string; className?: string }) {
  return (
    <p className={cn('rounded-xl border border-status-waiting/40 p-3 text-sm text-muted-foreground', className)} data-feature-off-notice={id}>
      {label} is switched off on this server (<span className="font-mono">web.features.{id}</span>). Turn it on in{' '}
      <a href={`#/settings/${id}`} className="text-primary hover:underline">
        Settings → {label}
      </a>
      .
    </p>
  )
}
