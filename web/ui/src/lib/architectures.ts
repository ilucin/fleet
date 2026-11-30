import type { ArchitectureSummary, Host } from '@/api/types'

/** `#/arch[/<host>/<id>]`: the Architecture screen, on one architecture or the first. */
export function archHref(host?: string | null, id?: string | null): string {
  return host && id ? `/arch/${encodeURIComponent(host)}/${encodeURIComponent(id)}` : '/arch'
}

/** A hash location → the screen's host + architecture id, or null when it is not the Architecture screen. */
export function parseArchLocation(location: string): { host: string | null; id: string | null } | null {
  const m = /^\/arch(?:\/([^/]+)\/([^/]+))?\/?$/.exec(location)
  if (!m) return null
  try {
    return { host: m[1] ? decodeURIComponent(m[1]) : null, id: m[2] ? decodeURIComponent(m[2]) : null }
  } catch {
    return { host: null, id: null }
  }
}

/** An architecture where it is built: the host that has its checkouts. */
export interface HostedArchitecture extends ArchitectureSummary {
  host: string
}

/** Every configured architecture across the fleet, in host order. */
export function fleetArchitectures(hosts: Pick<Host, 'name' | 'architectures'>[] | undefined): HostedArchitecture[] {
  return (hosts ?? []).flatMap((h) => (h.architectures ?? []).map((a) => ({ ...a, host: h.name })))
}

/** A PR's `owner/repo#n`, lower case (the server's key). */
export const prRefOf = (pr: { owner: string; repo: string; number: number }) => `${pr.owner}/${pr.repo}#${pr.number}`.toLowerCase()
const repoOf = (pr: { owner: string; repo: string }) => `${pr.owner}/${pr.repo}`.toLowerCase()

/**
 * The architecture a set of PRs belongs to (one with a diff command whose repos hold the most of
 * them; the first such on a tie) and the PRs of it, sorted. Null when none of the PRs is in one.
 */
export function archForPrs<P extends { owner: string; repo: string; number: number }>(archs: HostedArchitecture[], prs: P[]): { arch: HostedArchitecture; prs: P[] } | null {
  let best: { arch: HostedArchitecture; prs: P[] } | null = null
  for (const arch of archs) {
    if (!arch.diff) continue
    const remotes = new Set(arch.remotes.map((r) => r.toLowerCase()))
    const mine = prs.filter((p) => remotes.has(repoOf(p)))
    if (mine.length && (!best || mine.length > best.prs.length)) best = { arch, prs: mine }
  }
  if (!best) return null
  const seen = new Set<string>()
  const prsOut = best.prs.filter((p) => (seen.has(prRefOf(p)) ? false : (seen.add(prRefOf(p)), true))).sort((a, b) => prRefOf(a).localeCompare(prRefOf(b)))
  return { arch: best.arch, prs: prsOut }
}

/**
 * PRs linked to `pr` for an architecture diff: open PRs in the architecture's other repos on the
 * same head branch (the convention for one change across repos). `pr` itself first.
 */
export function linkedPrs<P extends { owner: string; repo: string; number: number; headBranch?: string | null }>(arch: HostedArchitecture, pr: P, candidates: P[]): P[] {
  const remotes = new Set(arch.remotes.map((r) => r.toLowerCase()))
  const out = [pr]
  if (!pr.headBranch) return out
  for (const c of candidates) {
    if (c.headBranch !== pr.headBranch || !remotes.has(repoOf(c)) || repoOf(c) === repoOf(pr)) continue
    if (out.some((o) => repoOf(o) === repoOf(c))) continue // one head per repo
    out.push(c)
  }
  return out
}

/** The PRs' heads, as one string: a diff built from other heads is rebuilt. Null when a head is unknown. */
export function revOf(prs: { owner: string; repo: string; number: number; headOid?: string | null }[]): string | null {
  if (!prs.length || prs.some((p) => !p.headOid)) return null
  return prs
    .map((p) => `${prRefOf(p)}@${(p.headOid ?? '').slice(0, 12)}`)
    .sort()
    .join(',')
}
