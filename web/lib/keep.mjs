// How long a connected session may idle before its connection puts it to sleep (`fleet sleep`).
//
// Every connection (Slack, GitHub, Productive, Veranda) keeps its own `keep`:
//   null / missing  → the default, `connections.keep` in the config (read live; 60 min unless set)
//   0               → forever: never put to sleep (`forever`; `never`, `0` and `false` say the same)
//   minutes         → that long (10 min to 30 days)
// Asleep is not ended: the next event on the connection wakes the session (`fleet restore`).

export const MIN_KEEP = 10;
export const MAX_KEEP = 30 * 1440;

/**
 * A `keep` as given to an API (`"2h"`, `"1d30m"`, `90`, `"forever"`, `"default"`, null) → stored
 * value: undefined (not given: leave as is), null (the default), 0 (forever) or minutes. `never`,
 * `0` and `false` are older spellings of `forever`.
 * Throws `new Err(message)` for anything else.
 */
export function parseKeep(v, Err = Error) {
  if (v === undefined) return undefined;
  if (v === null || v === '' || v === 'default') return null;
  if (v === 0 || v === false) return 0;
  const s = String(v).trim().toLowerCase();
  if (s === '0' || s === 'forever' || s === 'never') return 0;
  const m = /^(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m?)?$/.exec(s);
  const mins = m && (m[1] || m[2] || m[3]) ? Number(m[1] ?? 0) * 1440 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0) : NaN;
  if (!Number.isFinite(mins) || mins < MIN_KEEP || mins > MAX_KEEP) throw new Err('keep must be a duration from 10m to 30d (like 30m, 12h, 1d), forever, or default');
  return mins;
}

/** The minutes a link's session may idle, its own or the default; 0 = forever. */
export function effectiveKeep(l, defaultKeep) {
  if (Number.isInteger(l?.keep) && l.keep >= 0) return l.keep;
  const d = typeof defaultKeep === 'function' ? defaultKeep() : defaultKeep;
  return Number.isInteger(d) && d > 0 ? d : 0;
}

/** For a link's view: `keep` as stored (null = default) and `sleepsAfter` (minutes, null = forever). */
export function keepView(l, defaultKeep) {
  const eff = effectiveKeep(l, defaultKeep);
  return { keep: Number.isInteger(l?.keep) ? l.keep : null, sleepsAfter: eff > 0 ? eff : null };
}
