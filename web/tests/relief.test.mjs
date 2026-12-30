import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { loadSettings } from '../lib/load.mjs';
import { PROCESS_COOLDOWN_MS, RELIEF_EVERY_MS, RESTORE_EVERY_MS, SLEPT_MAX_MS, createRelief, memoryBound, planProcess, planRelief, planRestore } from '../lib/relief.mjs';

const S = loadSettings({ enabled: true });
const crit = (sample, extra = {}) => ({ state: 'critical', level: 'critical', since: 0, sample, ...extra });
const MEM = { pressure: 'normal', freePct: 3, perCore: 1 };
const row = (id, status, extra = {}) => ({ session_id: id, name: id, status, ...extra });
const use = (pairs) => pairs.map(([id, rssMb, cpu = 0]) => ({ id, rssMb, cpu }));

test('memoryBound: memory reasons, not CPU', () => {
  assert.equal(memoryBound({ freePct: 3, perCore: 1 }, S), true);
  assert.equal(memoryBound({ pressure: 'critical' }, S), true);
  assert.equal(memoryBound({ psi: { full: 20 } }, S), true);
  assert.equal(memoryBound({ freePct: 40, perCore: 6 }, S), false);
});

test('planRelief: heaviest first (an idle one counts double), as many as it takes to get back above hot', () => {
  const sessions = [row('a', 'idle'), row('b', 'idle'), row('c', 'idle'), row('w', 'busy')];
  // 16 GB, 3% free, hot at 10%: ~1.1 GB to free. Busy ones not yet (critical since now).
  const r = planRelief({ verdict: crit(MEM), settings: S, sessions, use: use([['a', 300], ['b', 900], ['c', 400], ['w', 4000]]), totalMb: 16384, now: 0 });
  assert.equal(r.why, 'memory');
  assert.deepEqual(r.pick.map((p) => p.id), ['b', 'c']);
});

test('planRelief: a light session is never touched — it frees nothing', () => {
  const sessions = [row('tiny', 'idle'), row('small', 'idle')];
  const r = planRelief({ verdict: crit(MEM), settings: S, sessions, use: use([['tiny', 14], ['small', 72]]), totalMb: 16384, now: 0 });
  assert.deepEqual(r.pick, []);
  assert.match(r.why, /300 MB/);
});

test('planRelief: once busy ones may go, a heavy working one beats a light idle one; one busy per round', () => {
  const sessions = [row('i', 'idle'), row('w1', 'busy'), row('w2', 'busy')];
  const u = use([['i', 400], ['w1', 2500], ['w2', 1500]]);
  const r = planRelief({ verdict: crit(MEM), settings: S, sessions, use: u, totalMb: 100_000, now: 180 * 1000 });
  assert.deepEqual(r.pick.map((p) => p.id), ['w1', 'i'], 'w1 (2500) > i (400×2); then i, w2 waits for the next round');
  const r2 = planRelief({ verdict: crit(MEM), settings: S, sessions, use: use([['i', 1400], ['w1', 2500]]), totalMb: 16384, now: 180 * 1000 });
  assert.deepEqual(r2.pick.map((p) => p.id)[0], 'i', 'an idle one of about the same weight goes first');
});

test('planRelief: never the protected ones, nor one without a session id', () => {
  const sessions = [row('lead', 'idle'), row('pid-12', 'idle'), row('ok', 'idle')];
  const r = planRelief({ verdict: crit(MEM), settings: S, sessions, use: use([['lead', 999], ['pid-12', 999], ['ok', 500]]), protect: (s) => s.session_id === 'lead', totalMb: 16384 });
  assert.deepEqual(r.pick.map((p) => p.id), ['ok']);
});

test('planRelief: a busy session only after reliefBusySeconds', () => {
  const sessions = [row('w1', 'busy'), row('w2', 'busy'), row('q', 'waiting')];
  const u = use([['w1', 500, 90], ['w2', 3000, 10]]);
  const early = planRelief({ verdict: crit(MEM), settings: S, sessions, use: u, now: 60 * 1000 });
  assert.equal(early.pick.length, 0, 'not yet');
  assert.match(early.why, /working/);
  assert.deepEqual(planRelief({ verdict: crit(MEM), settings: S, sessions, use: u, now: 180 * 1000 }).pick.map((p) => p.id), ['w2'], 'memory: the heaviest');
  assert.equal(planRelief({ verdict: crit(MEM), settings: { ...S, reliefBusySeconds: 0 }, sessions, use: u, now: 1e9 }).pick.length, 0, '0: never busy ones');
});

test('planRelief: nothing unless critical now, on, and not overridden', () => {
  const sessions = [row('a', 'idle')];
  const u = use([['a', 100]]);
  assert.equal(planRelief({ verdict: crit(MEM, { level: 'hot' }), settings: S, sessions, use: u }).pick.length, 0, 'already easing');
  assert.equal(planRelief({ verdict: { ...crit(MEM), state: 'hot' }, settings: S, sessions, use: u }).pick.length, 0);
  assert.equal(planRelief({ verdict: crit(MEM, { override: { until: 1 } }), settings: S, sessions, use: u }).pick.length, 0);
  assert.equal(planRelief({ verdict: crit(MEM), settings: { ...S, relief: false }, sessions, use: u }).pick.length, 0);
});

test('createRelief: sleeps, keeps the record, paces itself, spares the operator, residents, leads and waiting', async () => {
  let t = 1000;
  const slept = [];
  const sessions = [
    row('op', 'idle'),
    row('bot', 'idle', { origin: { job: 'help-desk', run: 'r1' } }),
    row('lead', 'idle', { stack: { id: 'st-1', lead: 'lead' } }),
    row('ask', 'waiting'),
    row('x', 'idle', { stack: { id: 'st-1', lead: 'lead' } }),
    row('y', 'idle'),
  ];
  const r = createRelief({
    settings: () => S,
    listSessions: async () => sessions,
    readUse: async () => ({ sessions: use([['op', 9000], ['bot', 9000], ['lead', 9000], ['ask', 9000], ['x', 700], ['y', 400]]) }),
    sleepSession: async (s) => slept.push(s.session_id),
    residents: async () => new Set(['help-desk']),
    isOperator: (s) => s.session_id === 'op',
    totalMb: 100_000, // ~7 GB to free: every idle one it may touch
    now: () => t,
  });
  const out = await r.check(crit(MEM));
  assert.deepEqual(slept, ['x', 'y']);
  assert.deepEqual(out.map((d) => [d.id, d.rssMb]), [['x', 700], ['y', 400]]);
  t += RELIEF_EVERY_MS - 1;
  assert.deepEqual(await r.check(crit(MEM)), [], 'paced');
  assert.equal(r.recent().length, 2);
  t += 2 * 60 * 60 * 1000;
  assert.equal(r.recent().length, 0, 'an hour later it is history');
});

test('planRestore: connected ones first, then the oldest; one that does not fit waits; running again or too old let go', () => {
  const slept = [{ id: 'a', at: 1000 }, { id: 'b', at: 2000, mb: 900 }, { id: 'c', at: 3000, mb: 200 }, { id: 'd', at: 4000 }, { id: 'old', at: 0 }];
  const now = SLEPT_MAX_MS + 500;
  const r = planRestore({ slept, sessions: [row('a', 'idle')], connected: new Set(['c', 'old']), now });
  assert.equal(r.restore.id, 'c');
  assert.deepEqual(r.drop.map((d) => [d.entry.id, d.why]), [['a', 'running again'], ['old', 'too old']]);
  assert.equal(planRestore({ slept, sessions: [], connected: new Set(), now }).restore.id, 'a', 'no connection: the oldest');
  assert.equal(planRestore({ slept, sessions: [], connected: null, now }).restore.id, 'a', 'connections unknown: the oldest');
  assert.equal(planRestore({ slept: slept.slice(1, 3), sessions: [], connected: null, roomMb: 500, now }).restore.id, 'c', 'b (900 MB) does not fit yet');
  assert.equal(planRestore({ slept: slept.slice(1, 2), sessions: [], connected: null, roomMb: 500, now }).restore, null);
});

test('createRelief: kept on disk; once the host has stayed ok, all of it comes back one at a time, connected first', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-relief-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'relief.json');
  let tm = 1000;
  let sessions = [row('plain', 'idle'), row('gh', 'idle'), row('slack', 'idle')];
  let busy = false;
  const restored = [];
  const killed = [];
  const make = () =>
    createRelief({
      settings: () => S,
      file,
      listSessions: async () => sessions,
      readUse: async () => ({ sessions: [{ id: 'plain', rssMb: 900, cpu: 0, pids: [1, 2] }, ...use([['gh', 800], ['slack', 700]])] }),
      sleepSession: async (s, pids) => {
        killed.push(...pids);
        sessions = sessions.filter((x) => x !== s);
      },
      restoreSession: async (id) => {
        if (busy) throw Object.assign(new Error('h is under heavy load'), { overloaded: true });
        restored.push(id);
        sessions = [...sessions, row(id, 'idle')];
        return { restored: [{ session: id }] };
      },
      connected: async () => new Set(['slack', 'gh']),
      totalMb: 100_000,
      now: () => tm,
    });
  const r = make();
  assert.equal((await r.check(crit(MEM))).length, 3);
  assert.deepEqual(killed, [1, 2], 'what a session left running goes with it');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).slept.map((e) => [e.id, e.mb]), [['plain', 900], ['gh', 800], ['slack', 700]]);
  // Still hot (or critical, or only overridden, or ok but the latest sample is not): nothing comes back.
  tm += RESTORE_EVERY_MS;
  assert.deepEqual(await r.recover({ state: 'hot', level: 'hot' }), []);
  assert.deepEqual(await r.recover({ state: 'ok', level: 'critical', override: { until: tm + 1, held: 'critical' } }), []);
  assert.deepEqual(await r.recover({ state: 'ok', level: 'hot' }), []);
  assert.deepEqual(restored, []);
  // A restart: the record survives. The host is ok again — and has to stay ok a while first.
  const again = make();
  assert.deepEqual((await again.pending()).map((e) => e.id), ['plain', 'gh', 'slack']);
  const ok = { state: 'ok', level: 'ok' };
  assert.deepEqual(await again.recover(ok), [], 'just recovered: it waits');
  tm += RESTORE_EVERY_MS;
  assert.deepEqual((await again.recover(ok)).map((e) => e.id), ['gh'], 'connected first, oldest of them');
  assert.deepEqual(await again.recover(ok), [], 'paced');
  // Refused under heavy load: kept for the next ok round.
  tm += RESTORE_EVERY_MS;
  busy = true;
  assert.deepEqual(await again.recover(ok), []);
  busy = false;
  tm += RESTORE_EVERY_MS;
  assert.deepEqual((await again.recover(ok)).map((e) => e.id), ['slack']);
  // Hot again in between: the wait starts over once it is ok.
  await again.recover({ state: 'hot', level: 'hot' });
  tm += 1000;
  assert.deepEqual(await again.recover(ok), []);
  tm += RESTORE_EVERY_MS;
  assert.deepEqual((await again.recover(ok)).map((e) => e.id), ['plain'], 'then the unconnected one too');
  assert.deepEqual(restored, ['gh', 'slack', 'plain']);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).slept, []);
  // What it brought back is left alone for a while, even if the host goes critical again.
  tm += RELIEF_EVERY_MS;
  assert.deepEqual(await again.check(crit(MEM)), []);
});

test('createRelief: one no longer dormant is let go; one that does not fit waits for room', async () => {
  let tm = 1000;
  let sessions = [row('a', 'idle')];
  const tries = [];
  const r = createRelief({
    settings: () => S,
    listSessions: async () => sessions,
    readUse: async () => ({ sessions: use([['a', 900]]) }),
    sleepSession: async () => {
      sessions = [];
    },
    restoreSession: async (id) => {
      tries.push(id);
      throw Object.assign(new Error('no dormant session matches'), { exitCode: 3 });
    },
    connected: async () => null,
    totalMb: 16_384,
    now: () => tm,
  });
  await r.check(crit(MEM));
  const ok = (freePct) => ({ state: 'ok', level: 'ok', sample: { freePct } });
  await r.recover(ok(12));
  tm += RESTORE_EVERY_MS;
  assert.deepEqual(await r.recover(ok(12)), [], '2% over hot is ~330 MB: 900 MB does not fit');
  assert.deepEqual(tries, []);
  tm += RESTORE_EVERY_MS;
  assert.deepEqual(await r.recover(ok(40)), []);
  assert.deepEqual(tries, ['a']);
  assert.equal((await r.pending()).length, 0, 'not dormant any more (resumed by hand): let go');
});

const W = { name: 'watchman', match: 'watchman', minMb: 1024 };
const VM = { name: 'vm', match: 'Helper', minMb: 3072, minCpu: 150, command: 'vm restart', cooldownMinutes: 60 };

test('planProcess: the heaviest one past its minMb, not again within its cooldown; CPU only with minCpu', () => {
  const matched = [
    { entry: VM, pids: [2], mb: 3700, cpu: 200 },
    { entry: W, pids: [1], mb: 2700, cpu: 0 },
  ];
  assert.equal(planProcess({ verdict: crit(MEM), settings: S, matched, now: 0 }).entry.name, 'vm');
  const acted = new Map([['vm', 0]]);
  assert.equal(planProcess({ verdict: crit(MEM), settings: S, matched, acted, now: 30 * 60 * 1000 }).entry.name, 'watchman', 'vm: 60 min cooldown');
  const both = new Map([['vm', 0], ['watchman', 0]]);
  assert.equal(planProcess({ verdict: crit(MEM), settings: S, matched, acted: both, now: PROCESS_COOLDOWN_MS - 1 }), null);
  assert.equal(planProcess({ verdict: crit(MEM), settings: S, matched: [{ entry: W, pids: [1], mb: 900, cpu: 0 }], now: 0 }), null, 'under minMb');
  const cpu = crit({ pressure: 'normal', freePct: 50, perCore: 6 });
  assert.equal(planProcess({ verdict: cpu, settings: S, matched, now: 0 }).entry.name, 'vm', 'CPU: only an entry with minCpu');
  assert.equal(planProcess({ verdict: crit(MEM, { level: 'hot' }), settings: S, matched, now: 0 }), null, 'not critical now');
});

test('createRelief: an outgrown outside process goes first and alone; sessions wait for the next round', async () => {
  let t = 1000;
  const restarted = [];
  const slept = [];
  const r = createRelief({
    settings: () => S,
    listSessions: async () => [row('x', 'idle')],
    readUse: async () => ({ sessions: use([['x', 900]]), matched: [{ entry: W, pids: [7], mb: 2700, cpu: 0 }] }),
    sleepSession: async (s) => slept.push(s.session_id),
    restartProcess: async (p) => restarted.push(p.entry.name),
    totalMb: 16_384,
    now: () => t,
  });
  const out = await r.check(crit(MEM));
  assert.deepEqual(out.map((d) => [d.name, d.status, d.rssMb]), [['watchman', 'process', 2700]]);
  assert.deepEqual([restarted, slept], [['watchman'], []]);
  t += RELIEF_EVERY_MS;
  await r.check(crit(MEM));
  assert.deepEqual([restarted, slept], [['watchman'], ['x']], 'cooldown: the session this time');
});

test('§load.relief-sessions: only the CPU critical: no session goes, however long it lasts', () => {
  const cpu = { pressure: 'normal', freePct: 60, perCore: 6 };
  const r = planRelief({ verdict: crit(cpu), settings: S, sessions: [row('i', 'idle'), row('w', 'busy')], use: use([['i', 5000, 570], ['w', 5000, 570]]), now: 1e9 });
  assert.deepEqual(r, { pick: [], why: 'cpu only' });
});

test('§load.relief-sessions: an idle session with subagents or background shells counts as working', () => {
  const pick = (background, now) => planRelief({ verdict: crit(MEM), settings: S, sessions: [row('s', 'idle', { background })], use: use([['s', 5000]]), totalMb: 16384, now }).pick.map((p) => p.status);
  for (const b of [{ agents: [{ id: 'a' }], shells: 0, waiting: [] }, { agents: [], shells: 1, waiting: [] }, { agents: [], shells: 0, waiting: [{ id: 'a' }] }]) {
    assert.deepEqual(pick(b, 60 * 1000), [], 'not before reliefBusySeconds');
    assert.deepEqual(pick(b, 180 * 1000), ['busy']);
  }
  for (const b of [null, undefined, { agents: [], shells: 0, waiting: [] }]) assert.deepEqual(pick(b, 0), ['idle']);
});

test('createRelief: a restored session that was working is told to go on; an idle one is not', async () => {
  let tm = 200 * 1000; // critical long enough for a working one
  let sessions = [row('w', 'idle', { background: { agents: [{ id: 'a' }], shells: 0, waiting: [] } }), row('i', 'idle')];
  const told = [];
  const r = createRelief({
    settings: () => S,
    listSessions: async () => sessions,
    readUse: async () => ({ sessions: use([['w', 2000], ['i', 1500]]) }),
    sleepSession: async (s) => {
      sessions = sessions.filter((x) => x !== s);
    },
    restoreSession: async (id) => {
      sessions = [...sessions, row(id, 'idle')];
    },
    onRestored: async (e) => told.push(e.id),
    totalMb: 100_000,
    now: () => tm,
  });
  assert.equal((await r.check(crit(MEM, { since: 0 }))).length, 2);
  const ok = { state: 'ok', level: 'ok' };
  for (let i = 0; i < 3; i++) {
    await r.recover(ok);
    tm += RESTORE_EVERY_MS;
  }
  assert.equal((await r.pending()).length, 0);
  assert.deepEqual(told, ['w']);
});

test('createRelief: orphaned browsers go before anything, all at once; sessions wait for the next round', async () => {
  let t = 1000;
  const killed = [];
  const slept = [];
  const asked = [];
  let orphans = [{ pid: 50, pids: [50, 51, 52], name: 'Google Chrome', ageS: 3600, mb: 400, cpu: 180 }, { pid: 60, pids: [60], name: 'chrome-headless-shell', ageS: 2400, mb: 200, cpu: 90 }];
  const r = createRelief({
    settings: () => S,
    listSessions: async () => [row('x', 'idle')],
    readUse: async () => ({ sessions: use([['x', 900, 60]]) }),
    sleepSession: async (s) => slept.push(s.session_id),
    readBrowsers: async (minAgeS) => (asked.push(minAgeS), orphans),
    killBrowsers: async (list) => killed.push(list.map((b) => b.pid)),
    totalMb: 16_384,
    now: () => t,
  });
  const out = await r.check(crit({ pressure: 'normal', freePct: 50, perCore: 6 }));
  assert.deepEqual(out.map((d) => [d.name, d.status, d.rssMb, d.cpu]), [['2 orphaned browsers', 'browsers', 600, 270]]);
  assert.deepEqual([killed, slept, asked], [[[50, 60]], [], [30 * 60]]);
  orphans = [];
  t += RELIEF_EVERY_MS;
  await r.check(crit({ pressure: 'normal', freePct: 50, perCore: 6 }));
  assert.deepEqual([killed.length, slept], [1, []], 'none left, but only the CPU is critical: no session goes');
  await r.check(crit(MEM));
  assert.deepEqual([killed.length, slept], [1, ['x']], 'memory: the sessions this time');
});

test('createRelief: reliefBrowserMinutes 0 leaves browsers be', async () => {
  let read = 0;
  const r = createRelief({
    settings: () => loadSettings({ enabled: true, reliefBrowserMinutes: 0 }),
    listSessions: async () => [],
    readUse: async () => ({ sessions: [] }),
    sleepSession: async () => {},
    readBrowsers: async () => (read++, []),
    killBrowsers: async () => {},
  });
  await r.check(crit(MEM));
  assert.equal(read, 0);
});
