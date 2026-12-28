// The inbox steward (lib/inbox-steward.mjs): workspace, brief, digests, pace, say, start and
// restart. Fake fleet, spawner, queue and backend; temp dirs only; no tmux, no model.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import {
  createSteward,
  digestDue,
  digestText,
  FIRST_PROMPT,
  STEWARD_COMMAND,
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
  assert.equal(digestDue({ pending: 1, lastDigestAt: TUE(20), now: TUE(20, 1), settings: s, backlog: true }), true, 'a cut digest: the rest at once');
});

test('§stew.workspace: the api helper reaches only /inbox', async () => {
  const { s, dir } = rig({ live: false });
  await s.ensure();
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'curl'), '#!/bin/sh\ncat >/dev/null\nfor a; do last="$a"; done\necho "$last"\n', { mode: 0o755 });
  const api = (...args) => spawnSync(path.join(dir, 'api'), args, { cwd: dir, encoding: 'utf8', env: { PATH: `${bin}:/usr/bin:/bin` } });
  for (const ok of ['/inbox', '/inbox/items', '/inbox/items/12/move', '/inbox/changes?item=12', '/inbox?day=2026-12-08']) {
    const r = api('GET', ok);
    assert.equal(r.status, 0, `${ok}: ${r.stderr}`);
    assert.equal(r.stdout.trim(), `http://127.0.0.1:7777/api${ok}`);
  }
  for (const bad of ['/fleet', '/hosts/workstation/spawn', '/inboxes', '/inbox/../hosts', '/inbox/%2e%2e/hosts', '/inbox//hosts', '/inbox/\\..', '@evil', '/inbox/{a,b}', '/inbox/a b', '/inbox/a\n/b']) {
    const r = api('POST', bad, '{}');
    assert.equal(r.status, 3, bad);
    assert.equal(r.stdout, '', bad);
  }
  assert.equal(api('-K/etc/x', '/inbox').status, 3);
  assert.equal(api('POST', '/inbox/items', '@/etc/passwd').status, 3);
  assert.equal(api('POST', '/inbox/items', '{"title":"a & b"}').status, 0);
});

function rig({ now = TUE(10), live = true, status = 'idle', listFails = null, bot: botOver = undefined, runFails = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-steward-'));
  const clock = { t: now };
  const sessions = [];
  const row = { session_id: 'sid-1', cwd: dir, harness: 'claude', status, tmux_session: STEWARD_NAME, origin: { job: STEWARD_NAME, run: 'r1' } };
  if (live) sessions.push(row);
  const queued = [];
  const sent = [];
  const sets = [];
  const runs = [];
  const killed = [];
  const state = {};
  const jobs = { list: botOver === undefined ? [] : [botOver] };
  const s = createSteward({
    dir,
    config: { self: 'workstation', bind: '127.0.0.1', port: 7777 },
    settings: settings(),
    state,
    fleet: { localHost: async () => ({ ok: true, sessions }) },
    bots: {
      list: async () => {
        if (listFails) throw new Error(listFails);
        return jobs.list;
      },
      set: async (recipe) => {
        sets.push(recipe);
        jobs.list = [{ name: STEWARD_NAME, enabled: recipe.enabled ?? true, dir: recipe.dir, on: recipe.on, command: recipe.command, harness: recipe.harness, model: recipe.model, prompt: { inline: recipe.prompt }, sessionName: recipe.sessionName, runs: [], live: [] }];
      },
      run: async () => {
        runs.push(clock.t);
        if (runFails) throw new Error(runFails);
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
  return { s, dir, clock, sessions, row, queued, sent, sets, runs, killed, state, jobs };
}

test('§stew.identify: the bot\'s own session is the steward, never one it spawned; before the CLI names it, a Claude session in the workspace; stamped steward: true', async () => {
  const { s, dir, jobs } = rig();
  assert.equal(s.isSteward({ origin: { job: STEWARD_NAME } }), false, 'a session the steward spawned carries its tag too');
  assert.equal(s.isSteward({ cwd: dir, harness: 'claude' }), true);
  assert.equal(s.isSteward({ cwd: dir, harness: 'codex' }), false);
  const h = s.stamp({ sessions: [{ cwd: dir }, { cwd: '/x' }] });
  assert.deepEqual(h.sessions.map((r) => Boolean(r.steward)), [true, false]);
  // Once `fleet jobs --json` names its own session (`resident`), only that one is.
  await s.tick();
  jobs.list[0].resident = { sessionId: 'sid-1', tmuxSession: STEWARD_NAME, status: 'idle' };
  await s.ensure();
  assert.equal(s.isSteward({ session_id: 'sid-1', cwd: '/elsewhere', origin: { job: STEWARD_NAME } }), true);
  assert.equal(s.isSteward({ session_id: 'sid-2', cwd: dir, harness: 'claude', origin: { job: STEWARD_NAME } }), false);
});

test('§stew.bot: the workspace and an always-on bot recipe, rewritten only when it differs; a paused bot stays paused', async () => {
  const { s, sets, dir, jobs } = rig({ live: false });
  await s.tick();
  assert.deepEqual(sets, [{ on: { always: {} }, dir, prompt: FIRST_PROMPT, command: STEWARD_COMMAND, harness: 'claude', model: 'opus', sessionName: STEWARD_NAME }]);
  assert.equal(STEWARD_COMMAND, 'claude --permission-mode dontAsk');
  assert.ok(fs.existsSync(path.join(dir, 'CLAUDE.md')));
  assert.equal(fs.statSync(path.join(dir, 'api')).mode & 0o777, 0o755);
  await s.tick();
  assert.equal(sets.length, 1, 'the same recipe is not written again');
  assert.equal((await s.response()).state, 'starting');
  jobs.list[0].enabled = false;
  jobs.list[0].model = 'sonnet';
  await s.tick();
  assert.equal(sets.length, 2);
  assert.equal(sets[1].enabled, false);
  const r = await s.response();
  assert.deepEqual([r.state, r.error, r.bot], ['stopped', 'the inbox-steward bot is paused (Bots)', STEWARD_NAME]);
});

test('§stew.response: a failed start of the bot, or a CLI that cannot list bots, is a failed steward', async () => {
  const failed = rig({ live: false, bot: { name: STEWARD_NAME, enabled: true, on: { always: {} }, dir: 'x', runs: [{ outcome: 'failed', reason: 'spawn is off on this host' }] } });
  failed.jobs.list[0].dir = failed.dir;
  Object.assign(failed.jobs.list[0], { command: STEWARD_COMMAND, harness: 'claude', model: 'opus', prompt: { inline: FIRST_PROMPT }, sessionName: STEWARD_NAME });
  await failed.s.tick();
  assert.equal(failed.sets.length, 0);
  assert.deepEqual([(await failed.s.response()).state, (await failed.s.response()).error], ['failed', 'spawn is off on this host']);
  const nocli = rig({ live: false, listFails: 'no jobs command' });
  await nocli.s.tick();
  assert.deepEqual([(await nocli.s.response()).state, (await nocli.s.response()).error], ['failed', 'no jobs command']);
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
  assert.equal(state.backlog, false);
  for (let i = 0; i < 50; i++) s.add('rule', `Rule close #${i} “${'x'.repeat(200)}”`);
  queued.length = 0;
  clock.t += 60e3; // a minute later: within digestMinutes, but the first cut leaves a backlog
  await s.tick({ force: true });
  assert.equal(state.backlog, true);
  queued.length = 0;
  clock.t += 60e3;
  await s.tick();
  assert.equal(queued.length, 1, 'the rest goes as soon as the cut one was taken');
});

test('§stew.events: one pending snapshot per Slack conversation; a closed one is dropped', async () => {
  const { s, state } = rig();
  s.add('slack', 'slack:D1 · old', 'slack:D1');
  s.add('rule', 'Rule close #1 “A”');
  s.add('slack', 'slack:D1 · new', 'slack:D1');
  s.add('slack', 'slack:D2 · x', 'slack:D2');
  assert.deepEqual(state.pending.map((e) => e.text), ['Rule close #1 “A”', 'slack:D1 · new', 'slack:D2 · x']);
  s.drop('slack:D2');
  assert.deepEqual(state.pending.map((e) => e.text), ['Rule close #1 “A”', 'slack:D1 · new']);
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

test('§stew.response, §stew.restart-route: state, working, a restart that ends the session, starts the bot and keeps pending events', async () => {
  const { s, killed, runs, sessions } = rig({ status: 'busy' });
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
  assert.equal(runs.length, 1);
  assert.equal((await s.response()).pending, 1);
  const bad = rig({ runFails: 'boom' });
  await assert.rejects(bad.s.restart(), /the steward did not start again: boom/);
});
