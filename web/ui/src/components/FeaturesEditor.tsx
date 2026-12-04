import { useEffect, useState } from 'react'

import { api } from '@/api/client'
import type { Feature, FeatureId, FeatureSetting, FeaturesResponse } from '@/api/types'
import { BetaBadge } from '@/components/ModuleNav'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { useSettings } from '@/hooks/useSettings'
import { cn } from '@/lib/utils'

/** Where a feature stands, in a word and a colour. */
function featureState(f: Feature, saved: boolean | undefined): { text: string; tone: 'on' | 'warn' | 'off' } {
  if (saved !== undefined && saved !== f.enabled) return { text: saved ? 'On after a restart' : 'Off after a restart', tone: 'warn' }
  if (!f.enabled) return { text: 'Off', tone: 'off' }
  if (!f.ready) return { text: 'Needs setup', tone: 'warn' }
  return { text: 'On', tone: 'on' }
}

/**
 * Settings → Features: the optional parts of Fleet on this server (lib/features.mjs) — what each
 * is for, its switch, what it still needs and, while it is on, its settings (brain folder, focus
 * commands, inbox host…). Switches and settings are written to this server's config and apply
 * when the server restarts, which it offers to do.
 */
export function FeaturesEditor() {
  const [data, setData] = useState<FeaturesResponse | null>(null)
  const [error, setError] = useState<string | null>(null)
  // Switches flipped in this visit: the config's new value (the server still runs the old one).
  const [saved, setSaved] = useState<Partial<Record<FeatureId, boolean>>>({})
  const [busy, setBusy] = useState<FeatureId | null>(null)
  // Features whose settings were saved in this visit (they apply after a restart).
  const [configured, setConfigured] = useState<Set<FeatureId>>(() => new Set())
  const [restarting, setRestarting] = useState(false)

  useEffect(() => {
    const controller = new AbortController()
    api
      .features({ signal: controller.signal })
      .then(setData)
      .catch((err) => {
        if (!controller.signal.aborted) setError((err as Error)?.message || 'could not load the features')
      })
    return () => controller.abort()
  }, [])

  const flip = async (f: Feature, on: boolean) => {
    setBusy(f.id)
    setError(null)
    try {
      await api.setFeature(f.id, on)
      setSaved((s) => ({ ...s, [f.id]: on }))
    } catch (err) {
      setError((err as Error)?.message || 'could not save')
    } finally {
      setBusy(null)
    }
  }

  // Restart this server, wait until it answers again, then reload: the app picks the features up.
  const restart = async () => {
    if (!data) return
    setRestarting(true)
    setError(null)
    try {
      await api.restartHostWeb(data.host)
      const until = Date.now() + 60_000
      await new Promise((r) => setTimeout(r, 1500))
      while (Date.now() < until) {
        try {
          await api.features()
          window.location.reload()
          return
        } catch {
          await new Promise((r) => setTimeout(r, 1000))
        }
      }
      setError('the server did not come back within a minute — reload the page')
    } catch (err) {
      setError((err as Error)?.message || 'could not restart')
    }
    setRestarting(false)
  }

  if (error && !data) return <p className="py-3 text-sm text-destructive">{error}</p>
  if (!data) return <p className="py-3 text-sm text-dimmer">Loading…</p>
  const pending = configured.size > 0 || data.features.some((f) => saved[f.id] !== undefined && saved[f.id] !== f.enabled)

  return (
    <div className="flex flex-col gap-3 py-2">
      <p className="text-xs text-dimmer">
        Optional parts of Fleet on <span className="font-medium text-muted-foreground">{data.host}</span>. Each runs when it is switched on and has what it
        needs.
      </p>
      {pending ? (
        <div className="flex items-center gap-3 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm">
          <span className="min-w-0 flex-1">Saved. The server reads features when it starts.</span>
          {data.restart ? (
            <Button size="sm" onClick={() => void restart()} disabled={restarting}>
              {restarting ? 'Restarting…' : 'Restart now'}
            </Button>
          ) : (
            <span className="text-xs text-dimmer">Restart it to apply.</span>
          )}
        </div>
      ) : null}
      {error ? <p className="text-sm text-destructive">{error}</p> : null}
      {data.features.map((f) => (
        <FeatureCard
          key={f.id}
          feature={f}
          saved={saved[f.id]}
          busy={busy === f.id}
          onFlip={(on) => void flip(f, on)}
          onConfigured={() => setConfigured((c) => new Set(c).add(f.id))}
        />
      ))}
    </div>
  )
}

function FeatureCard({
  feature: f,
  saved,
  busy,
  onFlip,
  onConfigured,
}: {
  feature: Feature
  saved: boolean | undefined
  busy: boolean
  onFlip: (on: boolean) => void
  onConfigured: () => void
}) {
  const on = saved ?? f.enabled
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
            <span
              className={cn(
                'text-[0.6875rem]',
                state.tone === 'on' && 'text-emerald-600 dark:text-emerald-400',
                state.tone === 'warn' && 'text-amber-600 dark:text-amber-400',
                state.tone === 'off' && 'text-dimmer',
              )}
            >
              {state.text}
            </span>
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
      {on && f.settings?.length ? <FeatureSettingsForm feature={f} onSaved={onConfigured} /> : null}
    </div>
  )
}

const show = (v: FeatureSetting['value']) => (v == null ? '' : String(v))

/** A feature's settings (config keys), shown while it is switched on; Save writes what changed. */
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
      className="mt-3 flex flex-col gap-2.5 border-t pt-3"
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
            {s.kind === 'host' ? (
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
