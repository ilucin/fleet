import assert from 'node:assert/strict';
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  busyMessage,
  classify,
  createLoadAlerts,
  createLoadMonitor,
  freshState,
  loadSettings,
  parseDarwin,
  parsePs,
  parsePsi,
  parseTopMem,
  matchProcesses,
  processUse,
  step,
} from '../lib/load.mjs';
import { createSpawner } from '../lib/spawn.mjs';

const S = loadSettings({ enabled: true, enterSeconds: 60, exitSeconds: 300 });
const tmp = () => fsp.mkdtemp(path.join(os.tmpdir(), 'fleet-load-'));

test('loadSettings: off by default, defaults for anything malformed', () => {
  assert.equal(loadSettings(undefined).enabled, false);
  const s = loadSettings({ enabled: true, load: { hot: 'x', critical: 6 }, exitSeconds: -1 });
  assert.equal(s.enabled, true);
  assert.deepEqual(s.load, { hot: 3, critical: 6 });
  assert.deepEqual(s.memory, { hot: 10, critical: 5 });
  assert.equal(s.exitSeconds, 120);
  assert.equal(s.enterSeconds, 300);
  assert.equal(s.criticalEnterSeconds, 180);
  assert.equal(s.alerts, true);
  assert.equal(loadSettings({ alerts: false }).alerts, false);
});

test('parseDarwin / parsePsi', () => {
  assert.deepEqual(parseDarwin('1\n42\ntotal = 2048.00M  used = 542.31M  free = 1505.69M  (encrypted)\n'), { pressure: 'normal', freePct: 42, swapUsedMb: 542 });
  assert.deepEqual(parseDarwin('1\ntotal = 2048.00M  used = 542.31M  free = 1505.69M  (encrypted)\n'), { pressure: 'normal', freePct: null, swapUsedMb: 542 });
  assert.equal(parseDarwin('2\n').pressure, 'warn');
  assert.equal(parseDarwin('4\n').pressure, 'critical');
  assert.equal(parseDarwin('').pressure, null);
  assert.deepEqual(parsePsi('some avg10=1.00 avg60=12.50 avg300=3.00 total=1\nfull avg10=0.00 avg60=0.40 avg300=0.00 total=1\n'), { some: 12.5, full: 0.4 });
});

test('classify: the worse of memory and CPU, with reasons', () => {
  assert.deepEqual(classify({ pressure: 'normal', perCore: 0.9 }, S), { level: 'ok', reasons: [] });
  assert.equal(classify({ pressure: 'warn', freePct: 40, perCore: 0.5 }, S).level, 'ok', 'warn alone is the kernel compressing');
  assert.equal(classify({ pressure: 'normal', perCore: 2.5 }, S).level, 'ok', 'a build on every core');
  assert.equal(classify({ pressure: 'normal', perCore: 3.2 }, S).level, 'hot');
  assert.deepEqual(classify({ pressure: 'warn', freePct: 8, perCore: 0.5 }, S), { level: 'hot', reasons: ['8% memory free'] });
  assert.equal(classify({ pressure: 'warn', freePct: 4, perCore: 0.5 }, S).level, 'critical');
  const c = classify({ pressure: 'critical', perCore: 3.5 }, S);
  assert.equal(c.level, 'critical');
  assert.deepEqual(c.reasons, ['memory pressure critical', '5-min load 3.5× cores']);
  assert.equal(classify({ psi: { some: 15, full: 1 }, perCore: 0.1 }, S).level, 'hot');
  assert.equal(classify({ psi: { some: 40, full: 12 }, perCore: 0.1 }, S).level, 'critical');
  // The 5-minute average counts only while the 1-minute one is as high (a burst at boot that has passed).
  assert.deepEqual(classify({ pressure: 'normal', cores: 8, load1: 2.6, load5: 21.8, perCore: 2.72 }, S), { level: 'ok', reasons: [] });
  assert.deepEqual(classify({ pressure: 'normal', cores: 8, load1: 30, load5: 44, perCore: 5.5 }, S), { level: 'hot', reasons: ['5-min load 5.5× cores'] });
  assert.equal(classify({ pressure: 'normal', cores: 8, load1: 48, load5: 44, perCore: 5.5 }, S).level, 'critical');
  assert.equal(classify({ pressure: 'normal', cores: 8, load1: 2, load5: 44, perCore: 5.5 }, S).level, 'ok');
});

test('step: up only after enterSeconds, down only after exitSeconds; a blip resets the clock', () => {
  const hot = { level: 'hot', reasons: ['load 2.5× cores'] };
  const ok = { level: 'ok', reasons: [] };
  let st = step(null, hot, 0, S);
  assert.equal(st.state, 'ok');
  st = step(st, hot, 30_000, S);
  assert.equal(st.state, 'ok');
  st = step(st, ok, 45_000, S); // a dip: the clock starts again
  st = step(st, hot, 50_000, S);
  st = step(st, hot, 100_000, S);
  assert.equal(st.state, 'ok');
  st = step(st, hot, 110_000, S);
  assert.equal(st.state, 'hot');
  assert.deepEqual(st.reasons, ['load 2.5× cores']);
  st = step(st, ok, 200_000, S);
  assert.equal(st.state, 'hot');
  st = step(st, ok, 499_000, S);
  assert.equal(st.state, 'hot');
  st = step(st, ok, 500_000, S);
  assert.equal(st.state, 'ok');
});

test('monitor: writes the state file; an unreadable sample counts as ok (fail-open)', async () => {
  const dir = await tmp();
  const file = path.join(dir, 'load.json');
  let t = 0;
  let fail = false;
  const m = createLoadMonitor({
    settings: { ...S, enterSeconds: 0, criticalEnterSeconds: 0 },
    self: 'workstation',
    file,
    now: () => t,
    sample: async () => {
      if (fail) throw new Error('sysctl missing');
      return { pressure: 'critical', perCore: 1 };
    },
  });
  await m.tick();
  t = 1000;
  await m.tick();
  assert.equal(m.current().state, 'critical');
  assert.match(m.busy(), /^workstation is under heavy load \(memory pressure critical\)/);
  const onDisk = JSON.parse(await fsp.readFile(file, 'utf8'));
  assert.equal(onDisk.state, 'critical');
  assert.equal(onDisk.updatedAt, 1000);
  fail = true;
  t = 400_000;
  await m.tick();
  t = 800_000;
  await m.tick();
  assert.equal(m.current().state, 'ok');
  assert.equal(m.busy(), null);
  assert.equal(m.current().error, 'sysctl missing');
});

test('freshState: null when stale, malformed or absent', () => {
  assert.equal(freshState(null, 0), null);
  assert.equal(freshState({ state: 'weird', updatedAt: 0 }, 0), null);
  assert.equal(freshState({ state: 'hot', updatedAt: 0 }, 91_000), null);
  assert.equal(freshState({ state: 'hot', updatedAt: 0 }, 60_000).state, 'hot');
});

test('spawner: answers 409 overloaded while busy, unless forced', async () => {
  const s = createSpawner({ run: async () => ({ stdout: '' }), busy: () => busyMessage('workstation', { reasons: ['load 3× cores'] }) });
  await assert.rejects(s.spawn({ name: 'x', dir: '/nonexistent-fleet-test' }), (err) => err.status === 409 && err.overloaded === true && /under heavy load/.test(err.message));
  // forced: past the gate (it then fails on the dir, which shows the gate let it through)
  await assert.rejects(s.spawn({ name: 'x', dir: '/nonexistent-fleet-test', force: true }), (err) => err.status === 400);
});

test('alerts: DM only on critical and when it leaves critical — not for hot, not twice, not for silent hosts', async () => {
  const dir = await tmp();
  let t = 1_000_000;
  const states = { workstation: null, laptop: null };
  const sent = [];
  const mk = () =>
    createLoadAlerts({
      hosts: () => Object.keys(states),
      fetchLoad: async (h) => {
        if (h === 'laptop') throw new Error('asleep');
        return states[h];
      },
      notify: async (text) => sent.push(text),
      file: path.join(dir, 'alerts.json'),
      now: () => t,
    });
  const a = mk();
  const at = (state, reasons = []) => ({ state, reasons, since: t, updatedAt: t });
  await a.tick();
  states.workstation = at('hot', ['5-min load 3.2× cores']);
  await a.tick();
  states.workstation = at('ok');
  await a.tick();
  assert.equal(sent.length, 0, 'hot comes and goes quietly');
  states.workstation = at('critical', ['memory pressure critical']);
  await a.tick();
  await a.tick();
  assert.equal(sent.length, 1);
  assert.match(sent[0], /workstation\* is critically loaded: memory pressure critical/);
  // a restart remembers what was told
  const b = mk();
  await b.tick();
  assert.equal(sent.length, 1);
  t += 20 * 60_000;
  states.workstation = at('hot');
  await b.tick();
  assert.equal(sent.length, 2);
  assert.match(sent[1], /workstation\* is no longer critical \(after 20 min\)\. It is still busy/);
  states.workstation = at('ok');
  await b.tick();
  assert.equal(sent.length, 2, 'hot → ok after a critical: already told');
});

test('monitor: off holds nothing and writes no file; configure turns it on live; override lets sessions start', async () => {
  const dir = await tmp();
  const file = path.join(dir, 'load.json');
  let t = 0;
  const m = createLoadMonitor({ settings: { ...S, enabled: false, enterSeconds: 0 }, self: 'workstation', file, now: () => t, sample: async () => ({ pressure: 'warn', freePct: 7, perCore: 1 }) });
  await m.tick();
  t = 1000;
  await m.tick();
  assert.equal(m.busy(), null, 'off: never busy');
  await assert.rejects(fsp.stat(file), 'off: no state file');
  assert.equal(m.current().state, 'hot', 'but the numbers are there for Settings');
  t = 2000;
  await m.configure({ ...S, enabled: true, enterSeconds: 0 });
  assert.match(m.busy(), /under heavy load/);
  assert.equal(JSON.parse(await fsp.readFile(file, 'utf8')).state, 'hot');
  await m.override(30);
  assert.equal(m.busy(), null);
  assert.equal(m.current().state, 'ok');
  assert.equal(m.current().override.held, 'hot');
  assert.equal(JSON.parse(await fsp.readFile(file, 'utf8')).state, 'ok', 'the CLI sees the override too');
  t += 31 * 60_000;
  await m.tick();
  assert.match(m.busy(), /under heavy load/, 'the override ends by itself');
  await m.configure({ ...S, enabled: false });
  await assert.rejects(fsp.stat(file), 'turned off: the file is gone');
});

test('alerts: an override is not a recovery', async () => {
  const dir = await tmp();
  const sent = [];
  let st = { state: 'critical', reasons: [], since: 0, updatedAt: Date.now() };
  const a = createLoadAlerts({ hosts: () => ['workstation'], fetchLoad: async () => st, notify: async (x) => sent.push(x), file: path.join(dir, 'a.json') });
  await a.tick();
  st = { state: 'ok', reasons: [], since: 0, updatedAt: Date.now(), override: { until: Date.now() + 1e6, held: 'critical' } };
  await a.tick();
  assert.equal(sent.length, 1);
});

test('processUse: a session counts its whole process tree; the rest are the heaviest others', () => {
  const ps = parsePs(
    [
      '  100     1  204800  12.5 /usr/local/bin/claude',
      '  101   100  102400  30.0 node',
      '  102   101   10240   0.0 rg',
      '  200     1  512000   1.0 /Applications/Browser.app/Contents/MacOS/Browser',
      '  300     1   20480  50.0 /usr/local/bin/claude',
      'garbage line',
    ].join('\n'),
  );
  assert.equal(ps.length, 5);
  const u = processUse(ps, [
    { session_id: 'a', name: 'big-one', title: 'a long first prompt', status: 'idle', pid: 100 },
    { session_id: 'b', name: 'small', status: 'busy', pid: 300 },
    { session_id: 'c', name: 'gone', pid: 999 },
  ]);
  assert.deepEqual(
    u.sessions.map((s) => [s.id, s.name, s.rssMb, s.cpu, s.processes]),
    [
      ['a', 'big-one', 310, 42.5, 3],
      ['b', 'small', 20, 50, 1],
    ],
  );
  assert.deepEqual(u.others, [{ pid: 200, name: 'Browser', rssMb: 500, cpu: 1 }]);
  assert.equal(u.sessionsMb, 330);
});

test('processUse: footprints over RSS, and what the process group of the agent left behind', () => {
  const ps = parsePs(
    [
      '  100    50   100 501  20480   1.0 claude',
      '  101   100   100 501  10240   5.0 node',
      '  400     1   100 501  30720  20.0 node',
      '  500     1   500 501  40960   0.0 /opt/homebrew/bin/watchman',
      '  600    60    60 501  10240   0.0 claude',
      '  601     1    60 501  10240   0.0 stray',
      '  700     1   700 502  90000   0.0 /opt/homebrew/bin/watchman',
    ].join('\n'),
    { full: true },
  );
  assert.equal(ps.length, 7);
  const footprint = parseTopMem(['Processes: 6 total', '', 'PID    MEM  ', '100    1024M+', '101    512K', '400    1.5G', '500    2758M', 'junk'].join('\n'));
  assert.deepEqual([...footprint], [[100, 1048576], [101, 512], [400, 1572864], [500, 2824192]]);
  const u = processUse(ps, [{ session_id: 'a', name: 'a', pid: 100 }, { session_id: 'b', name: 'b', pid: 600 }], { footprint });
  const a = u.sessions.find((s) => s.id === 'a');
  assert.deepEqual([a.processes, a.pids.sort(), a.rssMb], [3, [100, 101, 400], 1024 + 1536 + 1], 'the orphaned node in its group counts');
  const b = u.sessions.find((s) => s.id === 'b');
  assert.deepEqual(b.pids, [600], 'a group the agent does not lead is not its own');
  assert.deepEqual(u.others[0], { pid: 500, name: 'watchman', rssMb: 2758, cpu: 0 });
  const m = matchProcesses(ps, loadSettings({}).processes, { uid: 501, footprint });
  assert.deepEqual(m.map((x) => [x.entry.name, x.pids, x.mb]), [['watchman', [500], 2758]], "another user's watchman is not ours");
});

test('loadSettings: processes — the default list, the host list, the malformed left out', () => {
  assert.deepEqual(loadSettings({}).processes, [{ name: 'watchman', match: 'watchman', minMb: 1024 }]);
  assert.deepEqual(loadSettings({ processes: [] }).processes, []);
  assert.deepEqual(
    loadSettings({ processes: [{ name: 'VM', match: 'Helper', minMb: 3072, command: 'vm restart', cooldownMinutes: 60 }, { match: '' }, { match: 'x', minMb: -1 }, 'junk'] }).processes,
    [{ name: 'VM', match: 'Helper', minMb: 3072, command: 'vm restart', cooldownMinutes: 60 }],
  );
});

test('API: /api/hosts/<self>/load — view, PUT settings through config set (live), override, processes, restart', async () => {
  const { PassThrough } = await import('node:stream');
  const { createApi } = await import('../lib/api.mjs');
  const { normalizeConfig } = await import('../lib/config.mjs');
  const { HttpError } = await import('../lib/http.mjs');
  const dir = await tmp();
  const config = normalizeConfig({ self: 'laptop' }, { env: {}, home: '/home/tester' });
  let t = 0;
  const monitor = createLoadMonitor({ settings: config.resources, self: 'laptop', file: path.join(dir, 'load.json'), now: () => t, sample: async () => ({ pressure: 'normal', perCore: 0.4 }) });
  const sets = [];
  let restarted = 0;
  const api = createApi({
    config,
    fleet: { localHost: async () => ({ name: 'laptop', ok: true, sessions: [] }) },
    backend: {},
    cli: { configSet: async (x) => sets.push(x) },
    loadMonitor: monitor,
    loadProcesses: async () => ({ sessions: [], others: [], totalMb: 1, sessionsMb: 0 }),
    restartSelf: () => restarted++,
    warmFleet: false,
  });
  const call = async (method, pathname, body) => {
    const req = Object.assign(new PassThrough(), { method, headers: {} });
    req.end(body == null ? '' : JSON.stringify(body));
    try {
      return await api(req, new URL(`http://x${pathname}`));
    } catch (err) {
      if (err instanceof HttpError) return { status: err.status, body: { error: err.message } };
      throw err;
    }
  };
  await monitor.tick();
  const got = await call('GET', '/api/hosts/laptop/load');
  assert.equal(got.status, 200);
  assert.equal(got.body.enabled, false);
  assert.equal(got.body.restart, true);
  assert.equal(got.body.load.sample.perCore, 0.4);

  const put = await call('PUT', '/api/hosts/laptop/load', { enabled: true, load: { hot: 4 } });
  assert.equal(put.status, 200);
  assert.equal(put.body.enabled, true);
  assert.equal(monitor.settings().load.hot, 4, 'applied live');
  assert.equal(sets[0].key, 'resources');
  assert.deepEqual(sets[0].value, { enabled: true, load: { hot: 4 } }, 'only what differs from the defaults is stored');
  const cap = await call('PUT', '/api/hosts/laptop/load', { maxBusy: 0, relief: false, reliefBusySeconds: 600 });
  assert.equal(cap.status, 200);
  assert.deepEqual(sets.at(-1).value, { enabled: true, load: { hot: 4 }, maxBusy: 0, relief: false, reliefBusySeconds: 600 });
  assert.equal(monitor.settings().maxBusy, 0);
  for (const body of [{ enabled: 'yes' }, { load: { hot: -1 } }, { load: { hot: 5, critical: 4 } }, { exitSeconds: 99999 }, { maxBusy: -1 }, { maxBusy: 2.5 }, { relief: 'no' }, { reliefBusySeconds: 99999 }, []]) {
    assert.equal((await call('PUT', '/api/hosts/laptop/load', body)).status, 400, JSON.stringify(body));
  }

  const ov = await call('POST', '/api/hosts/laptop/load/override', { minutes: 30 });
  assert.equal(ov.status, 200);
  assert.ok(ov.body.load.override.until > 0);
  assert.equal((await call('POST', '/api/hosts/laptop/load/override', { minutes: 1.5 })).status, 400);
  assert.equal((await call('POST', '/api/hosts/laptop/load/override', { minutes: 0 })).body.load.override, undefined);

  assert.equal((await call('GET', '/api/hosts/laptop/load/processes')).body.totalMb, 1);
  assert.equal((await call('POST', '/api/hosts/laptop/load/restart', {})).body.restarting, true);
  assert.equal(restarted, 1);
  assert.equal((await call('DELETE', '/api/hosts/laptop/load')).status, 405);
  assert.equal((await call('GET', '/api/hosts/nowhere/load')).status, 404);
});

test('loadSettings: the cap and relief, 0 turns them off', () => {
  const d = loadSettings({ enabled: true });
  assert.equal(d.maxBusy, 10);
  assert.equal(d.relief, true);
  assert.equal(d.reliefBusySeconds, 180);
  const s = loadSettings({ maxBusy: 0, relief: false, reliefBusySeconds: 0 });
  assert.deepEqual([s.maxBusy, s.relief, s.reliefBusySeconds], [0, false, 0]);
  assert.equal(loadSettings({ maxBusy: -2 }).maxBusy, 10);
  assert.equal(loadSettings({ maxBusy: 2.5 }).maxBusy, 10);
});

test('monitor: the cap holds new sessions once maxBusy are working (fresh spawns count); the file says so; override lifts it', async () => {
  const dir = await tmp();
  const file = path.join(dir, 'load.json');
  let t = 0;
  let rows = [{ status: 'busy' }, { status: 'busy' }, { status: 'idle' }];
  const m = createLoadMonitor({ settings: { ...S, maxBusy: 3 }, self: 'workstation', file, now: () => t, sessions: async () => rows, sample: async () => ({ pressure: 'normal', perCore: 0.5 }) });
  await m.tick();
  assert.equal(m.busy(), null, '2 of 3');
  assert.deepEqual(m.current().working, { count: 2, max: 3 });
  m.noteSpawn();
  assert.equal(m.busy(), 'workstation is under heavy load (3 sessions working (cap 3)) — new sessions wait until it recovers');
  t = 31 * 1000;
  assert.equal(m.busy(), null, 'a spawn counts only until the registry shows it');
  rows = [...rows, { status: 'busy' }];
  await m.tick();
  assert.equal(m.current().state, 'ok', 'the cap is not a load level');
  assert.equal(JSON.parse(await fsp.readFile(file, 'utf8')).cap.reason, '3 sessions working (cap 3)');
  await m.override(30);
  assert.equal(m.busy(), null);
  assert.equal(m.current().cap, undefined);
  await m.override(0);
  await m.configure({ ...S, maxBusy: 0 });
  assert.equal(m.busy(), null, '0: no cap');
  m.stop();
});

test('monitor: hands each verdict to relief and reports what it deactivated', async () => {
  const seen = [];
  const m = createLoadMonitor({
    settings: { ...S, criticalEnterSeconds: 0 },
    self: 'workstation',
    now: () => 0,
    sample: async () => ({ pressure: 'critical', perCore: 1 }),
    relief: { check: async (v) => seen.push(v.state), recent: () => [{ at: 0, id: 'a', name: 'a', status: 'idle', rssMb: 900, cpu: 0 }] },
  });
  await m.tick();
  assert.deepEqual(seen, ['critical']);
  assert.equal(m.current().relief[0].name, 'a');
});

test('alerts: one DM for what relief deactivated, then not again', async () => {
  const dir = await tmp();
  const sent = [];
  const t = Date.now();
  const st = { state: 'critical', reasons: ['3% memory free'], since: t, updatedAt: t, relief: [{ at: t - 1000, id: 'a', name: 'tests', status: 'busy', rssMb: 2048, cpu: 90 }, { at: t, id: 'b', name: 'docs', status: 'idle', rssMb: 300, cpu: 0 }] };
  const a = createLoadAlerts({ hosts: () => ['workstation'], fetchLoad: async () => st, notify: async (x) => sent.push(x), file: path.join(dir, 'a.json'), now: () => t });
  await a.tick();
  await a.tick();
  assert.equal(sent.length, 2, 'relief + critical, once each');
  assert.match(sent[0], /\*workstation\*.*deactivated 2 sessions: tests \(2\.0 GB, was working\), docs \(300 MB\)\. .*told to go on/);
  assert.match(sent[1], /critically loaded/);
  st.relief = [...st.relief, { at: t + 5, id: 'c', name: 'more', status: 'idle', rssMb: 100, cpu: 0 }];
  await a.tick();
  assert.equal(sent.length, 3);
  assert.match(sent[2], /deactivated a session: more/);
  st.relief = [...st.relief, { at: t + 9, id: null, name: 'watchman', status: 'process', rssMb: 2700, cpu: 0 }];
  await a.tick();
  assert.match(sent[3], /To bring \*workstation\* back from critical, Fleet restarted watchman \(2\.6 GB\)\.$/);
});

test('parseEtime: ps elapsed times', async () => {
  const { parseEtime } = await import('../lib/load.mjs');
  assert.equal(parseEtime('05:13'), 313);
  assert.equal(parseEtime('21:42:58'), 21 * 3600 + 42 * 60 + 58);
  assert.equal(parseEtime('10-12:40:45'), ((10 * 24 + 12) * 60 + 40) * 60 + 45);
  assert.equal(parseEtime('junk'), null);
});

test('orphanBrowsers: only orphaned, automated, old enough, this user\'s — with helpers summed', async () => {
  const { orphanBrowsers } = await import('../lib/load.mjs');
  const ps = [
    // orphaned headless Chrome (a script died) + two helpers
    '  100     1  501  21:42:58  100000  50.0 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --headless=new --remote-debugging-port=9333 --user-data-dir=/tmp/x/prof',
    '  101   100  501  21:42:57  200000  80.0 /Applications/Google Chrome.app/Contents/Frameworks/Google Chrome Framework.framework/Versions/1/Helpers/Google Chrome Helper (Renderer).app/Contents/MacOS/Google Chrome Helper (Renderer) --type=renderer',
    '  102   100  501  21:42:57   10240   5.0 /Applications/Google Chrome.app/Contents/Frameworks/Google Chrome Framework.framework/Versions/1/Helpers/Google Chrome Helper.app/Contents/MacOS/Google Chrome Helper --type=gpu-process',
    // Playwright's headless shell, orphaned
    '  200     1  501     45:00   51200  20.0 /x/ms-playwright/chromium_headless_shell-1/chrome-headless-shell-mac-arm64/chrome-headless-shell --remote-debugging-port=9471 --user-data-dir=/tmp/y',
    // Chrome for Testing, orphaned, pipe
    '  250     1  501  02:00:00   10240   1.0 /x/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing --remote-debugging-pipe --user-data-dir=/tmp/z',
    // too young: its session may still drive it
    '  300     1  501     05:00   51200  20.0 /x/chrome-headless-shell --headless --remote-debugging-port=9500',
    // the user's own Chrome: no automation flags
    '  400     1  501 3-00:00:00 500000  10.0 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    // still has its parent (a live script)
    '  500   499  501  02:00:00   51200  20.0 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --headless=new --remote-debugging-port=9600',
    // another user's
    '  600     1  502  02:00:00   51200  20.0 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --headless=new',
    // an orphaned helper is not a browser
    '  700     1  501  02:00:00   51200  20.0 /Applications/Google Chrome.app/Contents/Frameworks/x/Google Chrome Helper --type=renderer --headless',
    // not a browser at all, though it mentions one
    '  800     1  501  02:00:00   51200  20.0 /usr/bin/node scripts/shoot.mjs --headless --chrome=/Applications/Google Chrome.app',
  ].join('\n');
  const got = orphanBrowsers(ps, { uid: 501, minAgeS: 30 * 60 });
  assert.deepEqual(
    got.map((b) => [b.pid, b.name, b.pids, b.mb, b.cpu]),
    [
      [100, 'Google Chrome', [100, 102, 101], 303, 135],
      [200, 'chrome-headless-shell', [200], 50, 20],
      [250, 'Google Chrome for Testing', [250], 10, 1],
    ],
  );
});
