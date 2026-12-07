// Where the memo recorder cuts a segment: at the first pause after MIN_MS, at MAX_MS at the latest,
// so a cut seldom falls inside a word (plain: §memos.recorder).

export const MIN_MS = 25_000
export const MAX_MS = 35_000
/** How long the input must stay quiet to count as a pause. */
export const PAUSE_MS = 300
/** How often the recorder checks. */
export const CUT_CHECK_MS = 100

/** `quietSince`: since when the input has been below the silence level (null: not quiet now). */
export function shouldCut({ now, startedAt, quietSince }: { now: number; startedAt: number; quietSince: number | null }): boolean {
  const elapsed = now - startedAt
  if (elapsed >= MAX_MS) return true
  return elapsed >= MIN_MS && quietSince != null && now - quietSince >= PAUSE_MS
}
