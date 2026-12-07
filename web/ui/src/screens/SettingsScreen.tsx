import { HostLoadPanel } from '@/components/HostLoadPanel'
import { UsageFallbackPanel } from '@/components/UsageFallbackPanel'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import {
  ActivityIcon,
  AudioLinesIcon,
  BotIcon,
  BrainIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CircleDotIcon,
  CodeIcon,
  Columns3Icon,
  FocusIcon,
  FolderOpenIcon,
  GaugeIcon,
  HourglassIcon,
  GitBranchIcon,
  GitPullRequestIcon,
  InboxIcon,
  KeyboardIcon,
  BoxesIcon,
  LayersIcon,
  ListTodoIcon,
  MessageSquareIcon,
  MicIcon,
  MonitorIcon,
  MoonIcon,
  PaletteIcon,
  PuzzleIcon,
  ServerIcon,
  SunIcon,
  XIcon,
} from 'lucide-react'
import { Redirect, useLocation, useRoute } from 'wouter'

import { api } from '@/api/client'
import type { Feature, FeatureId, InboxSettings, InboxUsage, InboxUsageSpan, InboxUsageTotals } from '@/api/types'
import { FeaturePage, FeatureStateDot } from '@/components/FeaturePage'
import { LanesEditor } from '@/components/LanesEditor'
import { BetaBadge } from '@/components/ModuleNav'
import { ModelsEditor } from '@/components/ModelsEditor'
import { ReposEditor } from '@/components/ReposEditor'
import { ArchitecturesEditor } from '@/components/ArchitecturesEditor'
import { ScreenHeader } from '@/components/ScreenHeader'
import { Section } from '@/components/SettingsSection'
import { HostPage, HostsSettings } from '@/components/HostsSettings'
import { SlackSpawnEditor } from '@/components/SlackSpawnEditor'
import { SpawnDirsEditor } from '@/components/SpawnDirsEditor'
import { StackSettingsEditor } from '@/components/stack/StackSettingsEditor'
import { Button } from '@/components/ui/button'
import { Kbd } from '@/components/ui/kbd'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { FeaturesProvider, useFeatures, useFeaturesStore } from '@/hooks/useFeatures'
import { useInbox } from '@/hooks/useInbox'
import { useIsDesktop } from '@/hooks/useMediaQuery'
import { useNow } from '@/hooks/useNow'
import { usePrefs } from '@/hooks/usePrefs'
import { useSessionList } from '@/hooks/useSessionList'
import { useSettings } from '@/hooks/useSettings'
import { useSwipeBack } from '@/hooks/useSwipeBack'
import { useTheme, type ThemeChoice } from '@/hooks/useTheme'
import { WEEKDAYS } from '@/lib/inbox'
import { SEND_DELAYS, SEND_DELAY_LABELS } from '@/lib/outbox'
import { PALETTES, parsePalette } from '@/lib/palettes'
import { TEXT_SIZES, TEXT_SIZE_LABELS } from '@/lib/prefs'
import { settingsRoute, type SectionId } from '@/lib/settingsNav'
import { shortcutHint, showShortcuts } from '@/lib/shortcuts'
import { cn } from '@/lib/utils'

const segItem =
  'h-9 flex-1 gap-1.5 rounded-md px-3 text-[0.8125rem] text-muted-foreground data-[state=on]:bg-background data-[state=on]:text-foreground data-[state=on]:shadow-sm dark:data-[state=on]:bg-accent'

/** Settings' own sub-pages (not an optional feature), in nav order: `#/settings/<id>`. */
const SECTIONS: { id: SectionId; label: string; hint: string; icon: ReactNode }[] = [
  { id: 'hosts', label: 'Hosts', hint: 'Every machine: reachable, build, load, roles', icon: <ServerIcon /> },
  { id: 'general', label: 'General', hint: 'Text size, theme, chat — this browser', icon: <PaletteIcon /> },
  { id: 'models', label: 'Models', hint: 'Default model and effort per harness', icon: <BotIcon /> },
  { id: 'start-dirs', label: 'Start directories', hint: 'Where new sessions can start', icon: <FolderOpenIcon /> },
  { id: 'repos', label: 'Git repos', hint: 'Repos fleet keeps in sync', icon: <GitBranchIcon /> },
  { id: 'load', label: 'Host load', hint: 'Busy hosts, what uses them, when new sessions wait', icon: <GaugeIcon /> },
  { id: 'usage', label: 'Usage limits', hint: 'Subscriptions at their limit, the fallback agent', icon: <HourglassIcon /> },
  { id: 'status', label: 'Status', hint: 'Session list and diagnostics', icon: <ActivityIcon /> },
]

/** The nav icon of each optional feature (one the UI does not know yet: a puzzle piece). */
const FEATURE_ICONS: Partial<Record<FeatureId, ReactNode>> = {
  inbox: <InboxIcon />,
  operator: <AudioLinesIcon />,
  code: <CodeIcon />,
  dictation: <MicIcon />,
  memos: <CircleDotIcon />,
  brain: <BrainIcon />,
  focus: <FocusIcon />,
  beads: <ListTodoIcon />,
  lanes: <Columns3Icon />,
  architectures: <BoxesIcon />,
  stacks: <LayersIcon />,
  slack: <MessageSquareIcon />,
  github: <GitPullRequestIcon />,
}

/** One row of Settings' nav: a section, or an optional feature with its on/off mark. */
interface NavEntry {
  id: string
  label: string
  hint: string
  icon: ReactNode
  feature?: Feature
}

/**
 * Settings' nav: its own sections, then the Features group, one page per optional feature of the
 * server the UI loaded from (registry order; what `GET /api/features` answered, else
 * `/api/settings`' copy), each marked on or off.
 */
function useNav(): { sections: NavEntry[]; features: NavEntry[]; loaded: boolean } {
  const store = useFeatures()
  const settings = useSettings()
  const list = store?.data?.features ?? settings.features
  return {
    sections: SECTIONS,
    // The feature list is known (an older server may send none).
    loaded: Boolean(store?.data || store?.error || settings.loaded),
    features: list.map((f) => ({ id: f.id, label: f.label, hint: f.summary, icon: FEATURE_ICONS[f.id] ?? <PuzzleIcon />, feature: f })),
  }
}

/**
 * `#/settings[/<id>]`: one sub-page per section (`SECTIONS`) and per optional feature (its switch,
 * then its configuration). General is the viewer's own preferences (localStorage); the rest are
 * stored in the hosts' configs. `#/settings/features` (the old Features page) goes to the first
 * feature. `screen` = the mobile page: `#/settings` lists the sections and the features, one opens
 * as its own page (back / swipe back to the list). `pane` = the desktop main pane: the nav beside
 * the open page (General by default; ✕ / Esc back to `#/`).
 */
export function SettingsScreen({ layout = 'screen' }: { layout?: 'screen' | 'pane' }) {
  const store = useFeaturesStore()
  return (
    <FeaturesProvider value={store}>
      <SettingsBody layout={layout} />
    </FeaturesProvider>
  )
}

function SettingsBody({ layout }: { layout: 'screen' | 'pane' }) {
  const pane = layout === 'pane'
  const [, navigate] = useLocation()
  const [, params] = useRoute('/settings/:section')
  // `#/settings/hosts/<name>`: one host's page, under Hosts.
  const [, hostParams] = useRoute('/settings/hosts/:host')
  const hostName = hostParams?.host ? safeDecode(hostParams.host) : null
  const nav = useNav()
  const route = hostName
    ? ({ kind: 'section', id: 'hosts' } as const)
    : settingsRoute(
        params?.section,
        nav.features.map((f) => f.id),
      )
  const entries = [...nav.sections, ...nav.features]
  const active = route && route.kind !== 'redirect' ? (entries.find((e) => e.id === route.id) ?? null) : null
  const current = active ?? (pane ? nav.sections[0] : null)

  const back = () => {
    if (!pane && hostName) navigate('/settings/hosts')
    else if (!pane && active) navigate('/settings')
    else if (!pane && window.history.length > 1) window.history.back()
    else navigate('/', { replace: !pane })
  }
  const screenRef = useRef<HTMLDivElement>(null)
  useSwipeBack(screenRef, back, !pane)

  if (route?.kind === 'redirect' && nav.loaded) return <Redirect to={route.to} replace />
  // A feature page (or the old Features page) opened before the features are known: wait for them.
  const waiting = !nav.loaded && !!params?.section && route?.kind !== 'section'
  const title = hostName ?? active?.label

  const body = waiting ? (
    <p className="mx-auto w-full max-w-lg px-4 py-3 text-sm text-dimmer">Loading…</p>
  ) : current ? (
    <div className="mx-auto w-full max-w-lg px-4 pt-2 pb-[max(1.5rem,env(safe-area-inset-bottom))] md:max-w-2xl">
      {hostName ? (
        <>
          {pane ? <HostPageTitle name={hostName} /> : null}
          <HostPage key={hostName} name={hostName} />
        </>
      ) : current.feature ? (
        <FeatureBody key={current.id} id={current.feature.id} />
      ) : (
        <SectionBody key={current.id} id={current.id as SectionId} />
      )}
    </div>
  ) : (
    <SectionList />
  )

  if (pane) {
    return (
      <section aria-label="Settings" className="flex h-full min-w-0 flex-1 flex-col bg-background">
        <header
          data-tauri-drag-region="deep"
          className="titlebar titlebar-lead flex shrink-0 items-center gap-1 border-b py-1.5 pr-2 pl-4 [--titlebar-pad:1rem]"
        >
          <h1 className="min-w-0 flex-1 text-[0.9375rem] leading-tight font-bold">Settings</h1>
          <Button variant="ghost" size="icon" aria-label="Close settings" title="Close (Esc)" onClick={back} className="size-11 shrink-0 rounded-xl">
            <XIcon className="size-5" />
          </Button>
        </header>
        <div className="flex min-h-0 flex-1">
          <nav aria-label="Settings sections" className="w-52 shrink-0 overflow-y-auto border-r p-2">
            {nav.sections.map((s) => (
              <PaneNavLink key={s.id} entry={s} current={s.id === current?.id} />
            ))}
            {nav.features.length ? (
              <div role="group" aria-labelledby="settings-nav-features" className="mt-3">
                <h2 id="settings-nav-features" className="px-2.5 pt-1 pb-1 text-[0.6875rem] font-semibold tracking-wider text-dimmer uppercase">
                  Features
                </h2>
                {nav.features.map((s) => (
                  <PaneNavLink key={s.id} entry={s} current={s.id === current?.id} />
                ))}
              </div>
            ) : null}
          </nav>
          <div className="relative min-h-0 min-w-0 flex-1 overflow-y-auto">{body}</div>
        </div>
      </section>
    )
  }

  return (
    <div ref={screenRef} className="flex min-h-app flex-col bg-background">
      <ScreenHeader>
        <div className="-ml-2 flex min-h-8 items-center gap-1">
          <Button variant="ghost" size="icon" aria-label="Back" onClick={back} className="-my-1.5 size-11 shrink-0 rounded-xl">
            <ChevronLeftIcon className="size-6" />
          </Button>
          <h1 className="min-w-0 truncate text-xl font-bold tracking-tight">{title ?? 'Settings'}</h1>
        </div>
      </ScreenHeader>
      {body}
    </div>
  )
}

/** A desktop nav row; a feature's carries its on/off mark (this visit's switch, else the server's). */
function PaneNavLink({ entry: s, current }: { entry: NavEntry; current: boolean }) {
  const store = useFeatures()
  return (
    <a
      href={`#/settings/${s.id}`}
      aria-current={current ? 'page' : undefined}
      data-nav-feature={s.feature?.id}
      className={cn(
        'flex h-9 items-center gap-2.5 rounded-lg px-2.5 text-sm text-muted-foreground hover:bg-muted/60 hover:text-foreground [&_svg]:size-4 [&_svg]:shrink-0',
        current && 'bg-muted font-medium text-foreground',
      )}
    >
      {s.icon}
      <span className="min-w-0 flex-1 truncate">{s.label}</span>
      {s.feature ? <FeatureStateDot feature={s.feature} saved={store?.saved[s.feature.id]} /> : null}
    </a>
  )
}

/** Mobile `#/settings`: one row per section, then the Features group, one row per feature with its state. */
function SectionList() {
  const nav = useNav()
  const store = useFeatures()
  const row = (s: NavEntry) => (
    <a
      key={s.id}
      href={`#/settings/${s.id}`}
      data-nav-feature={s.feature?.id}
      className="flex min-h-14 items-center gap-3 py-2 [&>svg:first-child]:size-5 [&>svg:first-child]:text-dimmer"
    >
      {s.icon}
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-2 text-sm">
          {s.label}
          {s.feature?.beta ? <BetaBadge /> : null}
        </span>
        <span className="block truncate text-xs text-dimmer">{s.hint}</span>
      </span>
      {s.feature ? <FeatureStateDot feature={s.feature} saved={store?.saved[s.feature.id]} /> : null}
      <ChevronRightIcon className="size-4 shrink-0 text-dimmer" />
    </a>
  )
  return (
    <nav aria-label="Settings sections" className="mx-auto w-full max-w-lg px-4 pt-2 pb-[max(1.5rem,env(safe-area-inset-bottom))]">
      <div className="divide-y divide-border/60">{nav.sections.map(row)}</div>
      {nav.features.length ? (
        <div role="group" aria-labelledby="settings-list-features" className="pt-4">
          <h2 id="settings-list-features" className="pt-1 pb-1 text-[0.6875rem] font-semibold tracking-wider text-dimmer uppercase">
            Features
          </h2>
          <div className="divide-y divide-border/60">{nav.features.map(row)}</div>
        </div>
      ) : null}
    </nav>
  )
}

/** A feature's page: its switch on top, then what configures it beyond its config keys. */
function FeatureBody({ id }: { id: FeatureId }) {
  switch (id) {
    case 'inbox':
      return (
        <FeaturePage id={id}>
          <InboxSchedule />
        </FeaturePage>
      )
    case 'lanes':
      return (
        <FeaturePage id={id}>
          <Section title="Lanes">
            <LanesEditor />
          </Section>
        </FeaturePage>
      )
    case 'architectures':
      return (
        <FeaturePage id={id}>
          <Section title="Architectures">
            <ArchitecturesEditor />
          </Section>
        </FeaturePage>
      )
    case 'stacks':
      return (
        <FeaturePage id={id}>
          <Section title="Session stacks">
            <StackSettingsEditor />
          </Section>
        </FeaturePage>
      )
    case 'slack':
      return (
        <FeaturePage id={id}>
          <Section title="Sessions from Slack">
            <SlackSpawnEditor />
          </Section>
        </FeaturePage>
      )
    default:
      return <FeaturePage id={id} />
  }
}

const safeDecode = (s: string) => {
  try {
    return decodeURIComponent(s)
  } catch {
    return s
  }
}

/** On a desktop, a host's page starts with a way back to the list and its name. */
function HostPageTitle({ name }: { name: string }) {
  return (
    <div className="flex items-center gap-1 pt-2">
      <a href="#/settings/hosts" className="inline-flex items-center gap-0.5 text-sm text-muted-foreground hover:text-foreground">
        <ChevronLeftIcon className="size-4" /> Hosts
      </a>
      <span className="text-dimmer">/</span>
      <h2 className="min-w-0 truncate text-base font-semibold">{name}</h2>
    </div>
  )
}

function SectionBody({ id }: { id: SectionId }) {
  switch (id) {
    case 'hosts':
      return <HostsSettings />
    case 'general':
      return <GeneralSettings />
    case 'models':
      return (
        <Section title="Default model & effort">
          <ModelsEditor />
        </Section>
      )
    case 'start-dirs':
      return (
        <Section title="Start directories">
          <SpawnDirsEditor />
        </Section>
      )
    case 'repos':
      return (
        <Section title="Git repos">
          <ReposEditor />
        </Section>
      )
    case 'load':
      return (
        <Section title="Host load">
          <HostLoadPanel />
        </Section>
      )
    case 'usage':
      return (
        <Section title="Usage limits">
          <UsageFallbackPanel />
        </Section>
      )
    case 'status':
      return (
        <>
          <FleetStatus />
          <ViewportInfo />
        </>
      )
  }
}

/** Settings → General: this viewer's preferences, stored in this browser (localStorage). */
function GeneralSettings() {
  const { theme, setTheme } = useTheme()
  const desktop = useIsDesktop()
  const { textSize, setTextSize, hideNotes, setHideNotes, sendDelay, setSendDelay } = usePrefs()
  return (
    <>
      <Section title="Appearance">
        <Stacked label="Text size" hint="Scales the whole app">
          <ToggleGroup
            type="single"
            value={String(textSize)}
            onValueChange={(v) => v && setTextSize(Number(v))}
            spacing={0}
            aria-label="Text size"
            className="w-full rounded-lg bg-muted p-1"
          >
            {TEXT_SIZES.map((n) => (
              <ToggleGroupItem key={n} value={String(n)} className={segItem}>
                {TEXT_SIZE_LABELS[n] ?? `${n}px`}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        </Stacked>
        <Stacked label="Theme" hint="Colours for the whole app">
          <ThemePicker />
        </Stacked>
        <Stacked label="Mode" hint="Light or dark; every theme has both">
          <ToggleGroup
            type="single"
            value={theme}
            onValueChange={(v) => v && setTheme(v as ThemeChoice)}
            spacing={0}
            aria-label="Mode"
            className="w-full rounded-lg bg-muted p-1"
          >
            <ToggleGroupItem value="system" className={segItem}>
              <MonitorIcon /> System
            </ToggleGroupItem>
            <ToggleGroupItem value="dark" className={segItem}>
              <MoonIcon /> Dark
            </ToggleGroupItem>
            <ToggleGroupItem value="light" className={segItem}>
              <SunIcon /> Light
            </ToggleGroupItem>
          </ToggleGroup>
        </Stacked>
      </Section>

      <Section title="Chat">
        <div className="flex min-h-12 items-center justify-between gap-3 py-2">
          <div className="min-w-0">
            <div className="text-sm">Progress notes</div>
            <div className="text-xs text-dimmer">Claude’s narration between tool calls</div>
          </div>
          <Switch checked={!hideNotes} onCheckedChange={(v) => setHideNotes(!v)} aria-label="Show progress notes" />
        </div>
        <Stacked label="Send delay" hint="Time to undo a message (Esc or Undo) before it goes out">
          <ToggleGroup
            type="single"
            value={String(sendDelay)}
            onValueChange={(v) => v && setSendDelay(Number(v))}
            spacing={0}
            aria-label="Send delay"
            className="w-full rounded-lg bg-muted p-1"
          >
            {SEND_DELAYS.map((ms) => (
              <ToggleGroupItem key={ms} value={String(ms)} className={segItem}>
                {SEND_DELAY_LABELS[ms]}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        </Stacked>
      </Section>

      {desktop ? (
        <Section title="Keyboard">
          <div className="flex min-h-12 items-center justify-between gap-3 py-2">
            <div className="min-w-0">
              <div className="text-sm">Keyboard shortcuts</div>
              <div className="text-xs text-dimmer">
                Jump to a session with <Kbd>{shortcutHint('palette')}</Kbd>, every shortcut with <Kbd>{shortcutHint('help')}</Kbd>
              </div>
            </div>
            <Button variant="outline" size="sm" onClick={showShortcuts}>
              <KeyboardIcon /> Show
            </Button>
          </div>
        </Section>
      ) : null}

      <p className="pt-4 text-xs text-dimmer">Saved in this browser; every session uses them.</p>
    </>
  )
}

/**
 * Theme (colour palette) picker: a radio group of swatches, each previewing that palette's
 * page / card / primary in the current mode. Arrow keys move between them (radix roving focus).
 */
function ThemePicker() {
  const { palette, setPalette, resolved } = useTheme()
  return (
    <ToggleGroup
      type="single"
      value={palette}
      onValueChange={(v) => v && setPalette(parsePalette(v))}
      aria-label="Theme"
      className="grid w-full grid-cols-4 gap-2"
    >
      {PALETTES.map((p) => {
        const sw = p.swatch[resolved]
        return (
          <ToggleGroupItem
            key={p.id}
            value={p.id}
            title={p.hint}
            className="h-auto min-w-0 flex-col items-stretch gap-1.5 rounded-xl border bg-transparent p-1.5 pb-1 text-[0.8125rem] font-normal text-muted-foreground hover:bg-muted/60 aria-checked:border-primary aria-checked:bg-transparent aria-checked:text-foreground aria-checked:ring-2 aria-checked:ring-primary/30 data-[state=on]:bg-transparent"
          >
            <span
              aria-hidden
              className="flex h-12 flex-col justify-between rounded-lg border border-black/10 p-1.5 dark:border-white/10"
              style={{ background: sw.background }}
            >
              <span className="h-3 rounded-sm" style={{ background: sw.card }} />
              <span className="flex items-center gap-1">
                <span className="h-2.5 w-7 rounded-full" style={{ background: sw.primary }} />
                <span className="h-1.5 flex-1 rounded-full opacity-60" style={{ background: sw.card }} />
              </span>
            </span>
            <span className="truncate text-center">{p.label}</span>
          </ToggleGroupItem>
        )
      })}
    </ToggleGroup>
  )
}

const SCAN_EVERY = [15, 30, 60, 120, 240] as const
const SCAN_EVERY_LABELS: Record<number, string> = { 15: '15m', 30: '30m', 60: '1h', 120: '2h', 240: '4h' }
const BRIEF_EVERY = [15, 30, 45, 60, 120] as const
const INBOX_MODELS = ['haiku', 'sonnet', 'opus'] as const
const HOURS = Array.from({ length: 25 }, (_, h) => h)

/** Settings → Inbox, under its switch: what the Slack & email scan does and when, its model, and what the inbox spends (saved in the inbox host's config, live at once). */
function InboxSchedule() {
  const { data, reload } = useInbox()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const cur = data?.enabled ? data.settings : undefined
  if (!cur) {
    return (
      <Section title="Schedule">
        <p className="py-3 text-sm text-dimmer">{data ? 'The inbox is not set up on this fleet.' : 'Loading…'}</p>
      </Section>
    )
  }
  const save = async (patch: Partial<InboxSettings>) => {
    setSaving(true)
    setError(null)
    try {
      await api.setInboxSettings(patch)
      reload()
    } catch (err) {
      setError((err as Error)?.message || 'could not save')
    } finally {
      setSaving(false)
    }
  }
  const [from, to] = cur.workHours
  const select = 'h-8 rounded-lg border bg-card px-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/50'
  const withCurrent = <T extends number | string>(opts: readonly T[], v: T | undefined) =>
    v == null || opts.includes(v) ? [...opts] : [...opts, v]
  const comms = cur.comms !== false
  const poller = Boolean(data?.sources.slack)
  return (
    <>
      {poller ? (
        <Section title="Slack">
          <p className="pt-2 text-xs text-dimmer">
            Read as you with the Slack user token. A conversation leaves the list as soon as you answer it or react to it, with no model; only conversations with new messages from others go to the model.
          </p>
          <Stacked label="Check every" hint="Any time of day; free when nothing is new">
            <ToggleGroup
              type="single"
              value={String(cur.slackMinutes ?? 2)}
              onValueChange={(v) => v && void save({ slackMinutes: Number(v) })}
              disabled={saving}
              spacing={0}
              aria-label="Slack interval"
              className="w-full rounded-lg bg-muted p-1"
            >
              {withCurrent([2, 5, 10, 30] as readonly number[], cur.slackMinutes ?? 2)
                .sort((a, b) => a - b)
                .map((m) => (
                  <ToggleGroupItem key={m} value={String(m)} className={segItem}>
                    {SCAN_EVERY_LABELS[m] ?? `${m}m`}
                  </ToggleGroupItem>
                ))}
            </ToggleGroup>
          </Stacked>
          <Stacked label="Model" hint="Sorts only the conversations with new messages, from a short digest (no tools)">
            <ModelPick value={cur.slackModel ?? 'haiku'} options={withCurrent(INBOX_MODELS as readonly string[], cur.slackModel ?? 'haiku')} disabled={saving} onChange={(slackModel) => void save({ slackModel })} label="Slack model" />
          </Stacked>
          <RulesEditor
            key={`slack:${cur.slackRules ?? ''}`}
            label="Your rules"
            hintOwn="Added to the model's instructions (they win over its defaults)"
            hintDefault="Optional: e.g. which channels never need you, who always does"
            value={cur.slackRules ?? null}
            fallback=""
            disabled={saving}
            onSave={(slackRules) => save({ slackRules })}
          />
        </Section>
      ) : null}
      <Section title={poller ? 'Email scan' : 'Slack & email scan'}>
        {cur.comms != null ? (
          <div className="flex items-center justify-between gap-4 py-3">
            <div>
              <div className="text-sm">{poller ? 'Scan email' : 'Scan Slack & email'}</div>
              <div className="text-xs text-dimmer">Through the claude.ai connectors; off: no connector scan</div>
            </div>
            <Switch checked={comms} disabled={saving} onCheckedChange={(v) => void save({ comms: v })} aria-label="Scan Slack and email" />
          </div>
        ) : null}
        <Stacked label="Every" hint={`On ${data?.host}; one model call with tools per scan`}>
          <ToggleGroup
            type="single"
            value={String(cur.scanMinutes)}
            onValueChange={(v) => v && void save({ scanMinutes: Number(v) })}
            disabled={saving || !comms}
            spacing={0}
            aria-label="Scan interval"
            className="w-full rounded-lg bg-muted p-1"
          >
            {withCurrent(SCAN_EVERY as readonly number[], cur.scanMinutes)
              .sort((a, b) => a - b)
              .map((m) => (
                <ToggleGroupItem key={m} value={String(m)} className={segItem}>
                  {SCAN_EVERY_LABELS[m] ?? `${m}m`}
                </ToggleGroupItem>
              ))}
          </ToggleGroup>
        </Stacked>
        <Stacked label="Between" hint="Local time on the inbox host; outside it only Scan now scans">
          <div className="flex items-center gap-2 text-sm">
            <select aria-label="From" value={from} disabled={saving} className={select} onChange={(e) => void save({ workHours: [Number(e.target.value), to] })}>
              {HOURS.filter((h) => h < to).map((h) => (
                <option key={h} value={h}>
                  {String(h).padStart(2, '0')}:00
                </option>
              ))}
            </select>
            <span className="text-dimmer">–</span>
            <select aria-label="To" value={to} disabled={saving} className={select} onChange={(e) => void save({ workHours: [from, Number(e.target.value)] })}>
              {HOURS.filter((h) => h > from).map((h) => (
                <option key={h} value={h}>
                  {String(h).padStart(2, '0')}:00
                </option>
              ))}
            </select>
          </div>
        </Stacked>
        <Stacked label="On">
          <ToggleGroup
            type="multiple"
            value={cur.workDays.map(String)}
            onValueChange={(v) => v.length && void save({ workDays: v.map(Number) })}
            disabled={saving}
            spacing={0}
            aria-label="Scan days"
            className="w-full rounded-lg bg-muted p-1"
          >
            {[1, 2, 3, 4, 5, 6, 0].map((d) => (
              <ToggleGroupItem key={d} value={String(d)} className={segItem}>
                {WEEKDAYS[d]}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        </Stacked>
        {cur.model ? (
          <Stacked label="Model" hint="It reads with tools, turn by turn: Sonnet costs several times Haiku here">
            <ModelPick value={cur.model} options={withCurrent(INBOX_MODELS as readonly string[], cur.model)} disabled={saving} onChange={(model) => void save({ model })} label="Scan model" />
          </Stacked>
        ) : null}
        {cur.defaultScanRules ? (
          <RulesEditor
            key={`scan:${cur.scanRules ?? ''}`}
            label="Rules"
            hintOwn="Your own rules (the read-only rule, the time window and the answer format stay fixed)"
            hintDefault="The default rules; edit to change what counts and how answered threads are told apart"
            value={cur.scanRules ?? null}
            fallback={cur.defaultScanRules}
            disabled={saving}
            onSave={(scanRules) => save({ scanRules })}
          />
        ) : null}
      </Section>
      {cur.briefModel ? (
        <Section title="Brief">
          <Stacked label="Model">
            <ModelPick value={cur.briefModel} options={withCurrent(INBOX_MODELS as readonly string[], cur.briefModel)} disabled={saving} onChange={(briefModel) => void save({ briefModel })} label="Brief model" />
          </Stacked>
          <Stacked label="At most every" hint="Only when the list changed; outside work hours once a day">
            <ToggleGroup
              type="single"
              value={String(cur.briefMinutes)}
              onValueChange={(v) => v && void save({ briefMinutes: Number(v) })}
              disabled={saving}
              spacing={0}
              aria-label="Brief interval"
              className="w-full rounded-lg bg-muted p-1"
            >
              {withCurrent(BRIEF_EVERY as readonly number[], cur.briefMinutes)
                .sort((a, b) => a - b)
                .map((m) => (
                  <ToggleGroupItem key={m} value={String(m)} className={segItem}>
                    {SCAN_EVERY_LABELS[m] ?? `${m}m`}
                  </ToggleGroupItem>
                ))}
            </ToggleGroup>
          </Stacked>
        </Section>
      ) : null}
      {error ? <p className="py-2 text-xs text-status-error">{error}</p> : null}
      {data?.usage ? <InboxUsagePanel usage={data.usage} /> : null}
    </>
  )
}

function ModelPick({ value, options, disabled, onChange, label }: { value: string; options: string[]; disabled: boolean; onChange: (v: string) => void; label: string }) {
  return (
    <ToggleGroup
      type="single"
      value={value}
      onValueChange={(v) => v && v !== value && onChange(v)}
      disabled={disabled}
      spacing={0}
      aria-label={label}
      className="w-full rounded-lg bg-muted p-1"
    >
      {options.map((m) => (
        <ToggleGroupItem key={m} value={m} className={cn(segItem, 'capitalize')}>
          {m}
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  )
}

/** Editable model rules (the scan's, or the Slack sort's extra ones). Empty or the fallback = the default (null). */
function RulesEditor({
  label,
  hintOwn,
  hintDefault,
  value,
  fallback,
  disabled,
  onSave,
}: {
  label: string
  hintOwn: string
  hintDefault: string
  value: string | null
  fallback: string
  disabled: boolean
  onSave: (v: string | null) => Promise<void>
}) {
  const [draft, setDraft] = useState(value ?? fallback)
  const dirty = draft.trim() !== (value ?? fallback).trim()
  return (
    <Stacked label={label} hint={value ? hintOwn : hintDefault}>
      <Textarea value={draft} onChange={(e) => setDraft(e.target.value)} disabled={disabled} className="max-h-96 font-mono text-xs" aria-label={label} />
      <div className="flex gap-2">
        <Button size="sm" disabled={disabled || !dirty} onClick={() => void onSave(draft)}>
          Save
        </Button>
        {dirty ? (
          <Button size="sm" variant="ghost" disabled={disabled} onClick={() => setDraft(value ?? fallback)}>
            Cancel
          </Button>
        ) : null}
        {value ? (
          <Button size="sm" variant="ghost" disabled={disabled} onClick={() => void onSave(null)}>
            {fallback ? 'Reset to default' : 'Clear'}
          </Button>
        ) : null}
      </div>
    </Stacked>
  )
}

const fmtTokens = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n))
const fmtUsd = (n: number) => `$${n < 1 ? n.toFixed(3) : n.toFixed(2)}`
const allTokens = (t: InboxUsageTotals) => t.input + t.output + t.cacheRead + t.cacheWrite

/** What the inbox's own model calls spent: today, 7 and 30 days, and the last calls. */
function InboxUsagePanel({ usage }: { usage: InboxUsage }) {
  const spans: [string, InboxUsageSpan][] = [
    ['Today', usage.today],
    ['7 days', usage.week],
    ['30 days', usage.month],
  ]
  const hasSlack = Boolean(usage.month.slack?.runs)
  return (
    <Section title="Usage">
      <p className="pt-2 text-xs text-dimmer">Tokens as Claude Code reports them (cache reads included); cost is its API-price estimate — on a subscription it counts against your limits instead.</p>
      <table className="my-2 w-full text-sm tabular-nums">
        <thead>
          <tr className="text-left text-xs text-dimmer">
            <th className="py-1 font-normal" />
            <th className="py-1 text-right font-normal">Scans</th>
            {hasSlack ? <th className="py-1 text-right font-normal">Slack</th> : null}
            <th className="py-1 text-right font-normal">Briefs</th>
            <th className="py-1 text-right font-normal">Tokens</th>
            <th className="py-1 text-right font-normal">Output</th>
            <th className="py-1 text-right font-normal">Cost</th>
          </tr>
        </thead>
        <tbody>
          {spans.map(([label, s]) => (
            <tr key={label} className="border-t border-border/60">
              <td className="py-1.5">{label}</td>
              <td className="py-1.5 text-right">{s.scan.runs}</td>
              {hasSlack ? <td className="py-1.5 text-right">{s.slack?.runs ?? 0}</td> : null}
              <td className="py-1.5 text-right">{s.brief.runs}</td>
              <td className="py-1.5 text-right">{fmtTokens(allTokens(s.total))}</td>
              <td className="py-1.5 text-right">{fmtTokens(s.total.output)}</td>
              <td className="py-1.5 text-right">{fmtUsd(s.total.costUsd)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {usage.runs.length ? (
        <details className="py-2 text-xs">
          <summary className="cursor-pointer text-dimmer">Last {usage.runs.length} calls</summary>
          <ul className="mt-2 space-y-1 tabular-nums">
            {usage.runs.map((r, i) => (
              <li key={`${r.at}-${i}`} className="flex gap-2">
                <span className="w-24 shrink-0 text-dimmer">{new Date(r.at).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })}</span>
                <span className="w-10 shrink-0">{r.kind}</span>
                <span className="w-14 shrink-0 text-dimmer">{r.model}</span>
                <span className="w-14 shrink-0 text-right">{fmtTokens((r.input ?? 0) + (r.output ?? 0) + (r.cacheRead ?? 0) + (r.cacheWrite ?? 0))}</span>
                <span className="w-14 shrink-0 text-right">{r.costUsd != null ? fmtUsd(r.costUsd) : '–'}</span>
                <span className="text-dimmer">{r.durationMs != null ? `${Math.round(r.durationMs / 1000)}s` : ''}{r.turns ? ` · ${r.turns} turns` : ''}{r.ok ? '' : ' · failed'}</span>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </Section>
  )
}

function Stacked({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <div className="space-y-2 py-3">
      <div>
        <div className="text-sm">{label}</div>
        {hint ? <div className="text-xs text-dimmer">{hint}</div> : null}
      </div>
      {children}
    </div>
  )
}

const PROBES = ['100vh', '100lvh', '100svh', '100dvh', 'var(--app-h)'] as const

/** Viewport numbers (for layout bugs on phones / home-screen apps): what the browser reports. */
function ViewportInfo() {
  const [lines, setLines] = useState<string[]>([])
  const [outline, setOutline] = useState(false)
  useEffect(() => {
    const measure = () => {
      const probe = (css: Partial<CSSStyleDeclaration>) => {
        const el = document.createElement('div')
        Object.assign(el.style, { position: 'fixed', visibility: 'hidden', pointerEvents: 'none', left: '0', top: '0', width: '1px' }, css)
        document.body.appendChild(el)
        const r = el.getBoundingClientRect()
        const cs = getComputedStyle(el)
        el.remove()
        return { h: Math.round(r.height), top: Math.round(r.top), cs }
      }
      const inset = probe({ bottom: '0' })
      const safe = probe({ paddingTop: 'env(safe-area-inset-top)', paddingBottom: 'env(safe-area-inset-bottom)', height: '0' }).cs
      const vv = window.visualViewport
      const nav = navigator as Navigator & { standalone?: boolean }
      setLines([
        `standalone ${nav.standalone === true || window.matchMedia('(display-mode: standalone)').matches}`,
        `screen ${screen.width}×${screen.height} · dpr ${window.devicePixelRatio}`,
        `inner ${window.innerWidth}×${window.innerHeight} · client ${document.documentElement.clientHeight}`,
        `visualViewport ${vv ? `${Math.round(vv.height)} @${Math.round(vv.offsetTop)}` : '—'}`,
        `fixed inset-0 ${inset.h} @${inset.top}`,
        ...PROBES.map((v) => `${v} ${probe({ height: v }).h}`),
        `safe top ${safe.paddingTop} · bottom ${safe.paddingBottom}`,
      ])
    }
    measure()
    window.addEventListener('resize', measure)
    window.visualViewport?.addEventListener('resize', measure)
    return () => {
      window.removeEventListener('resize', measure)
      window.visualViewport?.removeEventListener('resize', measure)
    }
  }, [])
  return (
    <details className="pt-4 text-xs text-dimmer">
      <summary className="cursor-pointer">Viewport diagnostics</summary>
      <pre className="pt-2 font-mono text-[0.6875rem] leading-relaxed whitespace-pre-wrap">{lines.join('\n')}</pre>
      <label className="flex items-center gap-2 pt-1">
        <Switch checked={outline} onCheckedChange={setOutline} aria-label="Show viewport outlines" />
        Outlines: red = fixed inset-0, blue = app height
      </label>
      {outline ? (
        <>
          <div aria-hidden className="pointer-events-none fixed inset-0 z-[100] border-4 border-red-500" />
          <div aria-hidden className="pointer-events-none fixed inset-x-6 top-0 z-[100] h-app border-4 border-blue-500" />
        </>
      ) : null}
    </details>
  )
}

/**
 * Connection status: how fresh the list is (the list header only shows a ⚠ on trouble). Which
 * hosts answer is on Settings → Hosts; a count of unreachable ones links there.
 */
function FleetStatus() {
  const now = useNow(5_000)
  const { note, hosts } = useSessionList(now)
  const down = hosts.filter((h) => h.ok === false).length
  return (
    <Section title="Status">
      <div className="flex min-h-12 items-center justify-between gap-3 py-2">
        <div className="text-sm">Session list</div>
        <div className={cn('text-right text-xs tabular-nums', note.error ? 'text-destructive' : 'text-dimmer')} aria-live="polite">
          {note.text || '—'}
        </div>
      </div>
      <a href="#/settings/hosts" className="flex min-h-12 items-center justify-between gap-3 py-2 hover:bg-muted/40">
        <div className="text-sm">Hosts</div>
        <div className={cn('flex items-center gap-1 text-right text-xs', down ? 'text-destructive' : 'text-dimmer')}>
          {down ? `${down} of ${hosts.length} unreachable` : `${hosts.length} answering`}
          <ChevronRightIcon className="size-4 text-dimmer" />
        </div>
      </a>
    </Section>
  )
}
