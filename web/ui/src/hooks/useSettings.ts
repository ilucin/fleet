import { createContext, useContext } from 'react'

import type { Feature, FeatureId, ModelOption, QuickReply, SessionKey } from '@/api/types'
import { DEFAULT_MODELS } from '@/lib/models'
import type { SetupInfo } from '@/lib/setup'

export interface SettingsState {
  /** This host's name (null until /api/settings answered). */
  self: string | null
  /** Every configured host name (self + peers). */
  hosts: string[]
  /** Composer text chips (config `web.quickReplies`). */
  quickReplies: QuickReply[]
  /** This server's `web.uploads.maxMB` (null: unknown — the target host enforces its own). */
  uploadMaxMB: number | null
  /** New session model picker (config `web.models`). */
  models: ModelOption[]
  /** This server can transcribe (a speech-to-text key): the operator's mic. */
  voice: boolean
  /** Dictation is on: the composer's and new-session prompt's mic (voice && the `dictation` feature). */
  dictation: boolean
  /** The optional features (Settings, Features group: a page each); `active` = it runs on this server. */
  features: Feature[]
  /** This server reads replies aloud (POST /api/speak) and runs the voice operator. */
  speak: boolean
  operator: boolean
  /** This server keeps voice memos (/api/memos). */
  memos: boolean
  /** Live voice (the opt-in `live` feature): hands-free talk with a session. */
  live: boolean
  /** The Inbox module (the `inbox` feature). */
  inbox: boolean
  /** VS Code in Fleet (the `code` feature). */
  code: boolean
  /** Lanes (the `lanes` feature): Group by Lane, the lane picker, Settings → Lanes. */
  lanes: boolean
  /** Architecture maps (the `architectures` feature): the Architecture screen, the reviewer's map view. */
  architectures: boolean
  /** Session stacks (the `stacks` feature): stack columns and groups, the stack bar, sheet and siblings. */
  stacks: boolean
  /** Slack connections (the `slack` feature). */
  slack: boolean
  /** GitHub (the `github` feature): Pull requests, PR chips and reviews, GitHub connections. */
  github: boolean
  /** Where the Focus toggle runs `focus` (config `web.focus.host`; null: no toggle). */
  focusHost: string | null
  /** What this machine lacks, with the prompt for a coding agent (the setup screen). */
  setup: SetupInfo
  loaded: boolean
}

export const DEFAULT_QUICK_REPLIES: QuickReply[] = [
  { label: 'Continue', text: 'Continue.' },
  { label: 'Yes', text: 'Yes' },
  { label: 'No', text: 'No' },
  { label: '1', text: '1' },
  { label: '2', text: '2' },
]

/** Key chips are built in (not configurable). */
export const QUICK_KEYS: { label: string; key: SessionKey }[] = [
  { label: 'Esc', key: 'Escape' },
  { label: '↵', key: 'Enter' },
  { label: '↑', key: 'Up' },
  { label: '↓', key: 'Down' },
]

export const DEFAULT_SETTINGS: SettingsState = { self: null, hosts: [], quickReplies: DEFAULT_QUICK_REPLIES, uploadMaxMB: null, models: DEFAULT_MODELS, voice: false, dictation: false, features: [], speak: false, operator: false, memos: false, live: false, inbox: false, code: false, lanes: true, architectures: true, stacks: true, slack: true, github: true, focusHost: null, setup: { problems: [], prompt: null }, loaded: false }

export const SettingsContext = createContext<SettingsState>(DEFAULT_SETTINGS)

export function useSettings(): SettingsState {
  return useContext(SettingsContext)
}

/**
 * Is an optional feature active on this server? An older server sends no features: then it is
 * active as before the switches existed (`legacy`, the server's own flag).
 */
export function featureActive(features: Feature[] | undefined, id: FeatureId, legacy: boolean): boolean {
  const f = features?.find((x) => x.id === id)
  return f ? f.active : legacy
}
