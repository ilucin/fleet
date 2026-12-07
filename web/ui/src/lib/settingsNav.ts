// Settings navigation (`#/settings/<id>`), pure: the plain sections, one page per optional feature
// (its switch on top, then its configuration) and where the old routes land. Unit-tested in
// settingsNav.test.ts.

import type { Feature, FeatureId } from '@/api/types'

/** Settings' own sections (not an optional feature), in nav order. */
export const SECTION_IDS = ['hosts', 'general', 'models', 'start-dirs', 'repos', 'load', 'usage', 'status'] as const
export type SectionId = (typeof SECTION_IDS)[number]

/** The registry's features, in its order: the fallback list for a server that sends none. */
export const FEATURE_IDS: FeatureId[] = ['inbox', 'operator', 'code', 'dictation', 'memos', 'brain', 'focus', 'beads', 'lanes', 'architectures', 'stacks', 'slack', 'github']

/** What `#/settings/<param>` shows. `redirect`: an old route, replaced by `to`. */
export type SettingsRoute = { kind: 'section'; id: SectionId } | { kind: 'feature'; id: FeatureId } | { kind: 'redirect'; to: string } | null

/**
 * The route for `param` with the server's `features` (ids, in registry order). The old Features
 * page goes to the first feature; the old `inbox`, `lanes`, `architectures`, `stacks` and `slack`
 * sections are those features' ids, so they land on their pages. Unknown or absent → null (the
 * list on a phone, General on a desktop).
 */
export function settingsRoute(param: string | undefined, features: readonly string[]): SettingsRoute {
  if (!param) return null
  if ((SECTION_IDS as readonly string[]).includes(param)) return { kind: 'section', id: param as SectionId }
  if (features.includes(param)) return { kind: 'feature', id: param as FeatureId }
  if (param === 'features') return { kind: 'redirect', to: features.length ? `/settings/${features[0]}` : '/settings' }
  return null
}

/** Where a feature stands, in a word and a tone: `saved` = the switch written in this visit (the server still runs the old one). */
export function featureState(f: Pick<Feature, 'enabled' | 'ready'>, saved?: boolean): { text: string; tone: 'on' | 'warn' | 'off' } {
  if (saved !== undefined && saved !== f.enabled) return { text: saved ? 'On after a restart' : 'Off after a restart', tone: 'warn' }
  if (!f.enabled) return { text: 'Off', tone: 'off' }
  if (!f.ready) return { text: 'Needs setup', tone: 'warn' }
  return { text: 'On', tone: 'on' }
}

/** Is the feature's switch on as the user last left it (this visit's write, else the server's)? Its configuration is dimmed while it is off. */
export const switchedOn = (f: Pick<Feature, 'enabled'>, saved?: boolean) => saved ?? f.enabled

/** `#/settings/hosts/<name>`: one host's page (Settings → Hosts). */
export const hostPageHref = (name: string) => `#/settings/hosts/${encodeURIComponent(name)}`
