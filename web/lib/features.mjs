// Optional features: the parts of Fleet a host can do without, in one registry. Each has a switch
// (config `web.features.<id>`: true / false; absent = on, the behaviour before the switch existed,
// except for an opt-in feature such as Live voice: absent = off)
// and requirements (keys, config, binaries). A feature is active when it is switched on and its
// requirements are met; Settings lists them all in its Features group, a page each with the switch
// on top, what the feature is for, what it still needs and its settings. The CLI owns the config:
// a switch is written with `fleet config set` and the web server reads it when it starts (a
// restart applies it).

/**
 * The registry, in the order Settings lists it. `requires` is what the feature needs, as the user
 * would set it up (shown while it is missing); `beta`: still experimental; `settings`: the config
 * keys its Settings page edits (kind: host | text | path | command | number); `optIn`: off until
 * switched on (absent = off); `whenOff`: what
 * switching it off does, here and to other features (its page says so).
 * @typedef {{ key: string, label: string, kind: 'host' | 'text' | 'path' | 'command' | 'number', placeholder?: string, hint?: string }} FeatureSetting
 * @type {{ id: string, label: string, summary: string, requires: string[], beta?: boolean, optIn?: boolean, settings?: FeatureSetting[], whenOff?: string[] }[]}
 */
export const FEATURES = [
  {
    id: 'inbox',
    label: 'Inbox',
    summary: 'One live to-do list of what waits on you: pull requests, Productive tasks, sessions, Slack and mail, with an AI brief of the day.',
    requires: [
      'inbox.host: the machine that scans (fleet config set inbox.host \'"<host>"\')',
      'on that machine, a token for at least one source: FLEET_INBOX_SLACK_TOKEN (Slack user token), a Productive API token (tasks.token / tasks.keychain) or a GitHub login (gh auth login)',
    ],
    beta: true,
    settings: [{ key: 'inbox.host', label: 'Host', kind: 'host', hint: 'The machine whose server scans (best the always-on one); the others show its inbox.' }],
  },
  {
    id: 'operator',
    label: 'Voice operator',
    summary: 'Talk to the fleet by voice: a Claude session that starts, steers and checks sessions for you and reads its replies aloud.',
    requires: ['OPENAI_TEXT_TO_SPEECH_API_KEY (spoken replies)', 'OPENAI_SPEECH_TO_TEXT_API_KEY or ELEVENLABS_API_KEY (what you say)'],
    beta: true,
  },
  {
    id: 'code',
    label: 'VS Code in Fleet',
    summary: "VS Code's web UI on a session's checkout, beside its chat (code serve-web on the session's host).",
    requires: ['VS Code (its `code` CLI) on each host that serves it'],
    beta: true,
    settings: [{ key: 'web.code.cli', label: 'code CLI', kind: 'path', placeholder: 'code (from PATH)', hint: 'Path to the VS Code CLI, when it is not on PATH.' }],
  },
  {
    id: 'dictation',
    label: 'Dictation',
    summary: 'A microphone in the composer and the new-session prompt: speak, and the transcript is typed in.',
    requires: ['OPENAI_SPEECH_TO_TEXT_API_KEY or ELEVENLABS_API_KEY'],
  },
  {
    id: 'memos',
    label: 'Meetings',
    summary: 'Record a conversation; its transcript is saved with a title as a markdown note.',
    requires: ['OPENAI_SPEECH_TO_TEXT_API_KEY or ELEVENLABS_API_KEY', 'optional: web.memos.dir, the folder the notes go to'],
    settings: [{ key: 'web.memos.dir', label: 'Notes folder', kind: 'path', placeholder: '~/.local/share/fleet/memos', hint: 'Where each memo is saved as markdown (a folder in your brain, say).' }],
  },
  {
    id: 'live',
    label: 'Live voice',
    summary: 'Hands-free talk with a session: what you say is transcribed as you talk, a fast talker answers when you pause for it, and real work goes to the session.',
    requires: ['OPENAI_SPEECH_TO_TEXT_API_KEY (live transcription runs on OpenAI Realtime)', 'claude on this host (the talker)'],
    beta: true,
    optIn: true,
    settings: [
      { key: 'web.live.model', label: 'Talker model', kind: 'text', placeholder: 'claude-sonnet-5-5', hint: 'The model that decides when to speak and answers; the session itself keeps its own.' },
      { key: 'web.live.effort', label: 'Talker effort', kind: 'text', placeholder: 'low', hint: 'low, medium, high, xhigh or max: higher thinks longer before it speaks.' },
    ],
  },
  {
    id: 'brain',
    label: 'Brain',
    summary: 'Your brain, a folder of markdown notes: browse and search it next to your sessions, and reference a note as brain:<name> in a message.',
    requires: ['web.brain.root: the notes folder (else brain_root from ~/.brainrc)'],
    settings: [
      { key: 'web.brain.root', label: 'Brain folder', kind: 'path', placeholder: 'brain_root from ~/.brainrc', hint: 'The folder of markdown notes: the explorer and brain:<name> in messages.' },
      { key: 'web.brain.name', label: 'Name', kind: 'text', placeholder: 'Brain' },
    ],
  },
  {
    id: 'focus',
    label: 'Focus mode',
    summary: 'A toggle that runs your own focus commands (do not disturb, quit distracting apps) on the machine you sit at.',
    requires: ['web.focus.host: the machine you sit at', 'web.focus.start / web.focus.stop: the commands that turn focus on and off (`{minutes}` in start: the length); optional web.focus.status'],
    settings: [
      { key: 'web.focus.host', label: 'Host', kind: 'host', hint: 'The machine you sit at: its server runs the commands (set the same on every machine).' },
      { key: 'web.focus.start', label: 'Start command', kind: 'command', placeholder: "shortcuts run 'Focus On'", hint: '{minutes} in it becomes the length.' },
      { key: 'web.focus.stop', label: 'Stop command', kind: 'command', placeholder: "shortcuts run 'Focus Off'" },
      { key: 'web.focus.status', label: 'Status command', kind: 'command', placeholder: 'optional', hint: 'Exit 0 = on. Without one, Fleet keeps the state itself.' },
      { key: 'web.focus.minutes', label: 'Minutes', kind: 'number', placeholder: '60' },
    ],
  },
  {
    id: 'beads',
    label: 'Beads',
    summary: 'The beads (bd) issues a session works on, in its details.',
    requires: ['bd on this host'],
  },
  {
    id: 'lanes',
    label: 'Lanes',
    summary: 'Every session sorted into one of your lanes (My work, Reviewing…): Group by Lane on the Board and List, a lane picker in the session header, and the lanes editor in Settings.',
    requires: ['smart grouping (web.grouping.enabled on the grouping host): its switch decides whether the grouping pass places lanes for the whole fleet'],
  },
  {
    id: 'architectures',
    label: 'Architectures',
    summary: "Architecture maps of your repos, built on this host by your own commands: the Architecture screen, a map's PR diff and an agent to talk with about it.",
    requires: ['architectures in this host\'s config: the repos a map spans and the commands that build it (below)'],
    whenOff: [
      'The Architecture screen and the diff reviewer\'s Architecture view are gone; no map is built and no agent is started to talk about one.',
      'Its routes answer 409 (the settings can still be read); the architectures config and the built maps are kept.',
    ],
  },
  {
    id: 'stacks',
    label: 'Session stacks',
    summary: 'Sibling sessions that share one brief: stack columns on the Board and List, the stack bar and sheet, sibling sessions, and the background sync that keeps every member told.',
    requires: ['the fleet CLI on this host (fleet stack); optional stacks.enabled / stacks.model for the generated lead prompt'],
    whenOff: [
      'Board and List show every session on its own: no stack columns or stack groups, lane columns included.',
      'No stack bar, Stack sheet, sibling sessions or "Add to a stack" actions; the background sync, and the sibling reports it sends, stop.',
      'Its write routes answer 409; the stacks and their settings are kept (fleet stack on the command line still works).',
    ],
  },
  {
    id: 'slack',
    label: 'Slack',
    summary: 'A session follows a Slack thread: replies are typed in, a mention can start a session, and the owner hears about blocked sessions, host load and usage limits.',
    requires: ['slack.host: the machine that runs the bridge', 'on that machine, SLACK_BOT_TOKEN and SLACK_APP_TOKEN (env or Keychain)'],
    settings: [{ key: 'slack.host', label: 'Bridge host', kind: 'host', hint: 'The machine whose server runs the Slack bridge (best the always-on one); the others proxy to it.' }],
    whenOff: [
      'Connections, the session details and New session offer no Slack; session rows show no Slack chip.',
      'This server runs no bridge: no Socket Mode, no session started from a mention, and no DMs to the owner about blocked sessions, host load or usage limits.',
      'Resident bots (on.slack) are left alone; its routes and sessions started linked to Slack answer 409; the links and the slack config are kept.',
    ],
  },
  {
    id: 'github',
    label: 'GitHub',
    summary: "Pull requests that need you (the Pull requests screen and the PR on a session's row), reviewing a PR without a session, and GitHub connections: a session follows a pull request.",
    requires: ['gh on this host, logged in (gh auth login)', 'optional: github.host, the machine whose gh account follows pull requests (GitHub connections)'],
    settings: [{ key: 'github.host', label: 'Connections host', kind: 'host', hint: 'The machine whose server follows pull requests as its gh account; the others proxy to it.' }],
    whenOff: [
      'No Pull requests screen, PR on session rows, PR review or GitHub connections; the diff reviewer diffs checkouts only.',
      'Nothing is read from GitHub here: no PR list, no PR states in briefs, no connections bridge, and the Inbox reads no pull requests.',
      'Lanes get no PR hints, so `pr` lane rules never match, and smart grouping reads no PR list.',
      'Its routes answer 409; the PR cache, review notes, connections and the github config are kept.',
    ],
  },
];

export const FEATURE_IDS = FEATURES.map((f) => f.id);

/**
 * Why a route of a switched-off feature refuses (409), per feature id. The feature's stored data
 * and config stay as they are, for when it is switched on again.
 */
export const FEATURE_OFF = Object.freeze({
  architectures: 'architectures are switched off (web.features.architectures)',
  stacks: 'session stacks are switched off (web.features.stacks)',
  slack: 'Slack is switched off (web.features.slack)',
  github: 'GitHub is switched off (web.features.github)',
  live: 'Live voice is switched off (web.features.live)',
});

/** Old feature ids still read from the config: `notes` is now `brain`. */
const FEATURE_ALIASES = { notes: 'brain' };

/**
 * `web.features` → { [id]: boolean } (only the ids set). Throws on a non-object, an unknown id or
 * a non-boolean value, like the rest of the config.
 */
export function featureSwitches(raw) {
  if (raw == null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('config.web.features must be an object { <feature>: true | false }');
  const out = {};
  for (const [key, on] of Object.entries(raw)) {
    const id = FEATURE_ALIASES[key] ?? key;
    if (!FEATURE_IDS.includes(id)) throw new Error(`config.web.features.${key}: unknown feature (known: ${FEATURE_IDS.join(', ')})`);
    if (typeof on !== 'boolean') throw new Error(`config.web.features.${key} must be true or false`);
    // The current id wins over its old name when both are set.
    if (key !== id && id in raw) continue;
    out[id] = on;
  }
  return out;
}

/** The opt-in features: off until their switch is set to true. */
const OPT_IN = new Set(FEATURES.filter((f) => f.optIn).map((f) => f.id));

/** Is the feature switched on? Absent = on, except for an opt-in feature (absent = off). */
export const featureOn = (switches, id) => (OPT_IN.has(id) ? switches?.[id] === true : switches?.[id] !== false);

/**
 * The registry as Settings shows it. `missing` = { [id]: string[] }, the requirements this host
 * still lacks (empty or absent: met); `raw`: the config file as written, for the settings' values.
 * → [{ id, label, summary, requires, beta, enabled, ready, active, missing, settings: [{ …, value }], whenOff }]
 */
export function featuresView(switches, missing = {}, raw = {}) {
  return FEATURES.map((f) => {
    const lacks = missing[f.id] ?? [];
    const enabled = featureOn(switches, f.id);
    const settings = (f.settings ?? []).map((st) => ({ ...st, value: settingValue(raw, st.key) }));
    return { id: f.id, label: f.label, summary: f.summary, requires: f.requires, beta: f.beta === true, enabled, ready: lacks.length === 0, active: enabled && lacks.length === 0, missing: lacks, settings, whenOff: f.whenOff ?? [] };
  });
}

/** A dotted key's value in the raw config (`web.brain.*` falls back to `web.notes.*`, its old name). */
export function settingValue(raw, key) {
  const get = (k) => k.split('.').reduce((o, p) => (o && typeof o === 'object' ? o[p] : undefined), raw);
  const v = get(key) ?? (key.startsWith('web.brain.') && raw?.web?.brain == null ? get(`web.notes.${key.slice('web.brain.'.length)}`) : undefined);
  return v === undefined ? null : v;
}

/**
 * A feature page's settings save: `values` = { <key>: value | null } for one feature's settings → the
 * writes `{ ok: [[key, value], …] }` or `{ error }`. Text is trimmed and '' clears a key (null);
 * a number must be a whole number. The full config check runs after (normalizeConfig).
 */
export function checkFeatureSettings(id, values) {
  const f = FEATURES.find((x) => x.id === id);
  if (!f) return { error: `unknown feature: ${id}` };
  if (!values || typeof values !== 'object' || Array.isArray(values)) return { error: 'values must be an object { <key>: value }' };
  const out = [];
  for (const [key, v] of Object.entries(values)) {
    const st = (f.settings ?? []).find((x) => x.key === key);
    if (!st) return { error: `${key} is not a setting of ${f.label}` };
    if (v == null || (typeof v === 'string' && !v.trim())) {
      out.push([key, null]);
    } else if (st.kind === 'number') {
      const n = typeof v === 'number' ? v : Number(String(v).trim());
      if (!Number.isInteger(n)) return { error: `${st.label} must be a whole number` };
      out.push([key, n]);
    } else {
      if (typeof v !== 'string') return { error: `${st.label} must be text` };
      out.push([key, v.trim()]);
    }
  }
  if (!out.length) return { error: 'nothing to change' };
  return { ok: out };
}

/** A copy of `raw` with the writes applied (dotted keys; null deletes). */
export function withSettings(raw, writes) {
  const next = structuredClone(raw ?? {});
  for (const [key, value] of writes) {
    const parts = key.split('.');
    let o = next;
    for (const p of parts.slice(0, -1)) {
      if (!o[p] || typeof o[p] !== 'object' || Array.isArray(o[p])) o[p] = {};
      o = o[p];
    }
    if (value === null) delete o[parts.at(-1)];
    else o[parts.at(-1)] = value;
  }
  return next;
}
