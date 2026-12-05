// The setup screen: "Fleet isn't set up yet" with a prompt for the person's coding agent, from
// `GET /api/settings` → `setup`. The UI loads, so the only problem it meets is a missing config;
// the server renders the other cases itself (lib/setup.mjs). A browser may continue without setup:
// it keeps that in `fleet.setupSkipped`.

import type { SetupProblem } from '@/api/types'

export interface SetupInfo {
  problems: SetupProblem[]
  prompt: string | null
}

export const SETUP_SKIP_KEY = 'fleet.setupSkipped'

/** `setup` of /api/settings, checked; anything unexpected (an older server) is "nothing missing". */
export function parseSetup(raw: unknown): SetupInfo {
  const r = raw as { problems?: unknown; prompt?: unknown } | null | undefined
  const problems = Array.isArray(r?.problems)
    ? r.problems.filter((p): p is SetupProblem => !!p && typeof p === 'object' && typeof (p as SetupProblem).kind === 'string')
    : []
  const prompt = typeof r?.prompt === 'string' && r.prompt.trim() ? r.prompt : null
  return { problems, prompt }
}

/** Show the setup screen: settings answered, something is missing, there is a prompt, and this browser did not continue without it. */
export function showSetupScreen(setup: SetupInfo, { loaded, skipped }: { loaded: boolean; skipped: boolean }): boolean {
  return loaded && !skipped && setup.problems.length > 0 && setup.prompt != null
}

/** The sentence that says what is wrong (the first problem decides). */
export function setupSummary(problems: SetupProblem[]): string {
  return problems[0]?.kind === 'no-config'
    ? "Fleet is running, but it has no config on this machine yet, so it sees only this machine and doesn't know your other ones."
    : 'Fleet is running, but something on this machine is not set up yet.'
}
