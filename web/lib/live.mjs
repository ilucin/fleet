// Live voice (opt-in, `web.features.live`): a meeting without the memo
// (plain/internal/features/live.plain). The browser records the user in segments of a chosen
// length and uploads them to the memo segment route; lib/meetings.mjs gives them to the session
// as transcript prompts through its queue, and answers Answer through the meeting ask route. This
// module serves /api/live/:rec/(start|hold|beat|end) and ends a Live nobody keeps alive.
import { HttpError } from './http.mjs';
import { validRecordingId } from './memos.mjs';

const SWEEP_MS = 60 * 1000;

/**
 * @param {object} deps
 *   enabled   web.features.live is `true`
 *   meetings  lib/meetings.mjs#createMeetings (null while memos are off)
 */
export function createLive({ enabled = false, meetings = null, log = () => {} }) {
  let timer = null;
  if (enabled && meetings) {
    timer = setInterval(() => void meetings.sweepLive().catch((err) => log(`live: sweep: ${err?.message ?? err}`)), SWEEP_MS);
    timer.unref?.();
  }

  /** What Live voice lacks on this server, besides its switch (§feat.missing). */
  const missing = (memosMissing = []) => (meetings ? memosMissing : ['memos switched on (web.features.memos)']);

  /** POST /api/live/:rec/:action with its JSON body. */
  async function handle(rec, action, body) {
    if (!enabled) throw new HttpError('Live voice is switched off (web.features.live)', 409);
    if (!meetings) throw new HttpError('Live voice needs memos (web.features.memos)', 409);
    if (!validRecordingId(rec)) throw new HttpError('invalid recording', 400);
    if (action === 'start') return meetings.link(rec, body ?? {}, { kind: 'live' });
    if (action === 'hold') return meetings.hold(rec, body ?? {});
    if (action === 'beat') return meetings.beat(rec);
    if (action === 'end') return meetings.endLive(rec);
    throw new HttpError('not found', 404);
  }

  return {
    enabled: Boolean(enabled),
    available: Boolean(enabled && meetings),
    missing,
    handle,
    closeAll() {
      if (timer) clearInterval(timer);
    },
  };
}
