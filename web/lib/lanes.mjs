// Lanes config (`grouping.lanes` on the grouping host): read for Settings → Lanes and checked
// before a write. The rules mirror crates/fleet/src/core/lanes.rs (`from_config`, §group.lanes-config,
// §group.lane-rules): where the CLI drops or cuts a part with a warning, a write is refused instead,
// so what is saved is exactly what the grouping pass will use.

export const MAX_LANES = 12;
export const MAX_ID = 32;
export const MAX_LABEL = 48;
export const MAX_DESCRIPTION = 300;
export const MAX_RULE_TEXT = 200;
export const RULE_FIELDS = Object.freeze(['pr', 'prompt', 'cwd', 'name', 'host']);
export const PR_VALUES = Object.freeze(['mine', 'others', 'any']);
const ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/** The lanes when `grouping.lanes` is absent or null (core::lanes::default_lanes). */
export const DEFAULT_LANES = Object.freeze([
  {
    id: 'mine',
    label: 'My work',
    description: "The developer's own work: features, fixes, research, tooling, writing.",
    default: true,
    rules: [],
  },
  {
    id: 'review',
    label: 'Reviewing',
    description: "Reviewing or testing someone else's work: their pull request, branch or change.",
    default: false,
    rules: [{ pr: 'others' }],
  },
]);

const isObject = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
/** Whitespace runs → one space, trimmed (core::lanes::one_line, without the cut). */
const oneLine = (s) => s.split(/\s+/).filter(Boolean).join(' ');

/**
 * `grouping.lanes` as stored → `{ lanes, warnings }`, read leniently as the CLI reads it: absent
 * or null is the default lanes (`configured: false`), `[]` is off, a bad part is left out with a
 * warning. Each lane: `{ id, label, description, default, rules }`, exactly one default.
 */
export function readLanes(value) {
  const warnings = [];
  if (value == null) return { configured: false, lanes: structuredClone(DEFAULT_LANES), warnings };
  if (!Array.isArray(value)) {
    warnings.push(`grouping.lanes must be a list, not ${JSON.stringify(value)}: using the default lanes`);
    return { configured: false, lanes: structuredClone(DEFAULT_LANES), warnings };
  }
  const lanes = [];
  const ids = new Set();
  for (const [i, l] of value.entries()) {
    const at = `grouping.lanes[${i}]`;
    if (!isObject(l)) {
      warnings.push(`${at}: a lane must be an object`);
      continue;
    }
    const id = typeof l.id === 'string' ? l.id.trim() : '';
    if (!ID_RE.test(id)) {
      warnings.push(`${at}.id: "${id}" must be 1-${MAX_ID} of a-z, 0-9, - and _`);
      continue;
    }
    if (ids.has(id)) {
      warnings.push(`${at}.id: "${id}" is taken`);
      continue;
    }
    ids.add(id);
    if (lanes.length >= MAX_LANES) {
      warnings.push(`${at}: at most ${MAX_LANES} lanes`);
      break;
    }
    const label = typeof l.label === 'string' ? oneLine(l.label).slice(0, MAX_LABEL).trim() : '';
    const description = typeof l.description === 'string' ? oneLine(l.description).slice(0, MAX_DESCRIPTION).trim() : '';
    const rules = [];
    if (Array.isArray(l.rules)) {
      l.rules.forEach((r, j) => {
        const rat = `${at}.rules[${j}]`;
        if (!isObject(r)) return void warnings.push(`${rat}: a rule must be an object`);
        const rule = {};
        for (const k of RULE_FIELDS) {
          const t = typeof r[k] === 'string' ? oneLine(r[k]).slice(0, MAX_RULE_TEXT).trim() : '';
          if (t) rule[k] = k === 'pr' ? t.toLowerCase() : t;
        }
        if (rule.pr && !PR_VALUES.includes(rule.pr)) return void warnings.push(`${rat}.pr: "${rule.pr}" is not mine, others or any`);
        if (!Object.keys(rule).length) return void warnings.push(`${rat}: an empty rule matches nothing`);
        rules.push(rule);
      });
    } else if (l.rules != null) warnings.push(`${at}.rules must be a list`);
    lanes.push({ id, label: label || id, description: description || null, default: l.default === true, rules });
  }
  const first = Math.max(0, lanes.findIndex((l) => l.default));
  lanes.forEach((l, i) => (l.default = i === first));
  return { configured: true, lanes, warnings };
}

/**
 * The `lanes` of a PUT (a list, or null = back to the defaults) → the value to store, or
 * `{ errors }`: one `{ path, message }` per problem, `path` like `lanes[1].rules[0].pr` so the
 * editor shows it beside that field. Stored lanes are `{ id, label, description?, default?, rules? }`
 * with `default: true` on exactly one lane (the marked one, else the first).
 */
export function checkLanes(value) {
  if (value === null) return { value: null };
  if (!Array.isArray(value)) return { errors: [{ path: 'lanes', message: 'lanes must be a list or null' }] };
  const errors = [];
  const err = (path, message) => errors.push({ path, message: `${path}: ${message}` });
  if (value.length > MAX_LANES) err('lanes', `at most ${MAX_LANES} lanes`);
  const ids = new Set();
  const out = [];
  let defaults = 0;
  value.forEach((l, i) => {
    const at = `lanes[${i}]`;
    if (!isObject(l)) return void err(at, 'a lane must be an object');
    const id = typeof l.id === 'string' ? l.id.trim() : '';
    if (!ID_RE.test(id)) err(`${at}.id`, `"${id}" must be 1-${MAX_ID} of a-z, 0-9, - and _`);
    else if (ids.has(id)) err(`${at}.id`, `"${id}" is taken`);
    ids.add(id);
    const label = typeof l.label === 'string' ? oneLine(l.label) : '';
    if (l.label != null && typeof l.label !== 'string') err(`${at}.label`, 'must be text');
    else if (!label) err(`${at}.label`, 'a lane needs a label');
    else if (label.length > MAX_LABEL) err(`${at}.label`, `at most ${MAX_LABEL} characters`);
    const description = typeof l.description === 'string' ? oneLine(l.description) : '';
    if (l.description != null && typeof l.description !== 'string') err(`${at}.description`, 'must be text');
    else if (description.length > MAX_DESCRIPTION) err(`${at}.description`, `at most ${MAX_DESCRIPTION} characters`);
    if (l.default != null && typeof l.default !== 'boolean') err(`${at}.default`, 'must be true or false');
    if (l.default === true) defaults += 1;
    const rules = [];
    if (l.rules != null && !Array.isArray(l.rules)) err(`${at}.rules`, 'must be a list');
    (Array.isArray(l.rules) ? l.rules : []).forEach((r, j) => {
      const rat = `${at}.rules[${j}]`;
      if (!isObject(r)) return void err(rat, 'a rule must be an object');
      const rule = {};
      for (const k of RULE_FIELDS) {
        if (r[k] == null) continue;
        if (typeof r[k] !== 'string') {
          err(`${rat}.${k}`, 'must be text');
          continue;
        }
        const t = oneLine(r[k]);
        if (t.length > MAX_RULE_TEXT) err(`${rat}.${k}`, `at most ${MAX_RULE_TEXT} characters`);
        else if (t) rule[k] = k === 'pr' ? t.toLowerCase() : t;
      }
      if (rule.pr && !PR_VALUES.includes(rule.pr)) err(`${rat}.pr`, `"${rule.pr}" is not mine, others or any`);
      else if (!Object.keys(rule).length && !errors.some((e) => e.path.startsWith(`${rat}.`))) err(rat, 'an empty rule matches nothing');
      rules.push(rule);
    });
    out.push({ id, label, ...(description ? { description } : {}), ...(l.default === true ? { default: true } : {}), ...(rules.length ? { rules } : {}) });
  });
  if (defaults > 1) err('lanes', 'only one lane can be the default');
  if (errors.length) return { errors };
  if (out.length && defaults === 0) out[0] = { ...out[0], default: true };
  return { value: out };
}
