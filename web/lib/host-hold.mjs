/** How long a host that stops answering keeps its last good entry. */
export const HOST_HOLD_MS = 2 * 60 * 1000;

/**
 * Bridges short failures of a host in the merged fleet: a machine under heavy load misses one
 * read (`fleet list` or the peer request times out) and answers the next. `hold(entry)` returns a
 * good entry as it is and remembers it; for a failed one it returns the last good entry while that
 * is at most `holdMs` old, marked `stale: true` with the failure as `error`. After that the
 * failure shows.
 */
export function createHostHold({ holdMs = HOST_HOLD_MS, now = Date.now } = {}) {
  const good = new Map(); // host name → { at, entry }
  return function hold(entry) {
    if (entry.ok) {
      good.set(entry.name, { at: now(), entry });
      return entry;
    }
    const last = good.get(entry.name);
    if (!last || now() - last.at > holdMs) return entry;
    return { ...last.entry, stale: true, ...(entry.error ? { error: entry.error } : {}) };
  };
}
