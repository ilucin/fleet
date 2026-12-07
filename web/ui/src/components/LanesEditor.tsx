import { useCallback, useEffect, useMemo, useState } from 'react'
import { ArrowDownIcon, ArrowUpIcon, CircleAlertIcon, Loader2Icon, PlusIcon, StarIcon, Trash2Icon, XIcon } from 'lucide-react'
import { toast } from 'sonner'

import { ApiError, api } from '@/api/client'
import type { LanesSettings } from '@/api/types'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { useGroups } from '@/hooks/useGroups'
import {
  LANE_LIMITS,
  PR_CHOICES,
  RULE_FIELDS,
  RULE_FIELD_LABELS,
  draftErrors,
  draftFromLanes,
  emptyLane,
  emptyRule,
  errorsUnder,
  lanesFromDraft,
  moveItem,
  removeLane,
  sameLanes,
  serverErrors,
  setDefault,
  type LaneDraft,
  type RuleDraft,
  type RuleField,
} from '@/lib/lanes'
import { cn } from '@/lib/utils'

const selectCls = 'h-8 rounded-md border border-input bg-transparent px-2 text-[0.8125rem] outline-none focus-visible:ring-2 focus-visible:ring-ring/50 dark:bg-input/30'

/**
 * Settings → Lanes: `grouping.lanes` in the grouping host's config (one list for the fleet, read
 * by the grouping pass there). Lanes in order, each with its label, a description for the model,
 * the default marker and its rules. Saving places every session not pinned again.
 */
export function LanesEditor() {
  const groups = useGroups(false)
  const [data, setData] = useState<LanesSettings | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [draft, setDraft] = useState<LaneDraft[]>([])
  const [toDefaults, setToDefaults] = useState(false)
  const [saving, setSaving] = useState(false)
  const [errors, setErrors] = useState<Record<string, string>>({})

  const take = useCallback((d: LanesSettings) => {
    setData(d)
    setDraft(draftFromLanes(d.lanes))
    setToDefaults(false)
    setErrors({})
  }, [])

  const load = useCallback(async () => {
    try {
      const d = await api.lanes()
      setLoadError(null)
      take(d)
    } catch (err) {
      setLoadError(err instanceof ApiError && err.status === 404 ? 'This server has no lanes settings — update fleet.' : (err as Error)?.message || 'request failed')
    }
  }, [take])
  useEffect(() => {
    const t = setTimeout(() => void load(), 0)
    return () => clearTimeout(t)
  }, [load])

  const edit = (fn: (d: LaneDraft[]) => LaneDraft[]) => {
    setDraft(fn)
    setToDefaults(false)
    setErrors({})
  }
  const updateLane = (key: string, fn: (l: LaneDraft) => LaneDraft) => edit((d) => d.map((l) => (l.key === key ? fn(l) : l)))
  const updateRule = (lane: string, rule: string, fn: (r: RuleDraft) => RuleDraft | null) =>
    updateLane(lane, (l) => ({ ...l, rules: l.rules.flatMap((r) => (r.key === rule ? (fn(r) ?? []) : [r])) }))

  const out = useMemo(() => lanesFromDraft(draft), [draft])
  const local = useMemo(() => draftErrors(draft), [draft])
  const shown = { ...local, ...errors }
  const dirty = !!data && (toDefaults ? data.configured : !sameLanes(out, data.lanes))

  const save = async () => {
    setSaving(true)
    try {
      const d = await api.setLanes(toDefaults ? null : out)
      take(d)
      groups.refresh()
      toast.success(d.lanes.length ? 'Lanes saved' : 'Lanes turned off', { description: `On ${d.host}; sessions not pinned are placed again now` })
    } catch (err) {
      const byPath = err instanceof ApiError ? serverErrors(err.data) : {}
      setErrors(Object.keys(byPath).length ? byPath : { lanes: (err as Error)?.message || 'request failed' })
    } finally {
      setSaving(false)
    }
  }

  const useDefaults = () => {
    if (!data) return
    setDraft(draftFromLanes(data.defaults))
    setToDefaults(true)
    setErrors({})
  }

  if (loadError)
    return (
      <div className="space-y-2 py-3">
        <p role="status" className="flex items-start gap-1.5 text-sm text-status-waiting">
          <CircleAlertIcon className="mt-0.5 size-4 shrink-0" />
          <span>{loadError}</span>
        </p>
        <Button variant="outline" size="sm" onClick={() => void load()}>
          Retry
        </Button>
      </div>
    )
  if (!data)
    return (
      <p className="flex items-center gap-2 py-4 text-sm text-dimmer">
        <Loader2Icon className="size-4 animate-spin" /> Loading…
      </p>
    )

  const listErrors = [shown.lanes].filter(Boolean)
  return (
    <div className="space-y-3 py-3">
      <p className="text-xs text-dimmer">
        Every session is in exactly one lane: pinned there, else the first lane whose rules match, else the one the model picks from the
        descriptions, else the default. Saved in <span className="font-medium text-muted-foreground">{data.host}</span>’s config (it runs the grouping).
        A save places every session that is not pinned again; pins on a lane you remove are dropped. No lanes turns them off.
      </p>
      {!data.configured && !toDefaults ? <p className="text-xs text-dimmer">These are the default lanes: nothing is configured yet.</p> : null}
      {data.warnings.map((w) => (
        <p key={w} role="status" className="flex items-start gap-1.5 text-xs text-status-waiting">
          <CircleAlertIcon className="mt-px size-3.5 shrink-0" />
          <span>Left out by the grouping pass: {w}</span>
        </p>
      ))}

      {draft.length === 0 ? <p className="py-2 text-sm text-dimmer">No lanes: lanes are off.</p> : null}
      <ol className="space-y-2">
        {draft.map((l, i) => (
          <LaneCard
            key={l.key}
            lane={l}
            index={i}
            count={draft.length}
            id={out[i]?.id ?? ''}
            errors={shown}
            onLane={(fn) => updateLane(l.key, fn)}
            onRule={(rule, fn) => updateRule(l.key, rule, fn)}
            onDefault={() => edit((d) => setDefault(d, l.key))}
            onMove={(dir) => edit((d) => moveItem(d, i, dir))}
            onRemove={() => edit((d) => removeLane(d, l.key))}
          />
        ))}
      </ol>
      {listErrors.map((m) => (
        <p key={m} className="text-xs text-destructive">
          {m}
        </p>
      ))}

      <div className="flex flex-wrap items-center gap-2 pt-1">
        <Button variant="outline" size="sm" disabled={draft.length >= LANE_LIMITS.maxLanes} onClick={() => edit((d) => [...d, emptyLane(d.length === 0)])}>
          <PlusIcon /> Add lane
        </Button>
        {!toDefaults && (data.configured || dirty) ? (
          <Button variant="ghost" size="sm" disabled={saving} onClick={useDefaults}>
            Use the defaults
          </Button>
        ) : null}
        <span className="flex-1" />
        {dirty ? <span className="text-xs text-status-waiting">{toDefaults ? 'Saving goes back to the defaults' : 'Unsaved changes'}</span> : null}
        <Button variant="ghost" size="sm" disabled={!dirty || saving} onClick={() => take(data)}>
          Revert
        </Button>
        <Button size="sm" disabled={!dirty || saving || Object.keys(local).length > 0} onClick={() => void save()}>
          {saving ? <Loader2Icon className="animate-spin" /> : null}
          Save
        </Button>
      </div>
    </div>
  )
}

function FieldError({ id, message }: { id: string; message?: string }) {
  return message ? (
    <p id={id} className="pt-1 text-xs text-destructive">
      {message}
    </p>
  ) : null
}

function LaneCard({
  lane: l,
  index: i,
  count,
  id,
  errors,
  onLane,
  onRule,
  onDefault,
  onMove,
  onRemove,
}: {
  lane: LaneDraft
  index: number
  count: number
  id: string
  errors: Record<string, string>
  onLane: (fn: (l: LaneDraft) => LaneDraft) => void
  onRule: (rule: string, fn: (r: RuleDraft) => RuleDraft | null) => void
  onDefault: () => void
  onMove: (dir: -1 | 1) => void
  onRemove: () => void
}) {
  const at = `lanes[${i}]`
  const name = l.label.trim() || `lane ${i + 1}`
  const labelErr = errors[`${at}.label`] ?? errors[`${at}.id`]
  const descErr = errors[`${at}.description`]
  const laneErrs = [errors[at], errors[`${at}.default`], errors[`${at}.rules`]].filter(Boolean)
  const base = `lane-${l.key}`
  return (
    <li role="group" aria-label={name} className="space-y-2 rounded-xl border bg-card p-3">
      <div className="flex items-start gap-2">
        <Button
          variant="ghost"
          size="icon"
          aria-label={l.isDefault ? `${name} is the default lane` : `Make ${name} the default lane`}
          aria-pressed={l.isDefault}
          title={l.isDefault ? 'Default lane: where a session goes that nothing else places' : 'Make this the default lane'}
          onClick={onDefault}
          className={cn('size-8 shrink-0', l.isDefault ? 'text-status-waiting' : 'text-dimmer')}
        >
          <StarIcon className={cn(l.isDefault && 'fill-current')} />
        </Button>
        <div className="min-w-0 flex-1">
          <label htmlFor={`${base}-label`} className="sr-only">
            Label
          </label>
          <Input
            id={`${base}-label`}
            value={l.label}
            placeholder="Label, e.g. Reviewing"
            maxLength={LANE_LIMITS.maxLabel + 10}
            aria-invalid={labelErr ? true : undefined}
            aria-describedby={labelErr ? `${base}-label-err` : undefined}
            onChange={(e) => onLane((x) => ({ ...x, label: e.target.value }))}
            className="h-8 font-medium"
          />
          <FieldError id={`${base}-label-err`} message={labelErr} />
          <div className="pt-1 text-[0.6875rem] text-dimmer">
            {l.isDefault ? 'Default · ' : ''}id <code className="font-mono">{id || '—'}</code>
            {l.id ? '' : ' (new)'}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          <Button variant="ghost" size="icon" aria-label={`Move ${name} up`} title="Move up" disabled={i === 0} onClick={() => onMove(-1)} className="size-8">
            <ArrowUpIcon />
          </Button>
          <Button variant="ghost" size="icon" aria-label={`Move ${name} down`} title="Move down" disabled={i === count - 1} onClick={() => onMove(1)} className="size-8">
            <ArrowDownIcon />
          </Button>
          <Button variant="ghost" size="icon" aria-label={`Remove ${name}`} title="Remove" onClick={onRemove} className="size-8 text-muted-foreground hover:text-destructive">
            <Trash2Icon />
          </Button>
        </div>
      </div>

      <div>
        <label htmlFor={`${base}-desc`} className="block pb-1 text-xs text-muted-foreground">
          Description <span className="text-dimmer">— tells the model what belongs here</span>
        </label>
        <Textarea
          id={`${base}-desc`}
          value={l.description}
          placeholder="e.g. Reviewing or testing someone else’s pull request"
          aria-invalid={descErr ? true : undefined}
          onChange={(e) => onLane((x) => ({ ...x, description: e.target.value }))}
          className="min-h-16 text-[0.8125rem]"
        />
        <div className={cn('pt-0.5 text-right text-[0.6875rem] tabular-nums', l.description.trim().length > LANE_LIMITS.maxDescription ? 'text-destructive' : 'text-dimmer')}>
          {l.description.trim().length}/{LANE_LIMITS.maxDescription}
        </div>
        <FieldError id={`${base}-desc-err`} message={descErr} />
      </div>

      <div className="space-y-1.5">
        <div className="text-xs text-muted-foreground">
          Rules <span className="text-dimmer">— a session goes here when any rule matches (every condition of it)</span>
        </div>
        {l.rules.map((r, j) => (
          <RuleRow key={r.key} rule={r} at={`${at}.rules[${j}]`} lane={name} errors={errors} onChange={(fn) => onRule(r.key, fn)} />
        ))}
        <Button variant="ghost" size="sm" onClick={() => onLane((x) => ({ ...x, rules: [...x.rules, emptyRule()] }))} className="h-7 px-2 text-xs">
          <PlusIcon /> Add rule
        </Button>
      </div>
      {laneErrs.map((m) => (
        <p key={m} className="text-xs text-destructive">
          {m}
        </p>
      ))}
    </li>
  )
}

function RuleRow({
  rule: r,
  at,
  lane,
  errors,
  onChange,
}: {
  rule: RuleDraft
  at: string
  lane: string
  errors: Record<string, string>
  onChange: (fn: (r: RuleDraft) => RuleDraft | null) => void
}) {
  const used = new Set(r.conds.map((c) => c.field))
  const free = RULE_FIELDS.filter((f) => !used.has(f))
  const setCond = (k: number, field: RuleField, value: string) => onChange((x) => ({ ...x, conds: x.conds.map((c, n) => (n === k ? { field, value } : c)) }))
  const msgs = errorsUnder(errors, at)
  return (
    <div role="group" aria-label={`Rule of ${lane}`} className="space-y-1 rounded-lg bg-muted/40 p-2">
      {r.conds.map((c, k) => (
        <div key={c.field} className="flex flex-wrap items-center gap-1.5">
          {k > 0 ? <span className="w-7 text-[0.6875rem] text-dimmer">and</span> : null}
          <select
            aria-label="Condition"
            value={c.field}
            onChange={(e) => {
              const f = e.target.value as RuleField
              setCond(k, f, f === 'pr' ? 'others' : c.field === 'pr' ? '' : c.value)
            }}
            className={selectCls}
          >
            {RULE_FIELDS.filter((f) => f === c.field || !used.has(f)).map((f) => (
              <option key={f} value={f}>
                {RULE_FIELD_LABELS[f]}
              </option>
            ))}
          </select>
          {c.field === 'pr' ? (
            <select aria-label="Pull request by" value={c.value} onChange={(e) => setCond(k, 'pr', e.target.value)} className={selectCls}>
              {PR_CHOICES.map((p) => (
                <option key={p.value} value={p.value}>
                  {p.label}
                </option>
              ))}
              {PR_CHOICES.some((p) => p.value === c.value) ? null : <option value={c.value}>{c.value}</option>}
            </select>
          ) : (
            <Input
              aria-label={RULE_FIELD_LABELS[c.field]}
              value={c.value}
              placeholder={c.field === 'cwd' ? '/Code/project' : c.field === 'host' ? 'host name' : 'text'}
              spellCheck={false}
              autoCapitalize="off"
              onChange={(e) => setCond(k, c.field, e.target.value)}
              className="h-8 min-w-0 flex-1 font-mono text-[0.8125rem]"
            />
          )}
          <Button
            variant="ghost"
            size="icon"
            aria-label={r.conds.length > 1 ? 'Remove condition' : 'Remove rule'}
            title={r.conds.length > 1 ? 'Remove condition' : 'Remove rule'}
            onClick={() => onChange((x) => (x.conds.length > 1 ? { ...x, conds: x.conds.filter((_, n) => n !== k) } : null))}
            className="size-7 text-muted-foreground hover:text-destructive"
          >
            <XIcon />
          </Button>
        </div>
      ))}
      <div className="flex items-center gap-1">
        {free.length ? (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => onChange((x) => ({ ...x, conds: [...x.conds, { field: free[0], value: free[0] === 'pr' ? 'others' : '' }] }))}
            className="h-6 px-1.5 text-[0.6875rem] text-dimmer"
          >
            <PlusIcon /> and…
          </Button>
        ) : null}
        {r.conds.length > 1 ? (
          <Button variant="ghost" size="sm" onClick={() => onChange(() => null)} className="h-6 px-1.5 text-[0.6875rem] text-dimmer hover:text-destructive">
            Remove rule
          </Button>
        ) : null}
      </div>
      {msgs.map((m) => (
        <p key={m} className="text-xs text-destructive">
          {m}
        </p>
      ))}
    </div>
  )
}
