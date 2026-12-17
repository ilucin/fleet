// Where the memo recorder cuts a segment: at the first pause after MIN_MS, at MAX_MS at the latest,
// so a cut seldom falls inside a word (plain: §memos.recorder).

export const MIN_MS = 25_000
export const MAX_MS = 35_000
/** How long the input must stay quiet to count as a pause. */
export const PAUSE_MS = 300
/** How often the recorder checks. */
export const CUT_CHECK_MS = 100

/** `quietSince`: since when the input has been below the silence level (null: not quiet now). */
/** `minMs` / `maxMs` / `pauseMs`: Live voice's own lengths and pause (its chunk slider, plain: §live.recorder). */
export function shouldCut({
  now,
  startedAt,
  quietSince,
  minMs = MIN_MS,
  maxMs = MAX_MS,
  pauseMs = PAUSE_MS,
}: {
  now: number
  startedAt: number
  quietSince: number | null
  minMs?: number
  maxMs?: number
  pauseMs?: number
}): boolean {
  const elapsed = now - startedAt
  if (elapsed >= maxMs) return true
  return elapsed >= minMs && quietSince != null && now - quietSince >= pauseMs
}
