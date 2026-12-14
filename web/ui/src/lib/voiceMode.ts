// Voice mode for any session (#/s/:host/:id): the composer gives way to a big mic, every message
// goes out tagged VOICE_TAG, and each new final reply is queued and read aloud in order
// (lib/voiceQueue.ts). The session learns the rules from the brief sent when voice mode turns
// on; the tag on every message keeps them in force (and survives a compaction that drops the
// brief). Untagged messages: normal replies.

/** Marks a message as spoken (speech-to-text) and asks for a reply fit to be read aloud. */
export const VOICE_TAG = '[voice mode]'

/** Sent once when voice mode turns on: how to answer while it lasts. */
export const VOICE_BRIEF = `${VOICE_TAG} The user is in voice mode: they talk to you by voice (speech-to-text, so words may be misheard) and hear your final reply read aloud. They want a conversation: short spoken answers, in their language, and you staying available while real work runs in the background. Reply with one short sentence that you're ready.`

/** `text` as it goes out in voice mode: tagged once. */
export function tagVoice(text: string): string {
  const t = text.trim()
  if (!t || t.startsWith(VOICE_TAG)) return t
  return `${VOICE_TAG} ${t}`
}

/** localStorage key of a session's voice mode (on this device). */
export const voiceModeKey = (host: string, id: string) => `fleet.voiceMode.${host}/${id}`
