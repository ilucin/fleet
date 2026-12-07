import type { LaneConfig, LaneRule } from '@/api/types'

/** Limits of `grouping.lanes`, as the CLI reads it (core::lanes). */
export const LANE_LIMITS = { maxLanes: 12, maxId: 32, maxLabel: 48, maxDescription: 300, maxRuleText: 200 } as const

export type RuleField = keyof LaneRule
export const RULE_FIELDS: RuleField[] = ['pr', 'prompt', 'cwd', 'name', 'host']
export const RULE_FIELD_LABELS: Record<RuleField, string> = {
  pr: 'Pull request by',
  prompt: 'First prompt has',
  cwd: 'Directory has',
  name: 'Name has',
  host: 'Host is',
}
export const PR_CHOICES = [
  { value: 'mine', label: 'me' },
  { value: 'others', label: 'someone else' },
  { value: 'any', label: 'anyone' },
] as const

export interface RuleCond {
  field: RuleField
  value: string
}
export interface RuleDraft {
  key: string
  conds: RuleCond[]
}
export interface LaneDraft {
  key: string
  /** The stored id; null for a lane added here (its id comes from the label on save). */
  id: string | null
  label: string
  description: string
  isDefault: boolean
  rules: RuleDraft[]
}

let seq = 0
const nextKey = () => `k${++seq}`

/** Lanes as the server reads them → the editor's draft (exactly one default). */
export function draftFromLanes(lanes: LaneConfig[]): LaneDraft[] {
  const first = Math.max(
    0,
    lanes.findIndex((l) => l.default),
  )
  return lanes.map((l, i) => ({
    key: nextKey(),
    id: l.id,
    label: l.label,
    description: l.description ?? '',
    isDefault: i === first,
    rules: (l.rules ?? []).map((r) => ({
      key: nextKey(),
      conds: RULE_FIELDS.filter((f) => typeof r[f] === 'string' && r[f]).map((f) => ({ field: f, value: r[f] as string })),
    })),
  }))
}

export function emptyLane(isDefault = false): LaneDraft {
  return { key: nextKey(), id: null, label: '', description: '', isDefault, rules: [] }
}

export function emptyRule(field: RuleField = 'cwd'): RuleDraft {
  return { key: nextKey(), conds: [{ field, value: field === 'pr' ? 'others' : '' }] }
}

/**
 * A lane id from its label: lower case a-z, 0-9 and `-`, at most 32, unique among `taken`
 * (`-2`, `-3`… on a clash); `lane` when the label has none of those.
 */
export function laneIdFor(label: string, taken: ReadonlySet<string>): string {
  const base =
    label
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/đ/gi, 'd')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, LANE_LIMITS.maxId)
      .replace(/-+$/, '') || 'lane'
  if (!taken.has(base)) return base
  for (let n = 2; ; n++) {
    const suffix = `-${n}`
    const id = `${base.slice(0, LANE_LIMITS.maxId - suffix.length).replace(/-+$/, '')}${suffix}`
    if (!taken.has(id)) return id
  }
}

/**
 * The draft → `grouping.lanes` to save. A lane keeps its stored id (so its pins stay); a new one
 * gets one from its label, clear of every other lane's. Empty fields are left out.
 */
export function lanesFromDraft(draft: LaneDraft[]): LaneConfig[] {
  const taken = new Set(draft.flatMap((l) => (l.id ? [l.id] : [])))
  return draft.map((l) => {
    let id = l.id
    if (!id) {
      id = laneIdFor(l.label, taken)
      taken.add(id)
    }
    const rules = l.rules.map((r) => Object.fromEntries(r.conds.filter((c) => c.value.trim()).map((c) => [c.field, c.value.trim()])) as LaneRule)
    const description = l.description.trim()
    return {
      id,
      label: l.label.trim(),
      ...(description ? { description } : {}),
      ...(l.isDefault ? { default: true } : {}),
      ...(rules.length ? { rules } : {}),
    }
  })
}

/** Problems the editor can see before a save, by the server's paths (`lanes[0].label`). */
export function draftErrors(draft: LaneDraft[]): Record<string, string> {
  const out: Record<string, string> = {}
  if (draft.length > LANE_LIMITS.maxLanes) out.lanes = `At most ${LANE_LIMITS.maxLanes} lanes`
  draft.forEach((l, i) => {
    const label = l.label.trim()
    if (!label) out[`lanes[${i}].label`] = 'A lane needs a label'
    else if (label.length > LANE_LIMITS.maxLabel) out[`lanes[${i}].label`] = `At most ${LANE_LIMITS.maxLabel} characters`
    if (l.description.trim().length > LANE_LIMITS.maxDescription) out[`lanes[${i}].description`] = `At most ${LANE_LIMITS.maxDescription} characters`
    l.rules.forEach((r, j) => {
      if (!r.conds.some((c) => c.value.trim())) out[`lanes[${i}].rules[${j}]`] = 'An empty rule matches nothing'
      for (const c of r.conds) if (c.value.trim().length > LANE_LIMITS.maxRuleText) out[`lanes[${i}].rules[${j}].${c.field}`] = `At most ${LANE_LIMITS.maxRuleText} characters`
    })
  })
  return out
}

/** The server's 400 body → messages by path, each without its `path: ` prefix. */
export function serverErrors(data: unknown): Record<string, string> {
  const list = (data as { errors?: { path?: unknown; message?: unknown }[] } | null)?.errors
  const out: Record<string, string> = {}
  for (const e of Array.isArray(list) ? list : []) {
    if (typeof e?.path !== 'string' || typeof e?.message !== 'string') continue
    const m = e.message.startsWith(`${e.path}: `) ? e.message.slice(e.path.length + 2) : e.message
    out[e.path] ??= m.charAt(0).toUpperCase() + m.slice(1)
  }
  return out
}

/** Messages for a lane (`lanes[i]` and everything under it but its fields shown elsewhere). */
export function errorsUnder(errors: Record<string, string>, prefix: string): string[] {
  return Object.entries(errors)
    .filter(([p]) => p === prefix || p.startsWith(`${prefix}.`) || p.startsWith(`${prefix}[`))
    .map(([, m]) => m)
}

export function moveItem<T>(list: T[], i: number, dir: -1 | 1): T[] {
  const j = i + dir
  if (j < 0 || j >= list.length) return list
  const out = list.slice()
  ;[out[i], out[j]] = [out[j], out[i]]
  return out
}

/** Remove a lane; when it was the default, the first lane left becomes it. */
export function removeLane(draft: LaneDraft[], key: string): LaneDraft[] {
  const gone = draft.find((l) => l.key === key)
  const out = draft.filter((l) => l.key !== key)
  if (gone?.isDefault && out.length) out[0] = { ...out[0], isDefault: true }
  return out
}

export function setDefault(draft: LaneDraft[], key: string): LaneDraft[] {
  return draft.map((l) => (l.isDefault === (l.key === key) ? l : { ...l, isDefault: l.key === key }))
}

/** Lanes compared as they would be saved. */
export function sameLanes(a: LaneConfig[], b: LaneConfig[]): boolean {
  const norm = (ls: LaneConfig[]) =>
    JSON.stringify(
      ls.map((l) => ({
        id: l.id,
        label: l.label,
        description: l.description || null,
        default: !!l.default,
        rules: (l.rules ?? []).map((r) => RULE_FIELDS.filter((f) => r[f]).map((f) => [f, r[f]])),
      })),
    )
  return norm(a) === norm(b)
}
