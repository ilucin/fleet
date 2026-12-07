// Meetings: a voice memo recording linked to one agent session, which follows the conversation as
// it is transcribed and answers when the user asks (plain/internal/features/meetings.plain).
//
// The recording lives on the web server the browser talks to (lib/memos.mjs); the session may be
// on any host. Everything the session gets goes through its prompt queue (lib/queue.mjs), reached
// with `hostApi` — this server's own API, which proxies to the session's host — so a prompt never
// lands mid-run, and the queue keeps the order: brief, transcript, ask, end.
//
// The recording's meta.json carries the link: `session` ({ host, id }), `sent` (segments the
// session has had), `linkedAt`, `finishedAt`, `summary`; lib/memos.mjs keeps `times` and `errors`
// per segment.
import { HttpError } from './http.mjs';

/** Under the queue's 8000-character limit for one prompt (util.mjs validateSendText). */
export const PROMPT_BUDGET = 7000;
const ASK_WAIT_MS = 60 * 1000;
const SUMMARY_WAIT_MS = 10 * 60 * 1000;
const SUMMARY_POLL_MS = 10 * 1000;
/** A recording with a session counts as an active meeting while it was touched this recently. */
export const ACTIVE_MS = 15 * 60 * 1000;
const QUESTION_MAX = 2000;

const p2 = (n) => String(n).padStart(2, '0');
/** Local `HH:MM:SS`. */
export function hms(ms) {
  const d = new Date(ms);
  return `${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
}

export const prefix = (rec) => `[Fleet meeting ${rec} · `;
export const transcriptHeader = (rec, from, to) => `${prefix(rec)}transcript ${from}–${to}]`;
export const askHeader = (rec) => `${prefix(rec)}ask]`;
export const endHeader = (rec) => `${prefix(rec)}end]`;
export const startHeader = (rec) => `${prefix(rec)}start]`;

/** The first prompt a linked session gets. */
export function meetingBrief(rec) {
  return [
    startHeader(rec),
    `You are now in a meeting through Fleet (recording ${rec}). People are talking, in person or on a call, and Fleet transcribes them for you.`,
    `- A message starting with \`${prefix(rec)}transcript\` brings the latest transcript lines, about every 30 seconds. The transcript is machine speech-to-text with mistakes and no speaker names: read it from context, and use the right names and terms in your answers and in the summary.`,
    '- While you only get transcript, you are listening. Research what is discussed in the background (subagents or background tasks), never in your own turn, so you stay free to answer at once. Write no files and change nothing.',
    '- Be proactive: the user reads your replies on screen during the meeting. When you have something worth their attention — a fact or number your research found, a correction of something said, a risk, an open question nobody answered, a link to earlier work — say it unasked, in one or two short sentences in the meeting\'s language. Otherwise reply with one short line: `listening`, or `looking into <topic>`. Do not repeat a remark you already made.',
    `- A message starting with \`${askHeader(rec)}\` means the user wants you now: answer its \`Question:\` line (the transcript lines before it are the context). Without a \`Question:\` line, answer what was just said: the last question put to you or to the room, else give your view on the topic of the last lines. Answer in the meeting's language, briefly and in plain sentences: your answer is read aloud to the room.`,
    `- A message starting with \`${endHeader(rec)}\` ends the meeting: reply with a summary and the action items, each with its owner when one was named. That reply is saved with the meeting's transcript.`,
    'Reply `listening` now.',
  ].join('\n');
}

/** One transcript line: `{ start, end, text }` (times as `HH:MM:SS`). */
const lineText = (l) => `[${l.start}] ${l.text}`;
const collapse = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

/** The lines (and their header's span) of a queued transcript prompt of `rec`, or null. */
export function parseTranscriptPrompt(rec, text) {
  const head = new RegExp(`^${escapeRe(prefix(rec))}transcript (\\S+)–(\\S+)\\]\\n?`).exec(text);
  if (!head) return null;
  const lines = [];
  for (const raw of text.slice(head[0].length).split('\n')) {
    const m = /^\[(\d{2}:\d{2}:\d{2})\] (.*)$/.exec(raw);
    if (m) lines.push({ start: m[1], end: m[1], text: m[2] });
  }
  if (lines.length) lines[lines.length - 1].end = head[2];
  return { from: head[1], to: head[2], lines };
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Lines → pieces whose text (with a header of `reserve` chars) stays within the budget. */
export function chunkLines(lines, reserve = 120, budget = PROMPT_BUDGET) {
  const out = [];
  let cur = [];
  let len = reserve;
  for (const l of lines) {
    let t = lineText(l);
    if (t.length + reserve > budget) t = `${t.slice(0, budget - reserve - 1)}…`;
    const item = { ...l, text: t.slice(l.start.length + 3) };
    if (cur.length && len + t.length + 1 > budget) {
      out.push(cur);
      cur = [];
      len = reserve;
    }
    cur.push(item);
    len += t.length + 1;
  }
  if (cur.length) out.push(cur);
  return out;
}

export const transcriptPrompt = (rec, lines) => [transcriptHeader(rec, lines[0].start, lines[lines.length - 1].end), ...lines.map(lineText)].join('\n');
export const askPrompt = (rec, lines, question) => [askHeader(rec), ...lines.map(lineText), ...(question ? [`Question: ${question}`] : [])].join('\n');
export const endPrompt = (rec, lines) => [endHeader(rec), ...lines.map(lineText)].join('\n');

/**
 * @param {object} deps
 *   store   from lib/memos.mjs: readMeta(rec), updateMeta(rec, fn), segments(rec), listMetas(),
 *           setSummary(rec, text)
 *   hostApi (method, pathname, body?) → { status, body } — this server's API (set later, setHostApi)
 */
export function createMeetings({ store, hostApi = null, now = Date.now, log = () => {}, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), askWaitMs = ASK_WAIT_MS, summaryWaitMs = SUMMARY_WAIT_MS, summaryPollMs = SUMMARY_POLL_MS }) {
  let api = hostApi;
  // One change of a meeting's prompts at a time (link, push, ask, end).
  const chains = new Map();
  const locked = (rec, fn) => {
    const prev = chains.get(rec) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    chains.set(rec, next);
    next.finally(() => chains.get(rec) === next && chains.delete(rec)).catch(() => {});
    return next;
  };

  async function call(method, pathname, body) {
    if (!api) throw new HttpError('meetings are not wired to the API yet', 503);
    const r = await api(method, pathname, body);
    if (r.status >= 400) throw new HttpError(r.body?.error || `HTTP ${r.status}`, r.status);
    return r.body;
  }
  const qpath = (s) => `/api/hosts/${encodeURIComponent(s.host)}/sessions/${encodeURIComponent(s.id)}/queue`;

  /** The session's waiting transcript prompts of `rec`, oldest first. */
  async function waiting(session, rec) {
    const q = await call('GET', qpath(session));
    return (q.items ?? []).filter((it) => typeof it.text === 'string' && it.text.startsWith(`${prefix(rec)}transcript `));
  }

  /** Take the waiting transcript prompts out of the queue; their lines come back. */
  async function takeWaiting(session, rec) {
    const lines = [];
    for (const it of await waiting(session, rec)) {
      await call('DELETE', `${qpath(session)}/${encodeURIComponent(it.id)}`);
      lines.push(...(parseTranscriptPrompt(rec, it.text)?.lines ?? []));
    }
    return lines;
  }

  /** Lines → the queue as transcript prompts: added to the waiting one while it has room. */
  async function enqueueTranscript(session, rec, lines) {
    const items = await waiting(session, rec);
    const last = items[items.length - 1];
    if (last) {
      const old = parseTranscriptPrompt(rec, last.text);
      if (old) {
        const merged = transcriptPrompt(rec, [...old.lines, ...lines]);
        if (merged.length <= PROMPT_BUDGET) {
          await call('PUT', `${qpath(session)}/${encodeURIComponent(last.id)}`, { text: merged });
          return;
        }
      }
    }
    for (const piece of chunkLines(lines)) await call('POST', qpath(session), { text: transcriptPrompt(rec, piece) });
  }

  /**
   * Lines of segments from `from`: transcribed ones in a row, and up to `through` the failed or
   * missing ones as `(not transcribed)`. → { lines, next }
   */
  function collect(segs, from, through = -1) {
    const lines = [];
    let n = from;
    for (; ; n++) {
      const s = segs[n];
      if (s?.text != null) {
        const text = collapse(s.text);
        if (text) lines.push({ start: hms(s.at), end: hms(s.end), text });
      } else if (n <= through) {
        lines.push({ start: hms(s?.at ?? now()), end: hms(s?.end ?? now()), text: '(not transcribed)' });
      } else break;
    }
    return { lines, next: n };
  }

  /** Give the session the segments transcribed since `sent`. */
  function push(rec) {
    return locked(rec, async () => {
      const meta = await store.readMeta(rec);
      if (!meta.session || meta.finishedAt) return;
      const { lines, next } = collect(await store.segments(rec), meta.sent ?? 0);
      if (next === (meta.sent ?? 0)) return;
      try {
        if (lines.length) await enqueueTranscript(meta.session, rec, lines);
      } catch (err) {
        // Gone, or its host unreachable: keep `sent`, the next segment tries again.
        log(`meetings: ${rec}: transcript to ${meta.session.host}/${meta.session.id}: ${err?.message ?? err}`);
        return;
      }
      await store.updateMeta(rec, (m) => ({ ...m, sent: next }));
    });
  }

  /** The active meeting of a session other than `rec`, if any. */
  async function activeMeetingOf(session, rec) {
    for (const { rec: other, meta } of await store.listMetas()) {
      if (other === rec || !meta.session || meta.finishedAt) continue;
      if (meta.session.host !== session.host || meta.session.id !== session.id) continue;
      const times = Object.values(meta.times ?? {}).map(Number).filter(Number.isFinite);
      const touched = Math.max(meta.linkedAt ?? 0, meta.firstSegmentAt ?? 0, ...times);
      if (now() - touched < ACTIVE_MS) return other;
    }
    return null;
  }

  /** PUT …/recordings/:rec/session { host, id } */
  async function link(rec, body = {}) {
    const host = typeof body.host === 'string' ? body.host.trim() : '';
    const id = typeof body.id === 'string' ? body.id.trim() : '';
    if (!host || !id) throw new HttpError('host and id are required', 400);
    const session = { host, id };
    const meta = await store.readMeta(rec);
    if (meta.finishedAt) throw new HttpError('this recording has ended', 409);
    await call('GET', qpath(session)); // the session exists and has a session id (else 404 / 409)
    const other = await activeMeetingOf(session, rec);
    if (other) throw new HttpError(`this session is already in meeting ${other}`, 409);
    return locked(rec, async () => {
      await store.updateMeta(rec, (m) => ({ ...m, session, sent: 0, linkedAt: now() }));
      await call('POST', qpath(session), { text: meetingBrief(rec) });
      const { lines, next } = collect(await store.segments(rec), 0);
      for (const piece of lines.length ? chunkLines(lines) : []) await call('POST', qpath(session), { text: transcriptPrompt(rec, piece) });
      await store.updateMeta(rec, (m) => ({ ...m, sent: next }));
      log(`meetings: ${rec} linked to ${host}/${id} (${next} segment${next === 1 ? '' : 's'} so far)`);
      return { rec, session, sent: next };
    });
  }

  /** POST …/recordings/:rec/ask { segment, text? } — answered at once, queued in the background. */
  async function ask(rec, body = {}) {
    const segment = body.segment;
    if (!Number.isInteger(segment) || segment < 0 || segment > 999) throw new HttpError('segment must be a segment number', 400);
    if (body.text != null && typeof body.text !== 'string') throw new HttpError('text must be a string', 400);
    const question = collapse(body.text).slice(0, QUESTION_MAX);
    const meta = await store.readMeta(rec);
    if (!meta.session) throw new HttpError('this recording has no session', 409);
    void queueAsk(rec, segment, question).catch((err) => log(`meetings: ${rec}: ask: ${err?.message ?? err}`));
    return { queued: true };
  }

  async function queueAsk(rec, segment, question) {
    // Wait for the segments up to the question (uploaded and transcribed, or failed), a minute at most.
    const deadline = now() + askWaitMs;
    for (;;) {
      const segs = await store.segments(rec);
      const meta = await store.readMeta(rec);
      let ready = true;
      for (let n = meta.sent ?? 0; n <= segment; n++) if (segs[n]?.text == null && !segs[n]?.error) ready = false;
      if (ready || now() >= deadline) break;
      await sleep(1000);
    }
    await locked(rec, async () => {
      const meta = await store.readMeta(rec);
      if (!meta.session) return;
      const session = meta.session;
      const { lines, next } = collect(await store.segments(rec), meta.sent ?? 0, segment);
      const all = [...(await takeWaiting(session, rec)), ...lines];
      const pieces = all.length ? chunkLines(all, 120 + question.length) : [[]];
      const texts = pieces.map((piece, i) => (i < pieces.length - 1 ? transcriptPrompt(rec, piece) : askPrompt(rec, piece, question)));
      // First in the queue, but after a brief that has not gone in yet.
      const q = await call('GET', qpath(session));
      const base = (q.items ?? []).filter((it) => String(it.text).startsWith(startHeader(rec))).length;
      for (const [i, text] of texts.entries()) {
        const r = await call('POST', qpath(session), { text });
        if (r.item?.id) await call('POST', `${qpath(session)}/${encodeURIComponent(r.item.id)}/move`, { to: base + i });
      }
      await store.updateMeta(rec, (m) => ({ ...m, sent: Math.max(m.sent ?? 0, next) }));
      log(`meetings: ${rec}: asked ${session.host}/${session.id} (through segment ${segment})`);
    });
  }

  /** After the memo is saved: the end prompt, then the session's reply becomes the summary. */
  function finished(rec, segments) {
    return locked(rec, async () => {
      const meta = await store.readMeta(rec);
      if (!meta.session || meta.finishedAt) return;
      await store.updateMeta(rec, (m) => ({ ...m, finishedAt: now() }));
      const session = meta.session;
      try {
        const { lines } = collect(await store.segments(rec), meta.sent ?? 0, segments - 1);
        const all = [...(await takeWaiting(session, rec)), ...lines];
        const pieces = all.length ? chunkLines(all) : [[]];
        for (const [i, piece] of pieces.entries()) {
          await call('POST', qpath(session), { text: i < pieces.length - 1 ? transcriptPrompt(rec, piece) : endPrompt(rec, piece) });
        }
        await store.updateMeta(rec, (m) => ({ ...m, sent: segments }));
      } catch (err) {
        log(`meetings: ${rec}: end prompt to ${session.host}/${session.id}: ${err?.message ?? err}`);
        return;
      }
      void watchSummary(rec, session).catch((err) => log(`meetings: ${rec}: summary: ${err?.message ?? err}`));
    });
  }

  /** The session's reply to the end prompt, once its run has ended (10 minutes at most). */
  async function watchSummary(rec, session) {
    const deadline = now() + summaryWaitMs;
    const path = `/api/hosts/${encodeURIComponent(session.host)}/sessions/${encodeURIComponent(session.id)}/messages?limit=80`;
    while (now() < deadline) {
      await sleep(summaryPollMs);
      let r;
      try {
        r = await call('GET', path);
      } catch (err) {
        if (err?.status === 404) return log(`meetings: ${rec}: the session is gone, no summary`);
        continue;
      }
      const reply = summaryReply(rec, r);
      if (reply) {
        await store.setSummary(rec, reply);
        log(`meetings: ${rec}: summary saved (${reply.length} chars)`);
        return;
      }
    }
    log(`meetings: ${rec}: no summary within ${Math.round(summaryWaitMs / 60000)} minutes`);
  }

  return {
    link,
    ask,
    push,
    finished,
    setHostApi(fn) {
      api = fn;
    },
  };
}

/** From a messages answer: the last reply after the end prompt, once the session is idle; else null. */
export function summaryReply(rec, r) {
  if (r?.status !== 'idle') return null;
  const msgs = r.messages ?? [];
  let at = -1;
  msgs.forEach((m, i) => {
    if (m.kind === 'user' && !m.queued && typeof m.text === 'string' && m.text.startsWith(endHeader(rec))) at = i;
  });
  if (at < 0) return null;
  let reply = null;
  for (const m of msgs.slice(at + 1)) {
    if (m.kind === 'user') reply = null;
    if (m.kind === 'assistant' && m.final !== false && typeof m.text === 'string' && m.text.trim()) reply = m.text.trim();
  }
  return reply;
}
