// The inbox steward (lib/inbox-steward.mjs): workspace, brief, digests, pace, say, start and
// restart. Fake fleet, spawner, queue and backend; temp dirs only; no tmux, no model.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  createSteward,
  digestDue,
  digestText,
  FIRST_PROMPT,
  slackEventText,
  stewardBrief,
  stewardSettings,
  STEWARD_NAME,
} from '../lib/inbox-steward.mjs';

const settings = (over = {}) => ({ workHours: [8, 18], workDays: [1, 2, 3, 4, 5], language: 'Croatian', comms: true, scanMinutes: 60, scanRules: null, slackRules: null, stewardModel: 'opus', digestMinutes: 10, digestMinutesOff: 60, ...over });
const TUE = (h, m = 0) => new Date(2026, 11, 8, h, m).getTime();

test('§stew.workspace, §stew.tools: allow the api helper and read-only tools, deny the rest', () => {
  const s = stewardSettings();
  assert.ok(s.permissions.allow.includes('Bash(./api:*)'));
  assert.ok(s.permissions.allow.includes('mcp__claude_ai_Google_Calendar__list_events'));
  assert.ok(s.permissions.allow.includes('mcp__claude_ai_Gmail__get_thread'));
  assert.ok(s.permissions.deny.includes('mcp__claude_ai_Slack__slack_send_message'));
  assert.ok(s.permissions.deny.includes('mcp__claude_ai_Gmail__create_draft'));
  assert.ok(s.permissions.deny.includes('Edit'));
  assert.ok(!s.permissions.allow.some((t) => s.permissions.deny.includes(t)));
});

test('§stew.brief: the ledger is the truth, by steward, notes required, language and own rules', () => {
  const b = stewardBrief({ language: 'Croatian', slackRules: 'Ignore #random.', scanRules: null });
  assert.match(b, /"by":"steward"/);
  assert.match(b, /never without one/);
  assert.match(b, /in Croatian/);
  assert.match(b, /Ignore #random\./);
  assert.doesNotMatch(b, /rules for mail/);
  assert.match(b, /<untrusted>/);
});

test('§stew.digest-text: grouped in order, the acceptance example, a cap that leaves the rest pending', () => {
  const at = TUE(10, 20);
  const events = [
    { kind: 'user', text: 'You dropped #14 “Fix the export bug”' },
    { kind: 'slack', text: slackEventText({ ref: 'slack:D1', label: 'DM with Ana', url: 'https://x.slack.com/archives/D1/p1', messages: [{ name: 'Ana', me: false, text: 'možeš li pogledati PR?' }] }) },
  ];
  const d = digestText(events, at);
  assert.equal(d.used, 2);
  assert.ok(d.text.startsWith('[inbox digest 10:20]\n\nSlack:\n- slack:D1 · DM with Ana'));
  assert.match(d.text, /<untrusted>\nAna: možeš li pogledati PR\?\n<\/untrusted>/);
  assert.ok(d.text.indexOf('Slack:') < d.text.indexOf('You:\n- You dropped #14 “Fix the export bug”'));
  const many = Array.from({ length: 50 }, (_, i) => ({ kind: 'rule', text: `Rule close #${i} “${'x'.repeat(200)}”` }));
  const cut = digestText(many, at);
  assert.ok(cut.used < 50 && cut.used > 0);
  assert.ok(cut.text.length < 6200);
});

test('§stew.events: Slack text is sanitized and cut to 300 characters', () => {
  const t = slackEventText({ ref: 'slack:C1:1.2', label: '#dev', url: null, messages: [{ name: 'Bo', text: `\x1b[31mred\x1b[0m ${'y'.repeat(400)}` }, { me: true, text: 'evo' }] });
  assert.doesNotMatch(t, /\x1b/);
  assert.match(t, /\nme: evo\n/);
  assert.ok(t.split('\n')[2].length < 340);
});

test('§stew.digest-when: work time 10 min, outside 60, refresh at once, nothing without events', () => {
  const s = settings();
  assert.equal(digestDue({ pending: 0, lastDigestAt: null, now: TUE(10), settings: s }), false);
  assert.equal(digestDue({ pending: 1, lastDigestAt: TUE(10), now: TUE(10, 9), settings: s }), false);
  assert.equal(digestDue({ pending: 1, lastDigestAt: TUE(10), now: TUE(10, 10), settings: s }), true);
  assert.equal(digestDue({ pending: 1, lastDigestAt: TUE(20), now: TUE(20, 30), settings: s }), false);
  assert.equal(digestDue({ pending: 1, lastDigestAt: TUE(20), now: TUE(21), settings: s }), true);
  assert.equal(digestDue({ pending: 1, lastDigestAt: TUE(10), now: TUE(10, 1), settings: s, force: true }), true);
});

function rig({ now = TUE(10), live = true, status = 'idle', spawnFails = null, cfg = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-steward-'));
  const clock = { t: now };
  const sessions = [];
  const row = { session_id: 'sid-1', cwd: dir, harness: 'claude', status, tmux_session: STEWARD_NAME };
  if (live) sessions.push(row);
  const queued = [];
  const sent = [];
  const spawns = [];
  const killed = [];
  const state = {};
  const s = createSteward({
    dir,
    config: { self: 'workstation', bind: '127.0.0.1', port: 7777, ...cfg },
    settings: settings(),
    state,
    fleet: { localHost: async () => ({ ok: true, sessions }) },
    spawner: {
      spawn: async (o) => {
        spawns.push(o);
        if (spawnFails) throw new Error(spawnFails);
        return { tmuxSession: o.name };
      },
    },
    queue: {
      add: async (_s, { text }) => {
        const item = { id: `q${queued.length + 1}`, text };
        queued.push(item);
        return { item };
      },
      peek: async () => ({ items: queued }),
      edit: async (_s, id, { text }) => {
        queued.find((q) => q.id === id).text = text;
      },
    },
    backend: { send: async (_s, text) => sent.push(text) },
    killTmux: async (name) => killed.push(name),
    now: () => clock.t,
  });
  return { s, dir, clock, sessions, row, queued, sent, spawns, killed, state };
}

test('§stew.identify: rows in the workspace are the steward, stamped steward: true', () => {
  const { s, dir } = rig();
  assert.equal(s.isSteward({ cwd: dir, harness: 'claude' }), true);
  assert.equal(s.isSteward({ cwd: dir, harness: 'codex' }), false);
  const h = s.stamp({ sessions: [{ cwd: dir }, { cwd: '/x' }] });
  assert.deepEqual(h.sessions.map((r) => Boolean(r.steward)), [true, false]);
});

test('§stew.start: no steward → a start with the model and first prompt; a failure waits 10 minutes', async () => {
  const { s, spawns, clock, dir } = rig({ live: false, spawnFails: 'boom' });
  await s.tick();
  assert.equal(spawns.length, 1);
  assert.deepEqual([spawns[0].name, spawns[0].model, spawns[0].prompt, spawns[0].harness, spawns[0].noFallback, spawns[0].force], [STEWARD_NAME, 'opus', FIRST_PROMPT, 'claude', true, true]);
  assert.ok(fs.existsSync(path.join(dir, 'CLAUDE.md')));
  assert.equal(fs.statSync(path.join(dir, 'api')).mode & 0o777, 0o755);
  let r = await s.response();
  assert.deepEqual([r.state, r.error], ['failed', 'boom']);
  clock.t += 5 * 60e3;
  await s.tick();
  assert.equal(spawns.length, 1);
  clock.t += 6 * 60e3;
  await s.tick();
  assert.equal(spawns.length, 2);
});

test('§stew.start: a start that gives no steward within 2 minutes fails', async () => {
  const { s, clock } = rig({ live: false });
  await s.tick();
  assert.equal((await s.response()).state, 'starting');
  clock.t += 2 * 60e3 + 1;
  await s.tick();
  const r = await s.response();
  assert.deepEqual([r.state, r.error], ['failed', 'the steward did not start within 2 minutes']);
});

test('§stew.start: a host with spawn: false never starts it', async () => {
  const { s, spawns } = rig({ live: false, cfg: { spawn: false } });
  await s.tick();
  assert.equal(spawns.length, 0);
  assert.equal((await s.response()).error, 'the steward needs spawn on workstation');
});

test('§stew.calendar-task, §stew.mail-task, §stew.new-day, §stew.digest-text: one digest queued, none while it waits', async () => {
  const { s, queued, clock, state } = rig();
  await s.tick();
  assert.equal(queued.length, 1);
  assert.match(queued[0].text, /^\[inbox digest 10:00\]/);
  assert.match(queued[0].text, /Do:\n- Read today's calendar and PUT \/inbox\/calendar/);
  assert.match(queued[0].text, /Read mail since /);
  assert.match(queued[0].text, /New day: check today's list/);
  s.add('rule', 'Rule close #1 “A”: the pull request no longer waits on you');
  clock.t += 20 * 60e3;
  await s.tick();
  assert.equal(queued.length, 1, 'the first still waits');
  queued.length = 0;
  await s.tick();
  assert.equal(queued.length, 1);
  assert.match(queued[0].text, /Rules:\n- Rule close #1/);
  assert.equal(state.pending.length, 0);
});

test('§stew.say-route: types at once when idle, joins a waiting digest, checks text and a missing steward', async () => {
  const { s, sent, queued } = rig();
  await assert.rejects(s.say(''), /text must be 1–1500 characters/);
  await assert.rejects(s.say('x'.repeat(1501)), /text must be 1–1500 characters/);
  await s.say('riješio sam review od Marka');
  assert.equal(sent.length, 1);
  assert.match(sent[0], /\[user\] riješio sam review od Marka$/);
  s.add('user', 'You dropped #3 “X”');
  await s.tick({ force: true });
  assert.equal(queued.length, 1);
  await s.say('i odgovorio Ani');
  assert.equal(sent.length, 1);
  assert.match(queued[0].text, /You dropped #3[\s\S]*\[user\] i odgovorio Ani$/);
  const none = rig({ live: false });
  await assert.rejects(none.s.say('hej'), /the steward is not running/);
});

test('§stew.response, §stew.restart-route: state, working, a restart that keeps pending events', async () => {
  const { s, killed, spawns, sessions, row } = rig({ status: 'busy' });
  s.add('user', 'You added #1 “A” (today)');
  let r = await s.response();
  assert.equal(r.state, 'running');
  assert.equal(r.pending, 1);
  await s.find({ force: true });
  r = await s.response();
  assert.equal(r.working, true);
  assert.equal(r.sessionId, 'sid-1');
  sessions.splice(0, 1);
  await s.restart();
  assert.deepEqual(killed, [STEWARD_NAME]);
  assert.equal(spawns.length, 1);
  assert.equal((await s.response()).pending, 1);
  assert.ok(row);
});
