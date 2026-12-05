// Voice mode across sessions, for this page (lib/voiceQueue.ts): each voice-mode session's
// reading queue, the session on screen (the only one that speaks), and the `replied_at` the user
// last saw of each other one. A tiny module store: it outlives the session screen, so replies
// still waiting when the user hops to another session are read when they come back.
import { useSyncExternalStore } from 'react'

import type { VoiceTrack } from '@/lib/voiceQueue'

interface VoiceQueues {
  tracks: ReadonlyMap<string, VoiceTrack>
  /** Key `host/session_id` → its `replied_at` the user had seen (null: none yet). */
  seen: ReadonlyMap<string, number | null>
  /** The session whose screen is open, or null. */
  onScreen: string | null
}

let state: VoiceQueues = { tracks: new Map(), seen: new Map(), onScreen: null }
const listeners = new Set<() => void>()

function update(next: Partial<VoiceQueues>) {
  state = { ...state, ...next }
  for (const l of listeners) l()
}
function subscribe(l: () => void) {
  listeners.add(l)
  return () => void listeners.delete(l)
}
const snapshot = () => state

export function useVoiceQueues(): VoiceQueues {
  return useSyncExternalStore(subscribe, snapshot)
}

export const voiceQueues = {
  track: (key: string): VoiceTrack | undefined => state.tracks.get(key),
  setTrack(key: string, track: VoiceTrack | null) {
    const cur = state.tracks.get(key)
    if (track === cur || (!track && !cur)) return
    const tracks = new Map(state.tracks)
    if (track) tracks.set(key, track)
    else tracks.delete(key)
    update({ tracks })
  },
  /** Apply `fn` to the current track, if there is one. */
  edit(key: string, fn: (t: VoiceTrack) => VoiceTrack) {
    const cur = state.tracks.get(key)
    if (cur) voiceQueues.setTrack(key, fn(cur))
  },
  seen: (key: string): number | null | undefined => (state.seen.has(key) ? state.seen.get(key) : undefined),
  setSeen(key: string, at: number | null | undefined) {
    if (at === undefined ? !state.seen.has(key) : state.seen.get(key) === at && state.seen.has(key)) return
    const seen = new Map(state.seen)
    if (at === undefined) seen.delete(key)
    else seen.set(key, at)
    update({ seen })
  },
  setOnScreen(key: string | null) {
    if (state.onScreen !== key) update({ onScreen: key })
  },
  onScreen: () => state.onScreen,
}
