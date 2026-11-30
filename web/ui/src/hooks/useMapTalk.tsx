import { useMemo } from 'react'

import { storage } from '@/lib/storage'
import { TALK_MARK, mapTalkBrief, mapTalkKey, stripMapTalk, withMapTalk, type MapFocus } from '@/lib/specMap'
import { FocusBanner, type TalkTarget } from '@/components/review/MapTalk'
import type { SessionTalk } from '@/screens/SessionScreen'

// Talking through the review's Map: the session chat beside it (the enrich session while it is
// live, else the reviewed one) sends every message with the map's selection in front
// (`[map focus: …]`), and the brief on how to read it ahead of the first one. Voice mode is the
// session's own (the [voice mode] tag, its brief, replies read aloud).

export interface MapTalkProps {
  /** the session whose map it is (the reviewed one) and the review's scope */
  map: { host: string; id: string; root: string | null }
  /** the session talked to */
  to: { host: string; id: string }
  focus: MapFocus | null
  onClearFocus: () => void
  /** the enrich session is live: offer to switch between it and the reviewed session */
  target: TalkTarget | null
  onTarget: (t: TalkTarget) => void
}

/** The SessionTalk for the Map's chat: focus line + owed brief on the way out, a banner with the focus and the target. */
export function useMapTalk({ map, to, focus, onClearFocus, target, onTarget }: MapTalkProps): SessionTalk {
  const key = mapTalkKey(to.host, to.id)
  const banner = useMemo(() => <FocusBanner focus={focus} onClear={onClearFocus} target={target} onTarget={onTarget} />, [focus, onClearFocus, target, onTarget])
  return useMemo<SessionTalk>(
    () => ({
      decorate: (text, { focus: withFocus }) => {
        const owed = !storage.get(key)
        if (owed && text.trim() && !text.trim().startsWith('/')) storage.set(key, '1')
        return withMapTalk(text, { focus: withFocus ? (focus?.line ?? null) : null, brief: owed ? mapTalkBrief({ id: map.id, root: map.root }) : null })
      },
      undecorate: (text) => {
        // The brief went back unsent: owe it again.
        if (text.startsWith(TALK_MARK)) storage.remove(key)
        return stripMapTalk(text)
      },
      banner,
    }),
    [key, map.id, map.root, focus, banner],
  )
}
