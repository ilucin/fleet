// End-to-end over real HTTP on ephemeral ports: two API servers (laptop + workstation)
// peering with each other, all child processes faked. No network beyond 127.0.0.1.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createApi } from '../lib/api.mjs';
import { createHttpServer } from '../lib/app.mjs';
import { createFleet } from '../lib/fleet.mjs';
import { createFleetCli } from '../lib/fleet-cli.mjs';
import { normalizeConfig } from '../lib/config.mjs';
import { SETUP_DOCS_URL, createSetup } from '../lib/setup.mjs';

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));
}

function fakeHost(self, sessions) {
  const calls = [];
  const cli = createFleetCli({ run: async () => ({ stdout: JSON.stringify(sessions), stderr: '' }) });
  const backend = {
    peek: async (s, lines) => (calls.push(['peek', s.session_id, lines]), `screen of ${s.name}`),
    send: async (s, text) => void calls.push(['send', s.session_id, text]),
    keys: async (s, key) => void calls.push(['keys', s.session_id, key]),
  };
  const transcripts = { messages: async () => ({ messages: [{ role: 'user', text: 'hi' }], total: 1, truncated: false, updatedAt: 1 }) };
  const spawner = { spawn: async (req) => (calls.push(['spawn', req]), { name: req.name, dir: req.dir, tmuxSession: req.name, command: 'claude', trusted: false }) };
  const killer = { kill: async (s) => (calls.push(['kill', s.session_id]), { process: 'terminated', terminal: 'tmux-session-killed' }) };
  const autoNamer = {
    lastRun: null,
    runOnce: async (reason) => {
      calls.push(['autoname', reason]);
      autoNamer.lastRun = { at: 1, ms: 1, reason, ok: true, renamed: [{ from: 'app-9d', to: 'fix-login' }], tmux: [], held: [], errors: [] };
      return autoNamer.lastRun;
    },
  };
  cli.sleep = async ({ target, reason, note }) => (
    calls.push(['sleep', target, reason, note]),
    { sessionId: target, title: 'one', process: 'terminated', terminal: 'tmux-session-killed', dormant: { kind: 'tmux', target: 'one', slept: true }, dryRun: false }
  );
  cli.closeReason = async ({ sessionId, reason, note }) => void calls.push(['closeReason', sessionId, reason, note]);
  cli.snooze = async ({ target, until, clear }) => (
    calls.push(['snooze', target, clear ? 'clear' : until]),
    { sessionId: target, title: 'one', cleared: clear, snooze: clear ? null : { at: 1, until } }
  );
  cli.read = async ({ target }) => (calls.push(['read', target]), { sessionId: target, title: 'one', readAt: 1234 });
  cli.rename = async ({ target, title }) => {
    calls.push(['rename', target, title]);
    if (title === 'while waiting') return { ok: false, result: 'held', held: 'waiting', title, message: `${target} is waiting on you — nothing sent (--force overrides)` };
    if (title === 'explode') throw new Error('tmux: boom');
    return { ok: true, result: 'renamed', title, from: 'app-9d', held: null, tmux: { renamed: true, from: 'fw-101010', to: 'fix-login', note: '⧉ fw-101010 → fix-login' }, message: `app-9d → ${title}` };
  };
  cli.nameOne = async ({ target, refresh, apply }) => {
    calls.push(['nameOne', target, refresh, apply]);
    if (self === 'workstation') return { stdout: '⏸ two  waiting on you — nothing sent\n', stderr: '' };
    return { stdout: 'one  →  fix-login   (model)\n⧉ fw-1 → fix-login\n', stderr: '' };
  };
  cli.harnesses = async () => {
    calls.push(['harnesses']);
    return [
      { id: 'claude', label: 'Claude Code', command: 'claude', installed: true, models: [{ id: 'x', label: 'X' }] },
      { id: 'codex', label: 'Codex', command: 'codex', installed: self === 'workstation', models: [{ id: '', label: 'Default' }] },
    ];
  };
  cli.usage = async ({ refresh }) => {
    calls.push(['usage', refresh]);
    if (self === 'broken') throw new Error('no Claude Code login found');
    return { account: { email: `me@${self}` }, limits: [{ kind: 'session', percent: 25 }], stale: false };
  };
  cli.prs = async ({ refresh }) => {
    calls.push(['prs', refresh]);
    if (self === 'broken') throw new Error('gh not found: install the GitHub CLI and run `gh auth login`');
    return { user: `me-${self}`, stale: false, error: null, columns: [{ id: 'waitingOnMe', title: 'Waiting on me', count: 1 }], prs: [{ column: 'waitingOnMe', repo: 'app', number: 1, local: { repoPath: '/home/tester/app', worktree: '/home/tester/wt/app feat' } }, { column: 'draftMine', repo: 'app', number: 2 }] };
  };
  cli.prCheckout = async (ref) => {
    calls.push(['prCheckout', ref]);
    if (ref === 'acme/gone#9') throw new Error('no checkout of acme/gone under the repos roots (~/Code) — clone it there first');
    const [, owner, repo, number] = /^(.+)\/(.+)#(\d+)$/.exec(ref);
    const p = repo === 'inhome' ? path.join(os.tmpdir(), 'wt', 'inhome-feat') : repo === 'outside' ? '/' : `/home/tester/wt/${repo}-feat`;
    return { owner, repo, number: Number(number), branch: 'feat', path: p, created: true, contextLine: `You're working on pull request ${ref} in ${p}.` };
  };
  cli.prSeen = async (ref) => {
    calls.push(['prSeen', ref]);
    return { pr: ref, seenAt: 1000, applied: true };
  };
  cli.prApprove = async (ref, o) => {
    calls.push(['prApprove', ref, o?.body ?? '']);
    if (ref === 'acme/own#1') throw new Error('acme/own#1: Can not approve your own pull request');
    return { pr: ref, cached: true, column: null, applied: true };
  };
  cli.prDismiss = async (ref, o) => {
    calls.push(['prDismiss', ref, !!o?.undo]);
    return { pr: ref, dismissed: !o?.undo, applied: true };
  };
  cli.prSync = async (ref) => {
    calls.push(['prSync', ref]);
    return { pr: ref, cached: true, column: 'waitingOnMe', applied: true };
  };
  cli.tasks = async ({ refresh }) => {
    calls.push(['tasks', refresh]);
    if (self === 'broken') throw new Error('no Productive API token: set tasks.token in config or $PRODUCTIVE_API_TOKEN');
    return { user: { id: '7', name: `Ada@${self}` }, columns: [{ id: 'inProgress', title: 'In progress', count: 1 }], tasks: [{ id: '1001', column: 'inProgress', title: 'Fix it' }], statuses: {} };
  };
  cli.taskShow = async (id) => {
    calls.push(['taskShow', id]);
    if (id === '404') throw new Error('no task 404 among your open tasks');
    return { id, title: 'Fix it', contextLine: `Productive task #12 “Fix it”: https://app.productive.io/1-acme/tasks/${id}.` };
  };
  cli.schedule = async () => (calls.push(['schedule']), { host: 'ignored', entries: [] });
  cli.scheduleAdd = async (o) => (calls.push(['scheduleAdd', o]), { id: 'sabc', state: 'pending', ...o });
  cli.scheduleCancel = async (id) => (calls.push(['scheduleCancel', id]), `cancelled ${id}`);
  cli.taskStatus = async (id, status) => {
    calls.push(['taskStatus', id, status]);
    return { task: { id, status: { id: '5', name: status, category: 'started' } } };
  };
  let focusOn = false;
  const focusStatus = () => ({ active: focusOn, remainingMs: focusOn ? 60000 : 0, endsAt: null, apps: [], stale: false });
  const focus = {
    status: async () => focusStatus(),
    start: async (minutes) => (calls.push(['focusStart', minutes]), (focusOn = true), focusStatus()),
    stop: async () => (calls.push(['focusStop']), (focusOn = false), focusStatus()),
  };
  return { calls, cli, backend, transcripts, spawner, killer, autoNamer, focus, fleet: createFleet({ cli, self }) };
}

async function startPair(t, { raw = {}, deps = {} } = {}) {
  const uiDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-web-ui-'));
  fs.writeFileSync(path.join(uiDir, 'index.html'), '<p>custom ui</p>');
  t.after(() => fs.rmSync(uiDir, { recursive: true, force: true }));

  const lap = fakeHost('laptop', [{ session_id: 'aaaaaaaa-0000-0000-0000-000000000001', name: 'one', status: 'idle', backend: 'tmux', handle: '%1', updated_at: 1 }]);
  const remote = fakeHost('workstation', [{ session_id: 'bbbbbbbb-0000-0000-0000-000000000002', name: 'two', status: 'waiting', backend: 'tmux', handle: '%2', updated_at: 2 }]);

  // Bind first so each side knows the other's URL.
  const servers = {};
  const urls = {};
  const cfgs = {};
  for (const [name, host] of [['laptop', lap], ['workstation', remote]]) {
    let handle = null;
    servers[name] = createHttpServer({ handleApi: (req, url) => handle(req, url), uiDir });
    urls[name] = await listen(servers[name]);
    host.setHandle = (h) => (handle = h);
    t.after(() => servers[name].close());
  }
  for (const [name, host] of [['laptop', lap], ['workstation', remote]]) {
    cfgs[name] = normalizeConfig(
      {
        self: name,
        hosts: { laptop: { web: urls.laptop }, workstation: { web: urls.workstation } },
        spawnDirs: [{ label: 'Tmp', paths: { [name]: os.tmpdir() } }],
        web: { autoName: { enabled: true } },
        ...(raw[name] ?? {}),
      },
      { env: {}, home: '/home/tester' },
    );
    const api = createApi({ config: cfgs[name], ...host, ...(deps[name] ?? {}), version: '9.9.9' });
    t.after(() => api.stop());
    host.setHandle(api);
  }
  return { lap, remote, urls };
}

async function get(url) {
  const res = await fetch(url);
  return { status: res.status, body: await res.json() };
}
async function post(url, body) {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
}

test('health and settings', async (t) => {
  const { urls } = await startPair(t);
  const h = await get(`${urls.laptop}/api/health`);
  assert.equal(h.status, 200);
  assert.equal(h.body.self, 'laptop');
  assert.equal(h.body.version, '9.9.9');
  assert.equal(h.body.apiVersion, 1);
  const s = await get(`${urls.laptop}/api/settings`);
  assert.deepEqual(s.body.hosts, ['laptop', 'workstation']);
  assert.ok(s.body.quickReplies.length > 0);
  assert.deepEqual(s.body.models[0], { id: '', label: 'Default' });
  assert.ok(s.body.models.some((m) => m.id === 'claude-sonnet-5'));
});

test('settings exposes web.models when configured', async () => {
  const host = fakeHost('solo', []);
  const config = normalizeConfig({ self: 'solo', web: { models: [{ id: 'claude-sonnet-5', label: 'Sonnet' }, 'claude-opus-5-5'] } }, { env: {}, home: '/home/tester' });
  const api = createApi({ config, ...host, warmFleet: false });
  const res = await api({ method: 'GET', headers: {} }, new URL('http://x/api/settings'));
  assert.deepEqual(res.body.models, [
    { id: 'claude-sonnet-5', label: 'Sonnet' },
    { id: 'claude-opus-5-5', label: 'claude-opus-5-5' },
  ]);
});

test('settings: setup carries what this machine lacks (no config: the prompt), additive', async () => {
  const host = fakeHost('local', []);
  const config = normalizeConfig({}, { env: {}, home: '/home/tester' });
  const plain = createApi({ config, ...host, warmFleet: false });
  assert.deepEqual((await plain({ method: 'GET', headers: {} }, new URL('http://x/api/settings'))).body.setup, { problems: [], prompt: null, docs: null });

  const setup = createSetup({ configFile: null, configPath: '/home/tester/.config/fleet/config.json' });
  const api = createApi({ config, ...host, warmFleet: false, setup });
  const body = (await api({ method: 'GET', headers: {} }, new URL('http://x/api/settings'))).body;
  assert.deepEqual(body.setup.problems, [{ kind: 'no-config', path: '/home/tester/.config/fleet/config.json' }]);
  assert.match(body.setup.prompt, /Run `fleet init`/);
  assert.equal(body.setup.docs, SETUP_DOCS_URL);
  assert.equal(body.self, 'local', 'the other fields as before');
});

test('/api/fleet merges self + peer; ?local=1 does not fetch peers', async (t) => {
  const { urls } = await startPair(t);
  const all = await get(`${urls.laptop}/api/fleet`);
  assert.equal(all.status, 200);
  assert.deepEqual(all.body.hosts.map((h) => h.name), ['laptop', 'workstation']);
  assert.equal(all.body.hosts[1].sessions[0].host, 'workstation');
  assert.equal(all.body.hosts[1].spawnDirs[0].label, 'Tmp', 'peer advertises its own spawnDirs');
  assert.equal(typeof all.body.hosts[1].uploads.maxMB, 'number', 'and its own upload limit (the one it enforces)');
  const local = await get(`${urls.workstation}/api/fleet?local=1`);
  assert.deepEqual(local.body.hosts.map((h) => h.name), ['workstation']);
});

test('peek/send/keys are served locally or proxied exactly once', async (t) => {
  const { urls, lap, remote } = await startPair(t);
  const peek = await get(`${urls.laptop}/api/hosts/workstation/sessions/bbbbbbbb/peek?lines=50`);
  assert.equal(peek.status, 200);
  assert.equal(peek.body.host, 'workstation');
  assert.equal(peek.body.text, 'screen of two');
  assert.deepEqual(remote.calls.at(-1), ['peek', 'bbbbbbbb-0000-0000-0000-000000000002', 50]);

  assert.equal((await post(`${urls.laptop}/api/hosts/laptop/sessions/aaaaaaaa/send`, { text: 'go' })).status, 200);
  assert.deepEqual(lap.calls.at(-1), ['send', 'aaaaaaaa-0000-0000-0000-000000000001', 'go']);
  assert.equal((await post(`${urls.laptop}/api/hosts/workstation/sessions/bbbbbbbb/keys`, { key: 'Escape' })).status, 200);
  assert.deepEqual(remote.calls.at(-1), ['keys', 'bbbbbbbb-0000-0000-0000-000000000002', 'Escape']);

  const msgs = await get(`${urls.workstation}/api/hosts/laptop/sessions/aaaaaaaa/messages`);
  assert.equal(msgs.status, 200);
  assert.equal(msgs.body.messages[0].text, 'hi');

  // a request that already went through a proxy is never forwarded again
  const chained = await get(`${urls.laptop}/api/hosts/workstation/sessions/bbbbbbbb/peek?local=1`);
  assert.equal(chained.status, 404);
});

test('spawn validates against this host\'s spawnDirs and proxies to peers', async (t) => {
  const { urls, remote } = await startPair(t);
  const res = await post(`${urls.laptop}/api/hosts/workstation/spawn`, { name: 'My Job', prompt: 'hi' });
  assert.equal(res.status, 200);
  assert.equal(res.body.host, 'workstation');
  assert.equal(res.body.name, 'my-job');
  assert.equal(remote.calls.at(-1)[1].dir, fs.realpathSync(os.tmpdir()));
});

test('spawn rejects dirs outside this host\'s spawnDirs (400)', async (t) => {
  const { urls, remote } = await startPair(t);
  const before = remote.calls.length;
  const outside = await post(`${urls.laptop}/api/hosts/workstation/spawn`, { dir: '/' });
  assert.equal(outside.status, 400);
  assert.match(outside.body.error, /not inside one of this host's spawn dirs/);
  const escape = await post(`${urls.laptop}/api/hosts/workstation/spawn`, { dir: path.join(os.tmpdir(), '..', '..') });
  assert.equal(escape.status, 400);
  assert.equal(remote.calls.length, before, 'nothing spawned');
});

test('errors: unknown host/session/route, bad input, wrong method', async (t) => {
  const { urls } = await startPair(t);
  assert.equal((await get(`${urls.laptop}/api/hosts/nope/sessions/x/peek`)).status, 404);
  assert.equal((await get(`${urls.laptop}/api/hosts/laptop/sessions/zzzzzzzzzz/peek`)).status, 404);
  assert.equal((await get(`${urls.laptop}/api/nope`)).status, 404);
  assert.equal((await post(`${urls.laptop}/api/hosts/laptop/sessions/aaaaaaaa/send`, { text: '' })).status, 400);
  assert.equal((await post(`${urls.laptop}/api/hosts/laptop/sessions/aaaaaaaa/keys`, { key: 'C-c' })).status, 400);
  assert.equal((await get(`${urls.laptop}/api/hosts/laptop/sessions/aaaaaaaa/send`)).status, 405);
  assert.equal((await post(`${urls.laptop}/api/fleet`, {})).status, 405);
});

test('static UI is served from the configured ui dir', async (t) => {
  const { urls } = await startPair(t);
  const res = await fetch(`${urls.laptop}/`);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), '<p>custom ui</p>');
  assert.equal((await fetch(`${urls.laptop}/missing.js`)).status, 404);
});

test('kill is POST-only, served locally or proxied once, and reports what happened', async (t) => {
  const { urls, lap, remote } = await startPair(t);
  assert.equal((await get(`${urls.laptop}/api/hosts/laptop/sessions/aaaaaaaa/kill`)).status, 405);
  const local = await post(`${urls.laptop}/api/hosts/laptop/sessions/aaaaaaaa/kill`, {});
  assert.equal(local.status, 200);
  assert.deepEqual(local.body, {
    ok: true,
    host: 'laptop',
    id: 'aaaaaaaa-0000-0000-0000-000000000001',
    name: 'one',
    process: 'terminated',
    terminal: 'tmux-session-killed',
  });
  assert.deepEqual(lap.calls.at(-1), ['kill', 'aaaaaaaa-0000-0000-0000-000000000001']);
  const proxied = await post(`${urls.laptop}/api/hosts/workstation/sessions/bbbbbbbb/kill`, {});
  assert.equal(proxied.body.host, 'workstation');
  assert.deepEqual(remote.calls.at(-1), ['kill', 'bbbbbbbb-0000-0000-0000-000000000002']);
  assert.equal((await post(`${urls.laptop}/api/hosts/laptop/sessions/zzzzzzzzzz/kill`, {})).status, 404);
});

test('sleep is POST-only, runs fleet sleep on the session id and reports the dormant entry', async (t) => {
  const { urls, lap, remote } = await startPair(t);
  assert.equal((await get(`${urls.laptop}/api/hosts/laptop/sessions/aaaaaaaa/sleep`)).status, 405);
  const local = await post(`${urls.laptop}/api/hosts/laptop/sessions/aaaaaaaa/sleep`, {});
  assert.equal(local.status, 200);
  assert.equal(local.body.ok, true);
  assert.equal(local.body.id, 'aaaaaaaa-0000-0000-0000-000000000001');
  assert.equal(local.body.terminal, 'tmux-session-killed');
  assert.deepEqual(local.body.dormant, { kind: 'tmux', target: 'one', slept: true });
  assert.deepEqual(lap.calls.at(-1), ['sleep', 'aaaaaaaa-0000-0000-0000-000000000001', 'paused', null]);
  const proxied = await post(`${urls.laptop}/api/hosts/workstation/sessions/bbbbbbbb/sleep`, {});
  assert.equal(proxied.body.host, 'workstation');
  assert.deepEqual(remote.calls.at(-1), ['sleep', 'bbbbbbbb-0000-0000-0000-000000000002', 'paused', null]);
  assert.equal((await post(`${urls.laptop}/api/hosts/laptop/sessions/zzzzzzzzzz/sleep`, {})).status, 404);
});

test('snooze is POST-only, takes a future until or clear, and runs fleet snooze on the session id', async (t) => {
  const { urls, lap, remote } = await startPair(t);
  assert.equal((await get(`${urls.laptop}/api/hosts/laptop/sessions/aaaaaaaa/snooze`)).status, 405);
  const until = Date.now() + 3_600_000;
  const local = await post(`${urls.laptop}/api/hosts/laptop/sessions/aaaaaaaa/snooze`, { until });
  assert.equal(local.status, 200);
  assert.equal(local.body.id, 'aaaaaaaa-0000-0000-0000-000000000001');
  assert.deepEqual(local.body.snooze, { at: 1, until });
  assert.deepEqual(lap.calls.at(-1), ['snooze', 'aaaaaaaa-0000-0000-0000-000000000001', until]);
  assert.equal((await post(`${urls.laptop}/api/hosts/laptop/sessions/aaaaaaaa/snooze`, { until: Date.now() - 1 })).status, 400);
  assert.equal((await post(`${urls.laptop}/api/hosts/laptop/sessions/aaaaaaaa/snooze`, {})).status, 400);
  const cleared = await post(`${urls.laptop}/api/hosts/workstation/sessions/bbbbbbbb/snooze`, { clear: true });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.body.host, 'workstation');
  assert.equal(cleared.body.snooze, null);
  assert.deepEqual(remote.calls.at(-1), ['snooze', 'bbbbbbbb-0000-0000-0000-000000000002', 'clear']);
  assert.equal((await post(`${urls.laptop}/api/hosts/laptop/sessions/zzzzzzzzzz/snooze`, { until })).status, 404);
});

test('read is POST-only and runs fleet read on the session id, on the session\'s own host', async (t) => {
  const { urls, lap, remote } = await startPair(t);
  assert.equal((await get(`${urls.laptop}/api/hosts/laptop/sessions/aaaaaaaa/read`)).status, 405);
  const local = await post(`${urls.laptop}/api/hosts/laptop/sessions/aaaaaaaa/read`, {});
  assert.equal(local.status, 200);
  assert.deepEqual(local.body, { ok: true, host: 'laptop', id: 'aaaaaaaa-0000-0000-0000-000000000001', readAt: 1234 });
  assert.deepEqual(lap.calls.at(-1), ['read', 'aaaaaaaa-0000-0000-0000-000000000001']);
  // Another host's session: its own server keeps the mark, so every device agrees.
  const proxied = await post(`${urls.laptop}/api/hosts/workstation/sessions/bbbbbbbb/read`, {});
  assert.equal(proxied.status, 200);
  assert.equal(proxied.body.host, 'workstation');
  assert.deepEqual(remote.calls.at(-1), ['read', 'bbbbbbbb-0000-0000-0000-000000000002']);
  assert.ok(!lap.calls.some((c) => c[0] === 'read' && c[1].startsWith('bbbbbbbb')));
  assert.equal((await post(`${urls.laptop}/api/hosts/laptop/sessions/zzzzzzzzzz/read`, {})).status, 404);
});

test('autoname runs on the target host and shows up in /api/health', async (t) => {
  const { urls, remote } = await startPair(t);
  assert.equal((await get(`${urls.laptop}/api/hosts/workstation/autoname`)).status, 405);
  const res = await post(`${urls.laptop}/api/hosts/workstation/autoname`, {});
  assert.equal(res.status, 200);
  assert.equal(res.body.host, 'workstation');
  assert.deepEqual(res.body.renamed, [{ from: 'app-9d', to: 'fix-login' }]);
  assert.deepEqual(remote.calls.at(-1), ['autoname', 'manual']);
  const h = await get(`${urls.workstation}/api/health`);
  assert.deepEqual(h.body.autoName, { enabled: true, intervalMinutes: 5, lastRun: remote.autoNamer.lastRun });
  assert.equal((await post(`${urls.laptop}/api/hosts/nope/autoname`, {})).status, 404);
});

test('spawn without a name lets the auto-namer name it (only when auto-naming is on)', async (t) => {
  const { urls, remote } = await startPair(t);
  await post(`${urls.laptop}/api/hosts/workstation/spawn`, {});
  assert.equal(remote.calls.at(-1)[1].nameGiven, false);
  await post(`${urls.laptop}/api/hosts/workstation/spawn`, { name: 'job' });
  assert.equal(remote.calls.at(-1)[1].nameGiven, true);
});

test('spawn passes a valid model through and rejects a bad one (400, nothing spawned)', async (t) => {
  const { urls, remote } = await startPair(t);
  const ok = await post(`${urls.laptop}/api/hosts/workstation/spawn`, { model: 'claude-haiku-4-5-20251001' });
  assert.equal(ok.status, 200);
  assert.equal(remote.calls.at(-1)[1].model, 'claude-haiku-4-5-20251001');
  const before = remote.calls.length;
  const bad = await post(`${urls.laptop}/api/hosts/workstation/spawn`, { model: "x'; touch /tmp/pwned" });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /model must be/);
  assert.equal(remote.calls.length, before);
});

function spawnReq(body) {
  return import('node:stream').then(({ PassThrough }) => {
    const req = Object.assign(new PassThrough(), { method: 'POST', headers: {} });
    req.end(JSON.stringify(body));
    return req;
  });
}

test('an unnamed spawn with a first prompt schedules a targeted naming pass (auto-naming on only)', async () => {
  const scheduled = [];
  const spawnNamer = { schedule: async (tmux) => void scheduled.push(tmux) };
  const mk = (enabled) => {
    const host = fakeHost('solo', []);
    const config = normalizeConfig({ self: 'solo', web: { autoName: { enabled } }, spawnDirs: [{ path: os.tmpdir() }] }, { env: {}, home: '/home/tester' });
    return createApi({ config, ...host, spawnNamer, warmFleet: false });
  };
  const url = new URL('http://x/api/hosts/solo/spawn');
  const on = mk(true);
  const res = await on(await spawnReq({ prompt: 'reply ok' }), url);
  assert.deepEqual(scheduled, [res.body.tmuxSession]);
  await on(await spawnReq({}), url); // no first prompt: nothing to name from yet
  await on(await spawnReq({ name: 'job', prompt: 'x' }), url); // named by hand
  assert.equal(scheduled.length, 1);
  await mk(false)(await spawnReq({ prompt: 'reply ok' }), url);
  assert.equal(scheduled.length, 1, 'auto-naming off: fw-hhmmss fallback, no pass');
});

test('spawn keeps `claude -n <name>` when auto-naming is off', async () => {
  const host = fakeHost('solo', []);
  const config = normalizeConfig({ self: 'solo', web: { autoName: { enabled: false } }, spawnDirs: [{ path: os.tmpdir() }] }, { env: {}, home: '/home/tester' });
  const api = createApi({ config, ...host, warmFleet: false });
  const req = Object.assign(new (await import('node:stream')).PassThrough(), { method: 'POST', headers: {} });
  req.end('{}');
  await api(req, new URL('http://x/api/hosts/solo/spawn'));
  assert.equal(host.calls.at(-1)[1].nameGiven, true);
});

test('spawn: false — the host offers no spawn dirs and every route that starts an agent there is refused', async (t) => {
  const { urls, remote, lap } = await startPair(t, { raw: { workstation: { spawn: false, spawnDirs: [{ label: 'Tmp', paths: { workstation: os.tmpdir() } }, { label: 'App', paths: { workstation: os.tmpdir() }, hidden: true }] } } });
  const fleet = await get(`${urls.laptop}/api/fleet`);
  const ws = fleet.body.hosts.find((h) => h.name === 'workstation');
  assert.equal(ws.spawn, false);
  assert.deepEqual(ws.spawnDirs, []);
  assert.deepEqual(ws.hiddenSpawnDirs, []);
  const lapHost = fleet.body.hosts.find((h) => h.name === 'laptop');
  assert.equal(lapHost.spawn, undefined, 'other hosts are unchanged');
  assert.equal(lapHost.spawnDirs[0].label, 'Tmp');

  const refused = async (pathname, body) => {
    const r = await post(`${urls.laptop}${pathname}`, body);
    assert.equal(r.status, 403, pathname);
    assert.equal(r.body.noSpawn, true, pathname);
    assert.match(r.body.error, /workstation does not run agent sessions \(config spawn: false\)/);
  };
  await refused('/api/hosts/workstation/spawn', { prompt: 'hi' });
  await refused('/api/hosts/workstation/spawn', { prompt: 'hi', embed: 'brain', dir: os.tmpdir() });
  await refused('/api/hosts/workstation/prs/spawn', { pr: 'acme/app#1' });
  await refused('/api/hosts/workstation/tasks/spawn', { task: '1001', dir: os.tmpdir() });
  await refused('/api/hosts/workstation/schedule', { at: 'in 2h', dir: os.tmpdir() });
  assert.ok(!remote.calls.some(([c]) => ['spawn', 'prCheckout', 'taskShow', 'scheduleAdd'].includes(c)), 'nothing ran on the no-spawn host');

  // The laptop still spawns.
  const ok = await post(`${urls.workstation}/api/hosts/laptop/spawn`, { prompt: 'hi' });
  assert.equal(ok.status, 200);
  assert.equal(lap.calls.filter(([c]) => c === 'spawn').length, 1);
});

test('spawn: false — operator, dormant restore and the spawner backstop refuse; dry runs and reads still work', async () => {
  const host = fakeHost('solo', []);
  const config = normalizeConfig({ self: 'solo', spawn: false, web: { operator: { hosts: ['solo'] } } }, { env: {}, home: '/home/tester' });
  assert.equal(config.spawn, false);
  const operator = { status: async () => ({ host: 'solo', session: null }), ensure: async () => assert.fail('operator must not start'), stamp: (h) => h };
  const restores = [];
  const dormant = { list: async () => ({ dormant: [] }), restore: async (c) => (restores.push(c), { restored: [], failed: [] }), forget: async () => ({ forgotten: [] }) };
  const api = createApi({ config, ...host, operator, dormant, warmFleet: false });
  const call = async (pathname, body) => api(await spawnReq(body), new URL(`http://x${pathname}`)).catch((e) => e);

  const local = await call('/api/operator?local=1', {});
  assert.equal(local.status, 403);
  assert.match(local.message, /solo does not run agent sessions/);
  const routed = await call('/api/operator', {});
  assert.equal(routed.status, 503, 'the only operator host runs no sessions: none answered');
  assert.match(routed.message, /solo does not run agent sessions/);
  const status = await api({ method: 'GET', headers: {} }, new URL('http://x/api/operator?local=1'));
  assert.equal(status.status, 200, 'GET (is it running) still answers');

  const restore = await call('/api/hosts/solo/dormant/restore', { all: true });
  assert.equal(restore.status, 403);
  assert.equal(restore.body.noSpawn, true);
  assert.equal(restores.length, 0);
  const dry = await call('/api/hosts/solo/dormant/restore', { all: true, dryRun: true });
  assert.equal(dry.status, 200);

  const fleet = await api({ method: 'GET', headers: {} }, new URL('http://x/api/fleet?local=1'));
  assert.deepEqual(fleet.body.hosts[0].spawnDirs, []);
  assert.equal(fleet.body.hosts[0].spawn, false);
});

test('spawn: false — the spawner itself refuses (backstop)', async () => {
  const { createSpawner } = await import('../lib/spawn.mjs');
  const ran = [];
  const spawner = createSpawner({ run: async (...a) => (ran.push(a), { stdout: '', stderr: '' }), refuse: 'solo does not run agent sessions (config spawn: false)', sleep: async () => {} });
  await assert.rejects(spawner.spawn({ name: 'x', dir: os.tmpdir(), prompt: '' }), (e) => e.status === 403 && e.noSpawn === true);
  assert.equal(ran.length, 0);
});

test('/api/fleet is served from the warm snapshot with snapshotAt', async (t) => {
  const { urls } = await startPair(t);
  const first = await get(`${urls.laptop}/api/fleet`);
  assert.equal(typeof first.body.snapshotAt, 'number');
  const again = await get(`${urls.laptop}/api/fleet`);
  assert.ok(again.body.snapshotAt >= first.body.snapshotAt);
  assert.deepEqual(again.body.hosts.map((h) => h.name), ['laptop', 'workstation']);
});

test('static files carry a weak ETag and answer 304 to If-None-Match', async (t) => {
  const { urls } = await startPair(t);
  const res = await fetch(`${urls.laptop}/`);
  const etag = res.headers.get('etag');
  assert.match(etag, /^W\/"[0-9a-f]+-[0-9a-f]+"$/);
  await res.text();
  const cached = await fetch(`${urls.laptop}/`, { headers: { 'if-none-match': etag } });
  assert.equal(cached.status, 304);
  assert.equal(cached.headers.get('etag'), etag);
  const other = await fetch(`${urls.laptop}/`, { headers: { 'if-none-match': 'W/"nope"' } });
  assert.equal(other.status, 200);
  await other.text();
});

test('rename is POST-only, validated, served locally or proxied once, and a held session is a 409', async (t) => {
  const { lap, remote, urls } = await startPair(t);
  const base = `${urls.laptop}/api/hosts`;
  assert.equal((await get(`${base}/laptop/sessions/aaaaaaaa/rename`)).status, 405);
  // The session id goes to the CLI, never the fuzzy id from the URL.
  const local = await post(`${base}/laptop/sessions/aaaaaaaa/rename`, { title: '  Fix login  ' });
  assert.equal(local.status, 200);
  assert.equal(local.body.ok, true);
  assert.equal(local.body.result, 'renamed');
  assert.equal(local.body.title, 'Fix login');
  assert.equal(local.body.tmux.to, 'fix-login');
  assert.deepEqual(lap.calls.at(-1), ['rename', 'aaaaaaaa-0000-0000-0000-000000000001', 'Fix login']);

  const proxied = await post(`${base}/workstation/sessions/bbbbbbbb/rename`, { title: 'Docs refresh' });
  assert.equal(proxied.status, 200);
  assert.deepEqual(remote.calls.at(-1), ['rename', 'bbbbbbbb-0000-0000-0000-000000000002', 'Docs refresh']);
  assert.equal(lap.calls.filter((c) => c[0] === 'rename').length, 1, 'proxied, not run on the laptop');

  const held = await post(`${base}/workstation/sessions/bbbbbbbb/rename`, { title: 'while waiting' });
  assert.equal(held.status, 409);
  assert.equal(held.body.result, 'held');
  assert.match(held.body.error, /waiting on you/);

  const failed = await post(`${base}/laptop/sessions/aaaaaaaa/rename`, { title: 'explode' });
  assert.equal(failed.status, 502);
  assert.match(failed.body.error, /rename failed: tmux: boom/);

  for (const title of [undefined, 42, '   ', 'two\nlines', 'x'.repeat(65)]) {
    assert.equal((await post(`${base}/laptop/sessions/aaaaaaaa/rename`, { title })).status, 400, String(title));
  }
  assert.equal((await post(`${base}/laptop/sessions/zzzzzzzzzz/rename`, { title: 'x' })).status, 404);
});

test('autoname regenerates one session: POST-only, by session id with --refresh, proxied once, held is a 409', async (t) => {
  const { lap, remote, urls } = await startPair(t);
  const base = `${urls.laptop}/api/hosts`;
  assert.equal((await get(`${base}/laptop/sessions/aaaaaaaa/autoname`)).status, 405);
  const local = await post(`${base}/laptop/sessions/aaaaaaaa/autoname`, {});
  assert.equal(local.status, 200);
  assert.equal(local.body.name, 'fix-login');
  assert.deepEqual(lap.calls.at(-1), ['nameOne', 'aaaaaaaa-0000-0000-0000-000000000001', true, false]);

  const held = await post(`${base}/workstation/sessions/bbbbbbbb/autoname`, {});
  assert.equal(held.status, 409);
  assert.match(held.body.error, /waiting on you/);
  assert.deepEqual(remote.calls.at(-1), ['nameOne', 'bbbbbbbb-0000-0000-0000-000000000002', true, false]);
  assert.equal(lap.calls.filter((c) => c[0] === 'nameOne').length, 1, 'proxied, not run on the laptop');
});

test('fleet CLI rename runs `fleet rename <id> <title> --json` and resolves a held report (exit 3)', async () => {
  const calls = [];
  let mode = 'ok';
  const run = async (bin, args, opts) => {
    calls.push({ args, opts });
    if (mode === 'held') {
      throw Object.assign(new Error('exit 3'), { code: 3, stdout: JSON.stringify({ ok: false, result: 'held', held: 'waiting', message: 'x is waiting on you — nothing sent' }) });
    }
    if (mode === 'fail') throw Object.assign(new Error('Error: no live session matches "x"'), { code: 1, stdout: '' });
    return { stdout: JSON.stringify({ ok: true, result: 'sent', title: 'T' }), stderr: '' };
  };
  const cli = createFleetCli({ run, bin: '/x/fleet' });
  assert.equal((await cli.rename({ target: 'abc', title: 'T' })).result, 'sent');
  assert.deepEqual(calls[0].args, ['rename', 'abc', 'T', '--json']);
  assert.equal(calls[0].opts.env.NO_COLOR, '1');
  mode = 'held';
  assert.equal((await cli.rename({ target: 'abc', title: 'T' })).held, 'waiting');
  mode = 'fail';
  await assert.rejects(cli.rename({ target: 'abc', title: 'T' }), /no live session/);
});

test('stacks: settings/health advertise them; a server without the stacks module answers 501, also through a peer', async (t) => {
  const { urls } = await startPair(t);
  const s = await get(`${urls.laptop}/api/settings`);
  assert.deepEqual(s.body.stacks, { enabled: false, model: 'sonnet', generate: true });
  const h = await get(`${urls.laptop}/api/health`);
  assert.deepEqual(h.body.stacks, { sync: false, lastSync: null });
  const proxied = await get(`${urls.laptop}/api/hosts/workstation/stacks`);
  assert.equal(proxied.status, 501);
  assert.match(proxied.body.error, /stacks are not available/);
  assert.equal((await get(`${urls.laptop}/api/hosts/laptop/stacks/not-a-stack`)).status, 400);
  // The kill still works (and skips the sync) without it.
  assert.equal((await post(`${urls.laptop}/api/hosts/laptop/sessions/aaaaaaaa/kill`, {})).status, 200);
});

test('usage is GET-only, served locally or proxied once, with ?refresh=1 passed through', async (t) => {
  const { urls, lap, remote } = await startPair(t);
  const here = await get(`${urls.laptop}/api/hosts/laptop/usage`);
  assert.equal(here.status, 200);
  assert.deepEqual([here.body.host, here.body.account.email, here.body.limits[0].percent], ['laptop', 'me@laptop', 25]);
  const there = await get(`${urls.laptop}/api/hosts/workstation/usage?refresh=1`);
  assert.deepEqual([there.body.host, there.body.account.email], ['workstation', 'me@workstation']);
  assert.deepEqual(lap.calls.filter((c) => c[0] === 'usage'), [['usage', false]]);
  assert.deepEqual(remote.calls.filter((c) => c[0] === 'usage'), [['usage', true]]);
  assert.equal((await post(`${urls.laptop}/api/hosts/laptop/usage`, {})).status, 405);
  assert.equal((await get(`${urls.laptop}/api/hosts/nope/usage`)).status, 404);
});

test('prs is GET-only, served locally or proxied, with ?refresh=1 passed through', async (t) => {
  const { urls, lap, remote } = await startPair(t);
  const here = await get(`${urls.laptop}/api/hosts/laptop/prs`);
  assert.equal(here.status, 200);
  assert.deepEqual([here.body.host, here.body.user, here.body.prs[0].column], ['laptop', 'me-laptop', 'waitingOnMe']);
  // Worktrees get "Open in editor" links from the server the browser asked (no ssh alias: none).
  assert.equal(here.body.prs[0].local.editorUrl, 'vscode://file/home/tester/wt/app%20feat');
  assert.equal(here.body.prs[1].local, undefined);
  const there = await get(`${urls.laptop}/api/hosts/workstation/prs?refresh=1`);
  assert.deepEqual([there.body.host, there.body.user], ['workstation', 'me-workstation']);
  assert.equal(there.body.prs[0].local.editorUrl, null);
  assert.deepEqual(lap.calls.filter((c) => c[0] === 'prs'), [['prs', false]]);
  assert.deepEqual(remote.calls.filter((c) => c[0] === 'prs'), [['prs', true]]);
  assert.equal((await post(`${urls.laptop}/api/hosts/laptop/prs`, {})).status, 405);
});

test('prs/checkout and prs/spawn: worktree first, then a session there told about the PR; proxied to peers', async (t) => {
  const { urls, lap, remote } = await startPair(t);
  const co = await post(`${urls.laptop}/api/hosts/laptop/prs/checkout`, { pr: 'acme/app#12' });
  assert.equal(co.status, 200);
  assert.deepEqual([co.body.host, co.body.worktree.path], ['laptop', '/home/tester/wt/app-feat']);
  assert.equal(co.body.worktree.editorUrl, 'vscode://file/home/tester/wt/app-feat');
  assert.equal(lap.calls.filter((c) => c[0] === 'spawn').length, 0);

  const sp = await post(`${urls.laptop}/api/hosts/workstation/prs/spawn`, { pr: 'acme/inhome#12', prompt: '  Check CI. ', name: 'pr-12', model: 'opus' });
  assert.equal(sp.status, 200);
  assert.equal(sp.body.host, 'workstation');
  assert.equal(sp.body.spawn.tmuxSession, 'pr-12');
  const [, req] = remote.calls.find((c) => c[0] === 'spawn');
  assert.equal(req.dir, fs.realpathSync(os.tmpdir()));
  assert.equal(req.prompt, `You're working on pull request acme/inhome#12 in ${path.join(os.tmpdir(), 'wt', 'inhome-feat')}. Check CI.`);
  assert.equal(req.model, 'opus');
  assert.equal(lap.calls.filter((c) => c[0] === 'spawn').length, 0);
});

test('prs/spawn: a worktree under a spawn dir starts the session in that dir; no prompt = wait', async (t) => {
  const { urls, lap } = await startPair(t);
  const sp = await post(`${urls.laptop}/api/hosts/laptop/prs/spawn`, { pr: 'acme/inhome#5' });
  assert.equal(sp.status, 200);
  const wt = path.join(os.tmpdir(), 'wt', 'inhome-feat');
  assert.equal(sp.body.worktree.path, wt);
  const [, req] = lap.calls.find((c) => c[0] === 'spawn');
  assert.equal(req.dir, fs.realpathSync(os.tmpdir()));
  assert.equal(req.prompt, `Working on PR https://github.com/acme/inhome/pull/5 in worktree ${wt}. Check it out and wait for further instructions.`);
});

test('prs/spawn: a worktree outside every spawn dir is refused like /spawn; nothing starts', async (t) => {
  const { urls, lap } = await startPair(t);
  const r = await post(`${urls.laptop}/api/hosts/laptop/prs/spawn`, { pr: 'acme/outside#12' });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /not inside one of this host's spawn dirs/);
  assert.equal(lap.calls.filter((c) => c[0] === 'spawn').length, 0);
});

test('prs/spawn: bad input is a 400 before anything is fetched; a failed checkout spawns nothing', async (t) => {
  const { urls, lap } = await startPair(t);
  for (const pr of ['app#12', 'acme/app', '../x#1', 'acme/app#0', 42]) {
    const r = await post(`${urls.laptop}/api/hosts/laptop/prs/spawn`, { pr });
    assert.equal(r.status, 400, String(pr));
  }
  assert.equal((await post(`${urls.laptop}/api/hosts/laptop/prs/spawn`, { pr: 'acme/app#1', model: 'x y' })).status, 400);
  assert.equal(lap.calls.filter((c) => c[0] === 'prCheckout').length, 0);
  const r = await post(`${urls.laptop}/api/hosts/laptop/prs/spawn`, { pr: 'acme/gone#9' });
  assert.equal(r.status, 502);
  assert.match(r.body.error, /clone it there first/);
  assert.equal(lap.calls.filter((c) => c[0] === 'spawn').length, 0);
  assert.equal((await get(`${urls.laptop}/api/hosts/laptop/prs/spawn`)).status, 405);
});

test('prs/seen marks a PR seen on the host it was fetched on', async (t) => {
  const { urls, lap, remote } = await startPair(t);
  const r = await post(`${urls.laptop}/api/hosts/workstation/prs/seen`, { pr: 'acme/app#30' });
  assert.equal(r.status, 200);
  assert.deepEqual([r.body.host, r.body.pr, r.body.seenAt], ['workstation', 'acme/app#30', 1000]);
  assert.deepEqual(remote.calls.filter((c) => c[0] === 'prSeen'), [['prSeen', 'acme/app#30']]);
  assert.equal(lap.calls.filter((c) => c[0] === 'prSeen').length, 0);
  assert.equal((await post(`${urls.laptop}/api/hosts/laptop/prs/seen`, { pr: 'app#30' })).status, 400);
  assert.equal(lap.calls.filter((c) => c[0] === 'prCheckout').length, 0);
});

test('prs/approve and prs/sync run on the PR host and answer where it is now', async (t) => {
  const { urls, lap, remote } = await startPair(t);
  let r = await post(`${urls.laptop}/api/hosts/workstation/prs/approve`, { pr: 'acme/app#30', body: 'LGTM' });
  assert.equal(r.status, 200);
  assert.deepEqual([r.body.host, r.body.pr, r.body.cached, r.body.column], ['workstation', 'acme/app#30', true, null]);
  assert.deepEqual(remote.calls.filter((c) => c[0] === 'prApprove'), [['prApprove', 'acme/app#30', 'LGTM']]);
  assert.equal(lap.calls.filter((c) => c[0] === 'prApprove').length, 0);
  r = await post(`${urls.laptop}/api/hosts/laptop/prs/sync`, { pr: 'acme/app#31' });
  assert.equal(r.status, 200);
  assert.equal(r.body.column, 'waitingOnMe');
  r = await post(`${urls.laptop}/api/hosts/laptop/prs/approve`, { pr: 'acme/own#1' });
  assert.equal(r.status, 502);
  assert.match(r.body.error, /your own pull request/);
  assert.equal((await post(`${urls.laptop}/api/hosts/laptop/prs/approve`, { pr: 'app#1' })).status, 400);
  assert.equal((await post(`${urls.laptop}/api/hosts/laptop/prs/approve`, { pr: 'acme/app#1', body: 'x'.repeat(8001) })).status, 400);
});

test('prs/dismiss runs on the PR host, undo brings it back', async (t) => {
  const { urls, lap, remote } = await startPair(t);
  let r = await post(`${urls.laptop}/api/hosts/workstation/prs/dismiss`, { pr: 'acme/app#30' });
  assert.equal(r.status, 200);
  assert.deepEqual([r.body.host, r.body.pr, r.body.dismissed], ['workstation', 'acme/app#30', true]);
  r = await post(`${urls.laptop}/api/hosts/workstation/prs/dismiss`, { pr: 'acme/app#30', undo: true });
  assert.equal(r.body.dismissed, false);
  assert.deepEqual(remote.calls.filter((c) => c[0] === 'prDismiss'), [['prDismiss', 'acme/app#30', false], ['prDismiss', 'acme/app#30', true]]);
  assert.equal(lap.calls.filter((c) => c[0] === 'prDismiss').length, 0);
  assert.equal((await post(`${urls.laptop}/api/hosts/laptop/prs/dismiss`, { pr: 'app#1' })).status, 400);
});

test('prs: a CLI failure is a 502 with its reason', async () => {
  const host = fakeHost('broken', []);
  const config = normalizeConfig({ self: 'broken' }, { env: {}, home: '/home/tester' });
  const api = createApi({ config, ...host, warmFleet: false });
  await assert.rejects(api({ method: 'GET', headers: {} }, new URL('http://x/api/hosts/broken/prs')), (e) => e.status === 502 && /gh auth login/.test(e.message));
});

test('fleet CLI prs runs `fleet --local prs --json [--refresh]` and surfaces the last error line', async () => {
  const calls = [];
  let stderr = null;
  const run = async (bin, args) => {
    calls.push(args);
    if (stderr) throw Object.assign(new Error('exit 1'), { code: 1, stderr });
    return { stdout: JSON.stringify({ prs: [], stale: false }), stderr: '' };
  };
  const cli = createFleetCli({ run, bin: '/x/fleet' });
  assert.deepEqual(await cli.prs(), { prs: [], stale: false });
  await cli.prs({ refresh: true });
  assert.deepEqual(calls, [['--local', 'prs', '--json'], ['--local', 'prs', '--json', '--refresh']]);
  stderr = 'warning: prs.orgs: 3 is not a name\nError: gh api graphql failed: HTTP 502\n';
  await assert.rejects(cli.prs(), /^FleetCliError: gh api graphql failed: HTTP 502$/);
  stderr = "error: unrecognized subcommand 'prs'\n";
  await assert.rejects(cli.prs(), (e) => e.missing === true);
});

test('fleet CLI prCheckout runs `fleet --local pr checkout --json -- <ref>`', async () => {
  const calls = [];
  let stderr = null;
  const run = async (bin, args) => {
    calls.push(args);
    if (stderr) throw Object.assign(new Error('exit 1'), { code: 1, stderr });
    return { stdout: JSON.stringify({ path: '/w', created: true }), stderr: '' };
  };
  const cli = createFleetCli({ run, bin: '/x/fleet' });
  assert.deepEqual(await cli.prCheckout('acme/app#3'), { path: '/w', created: true });
  assert.deepEqual(calls, [['--local', 'pr', 'checkout', '--json', '--', 'acme/app#3']]);
  stderr = 'Error: git fetch --quiet origin feat: fatal: could not read from remote\n';
  await assert.rejects(cli.prCheckout('acme/app#3'), /^FleetCliError: git fetch --quiet origin feat: fatal/);
  stderr = null;
  await cli.prSeen('acme/app#3');
  assert.deepEqual(calls.at(-1), ['--local', 'pr', 'seen', '--json', '--', 'acme/app#3']);
  stderr = "error: unrecognized subcommand 'seen'\n";
  await assert.rejects(cli.prSeen('acme/app#3'), (e) => e.missing === true);
});

test('tasks is GET-only, served locally or proxied, with ?refresh=1 passed through', async (t) => {
  const { urls, lap, remote } = await startPair(t);
  const here = await get(`${urls.laptop}/api/hosts/laptop/tasks`);
  assert.equal(here.status, 200);
  assert.deepEqual([here.body.host, here.body.user.name, here.body.tasks[0].id], ['laptop', 'Ada@laptop', '1001']);
  const there = await get(`${urls.laptop}/api/hosts/workstation/tasks?refresh=1`);
  assert.deepEqual([there.body.host, there.body.user.name], ['workstation', 'Ada@workstation']);
  assert.deepEqual(lap.calls.filter((c) => c[0] === 'tasks'), [['tasks', false]]);
  assert.deepEqual(remote.calls.filter((c) => c[0] === 'tasks'), [['tasks', true]]);
  assert.equal((await post(`${urls.laptop}/api/hosts/laptop/tasks`, {})).status, 405);
  assert.equal((await get(`${urls.laptop}/api/hosts/laptop/tasks/status`)).status, 405);
});

test('focus: status and start/stop on the host it names, proxied there; bad bodies are 400s', async (t) => {
  const { urls, lap, remote } = await startPair(t);
  assert.deepEqual((await get(`${urls.laptop}/api/settings`)).body.focus, { host: null });
  const r = await post(`${urls.laptop}/api/hosts/workstation/focus`, { on: true, minutes: 25 });
  assert.equal(r.status, 200);
  assert.deepEqual([r.body.host, r.body.active], ['workstation', true]);
  assert.equal((await get(`${urls.laptop}/api/hosts/workstation/focus`)).body.active, true);
  assert.equal((await get(`${urls.laptop}/api/hosts/laptop/focus`)).body.active, false);
  await post(`${urls.workstation}/api/hosts/workstation/focus`, { on: false });
  assert.deepEqual(remote.calls.filter((c) => c[0].startsWith('focus')), [['focusStart', 25], ['focusStop']]);
  for (const body of [{}, { on: 'yes' }, { on: true, minutes: 0 }, { on: true, minutes: 2.5 }]) {
    assert.equal((await post(`${urls.laptop}/api/hosts/laptop/focus`, body)).status, 400, JSON.stringify(body));
  }
  assert.equal(lap.calls.filter((c) => c[0].startsWith('focus')).length, 0);
});

test('focus: no focus CLI is a 501', async () => {
  const host = fakeHost('solo', []);
  const config = normalizeConfig({ self: 'solo', web: { focus: { host: 'solo' } } }, { env: {}, home: '/home/tester' });
  assert.equal(config.focus.host, 'solo');
  host.focus.status = async () => {
    throw Object.assign(new Error('focus not found on this host'), { missing: true });
  };
  const api = createApi({ config, ...host, warmFleet: false });
  await assert.rejects(api({ method: 'GET', headers: {} }, new URL('http://x/api/hosts/solo/focus')), (e) => e.status === 501);
});

test('tasks: a CLI failure is a 502 with its reason; a CLI without the command is a 501', async () => {
  const host = fakeHost('broken', []);
  const config = normalizeConfig({ self: 'broken' }, { env: {}, home: '/home/tester' });
  const api = createApi({ config, ...host, warmFleet: false });
  await assert.rejects(api({ method: 'GET', headers: {} }, new URL('http://x/api/hosts/broken/tasks')), (e) => e.status === 502 && /tasks\.token/.test(e.message));
  host.cli.tasks = async () => {
    throw Object.assign(new Error('x'), { missing: true });
  };
  await assert.rejects(api({ method: 'GET', headers: {} }, new URL('http://x/api/hosts/broken/tasks')), (e) => e.status === 501);
  delete host.cli.tasks;
  await assert.rejects(api({ method: 'GET', headers: {} }, new URL('http://x/api/hosts/broken/tasks')), (e) => e.status === 501);
});

test('tasks/status moves a task on the host it was fetched on; ids or links only', async (t) => {
  const { urls, lap, remote } = await startPair(t);
  const r = await post(`${urls.laptop}/api/hosts/workstation/tasks/status`, { task: 'https://app.productive.io/1-acme/tasks/1001', status: 'Working' });
  assert.equal(r.status, 200);
  assert.deepEqual([r.body.host, r.body.task.id, r.body.task.status.name], ['workstation', '1001', 'Working']);
  assert.deepEqual(remote.calls.filter((c) => c[0] === 'taskStatus'), [['taskStatus', '1001', 'Working']]);
  for (const task of ['abc', '0', '../1', 'https://evil.example/tasks/1', null]) {
    assert.equal((await post(`${urls.laptop}/api/hosts/laptop/tasks/status`, { task, status: 'Working' })).status, 400, String(task));
  }
  assert.equal((await post(`${urls.laptop}/api/hosts/laptop/tasks/status`, { task: '1001' })).status, 400);
  assert.equal(lap.calls.filter((c) => c[0] === 'taskStatus').length, 0);
});

test('tasks/spawn: a session in a spawn dir whose first prompt is the task context line + the prompt', async (t) => {
  const { urls, lap, remote } = await startPair(t);
  const sp = await post(`${urls.laptop}/api/hosts/workstation/tasks/spawn`, { task: '1001', dir: os.tmpdir(), prompt: '  Plan it. ', name: 'task-1001', model: 'opus' });
  assert.equal(sp.status, 200);
  assert.deepEqual([sp.body.host, sp.body.task.id, sp.body.spawn.tmuxSession], ['workstation', '1001', 'task-1001']);
  const [, req] = remote.calls.find((c) => c[0] === 'spawn');
  assert.equal(req.prompt, 'Productive task #12 “Fix it”: https://app.productive.io/1-acme/tasks/1001. Plan it.');
  assert.equal(req.model, 'opus');
  assert.equal(lap.calls.filter((c) => c[0] === 'spawn').length, 0);

  // Bad input: 400 before anything is looked up; outside the spawn dirs: refused.
  assert.equal((await post(`${urls.laptop}/api/hosts/laptop/tasks/spawn`, { task: 'x', dir: os.tmpdir() })).status, 400);
  assert.equal((await post(`${urls.laptop}/api/hosts/laptop/tasks/spawn`, { task: '1001', dir: os.tmpdir(), model: 'x y' })).status, 400);
  assert.equal(lap.calls.filter((c) => c[0] === 'taskShow').length, 0);
  const outside = await post(`${urls.laptop}/api/hosts/laptop/tasks/spawn`, { task: '1001', dir: '/' });
  assert.ok(outside.status >= 400, String(outside.status));
  const gone = await post(`${urls.laptop}/api/hosts/laptop/tasks/spawn`, { task: '404', dir: os.tmpdir() });
  assert.equal(gone.status, 502);
  assert.equal(lap.calls.filter((c) => c[0] === 'spawn').length, 0);
});

test('schedule: add (a time, or a task + time) on the named host, list, cancel; bad input is a 400', async (t) => {
  const { urls, lap, remote } = await startPair(t);
  const list = await fetch(`${urls.laptop}/api/hosts/workstation/schedule`).then((r) => r.json());
  assert.deepEqual([list.host, list.entries], ['workstation', []]);

  const timed = await post(`${urls.laptop}/api/hosts/workstation/schedule`, { at: '2026-10-29T07:30', dir: os.tmpdir(), prompt: ' Triage. ', model: 'opus' });
  assert.equal(timed.status, 200);
  assert.equal(timed.body.host, 'workstation');
  const [, o] = remote.calls.find((c) => c[0] === 'scheduleAdd');
  assert.deepEqual([o.at, o.task, o.prompt, o.model, o.name], ['2026-10-29T07:30', null, 'Triage.', 'opus', null]);

  const linked = await post(`${urls.laptop}/api/hosts/workstation/schedule`, { task: 'https://app.productive.io/1-acme/tasks/1001', time: '09:15', dir: os.tmpdir() });
  assert.equal(linked.status, 200);
  const [, o2] = remote.calls.filter((c) => c[0] === 'scheduleAdd')[1];
  assert.deepEqual([o2.at, o2.task, o2.time], [null, '1001', '09:15']);

  const cancel = await post(`${urls.laptop}/api/hosts/workstation/schedule/sabc/cancel`, {});
  assert.equal(cancel.status, 200);
  assert.deepEqual(remote.calls.find((c) => c[0] === 'scheduleCancel'), ['scheduleCancel', 'sabc']);

  for (const body of [
    { dir: os.tmpdir() }, // no when
    { at: 'tomorrow 09:00', task: '1001', dir: os.tmpdir() }, // both
    { at: '$(reboot)', dir: os.tmpdir() },
    { at: 'in 2h', time: '09:00', dir: os.tmpdir() }, // time without a task
    { task: 'x', dir: os.tmpdir() },
    { at: 'in 2h', dir: os.tmpdir(), model: 'x y' },
  ]) {
    assert.equal((await post(`${urls.laptop}/api/hosts/laptop/schedule`, body)).status, 400, JSON.stringify(body));
  }
  const outside = await post(`${urls.laptop}/api/hosts/laptop/schedule`, { at: 'in 2h', dir: '/' });
  assert.ok(outside.status >= 400, String(outside.status));
  assert.equal(lap.calls.filter((c) => c[0] === 'scheduleAdd').length, 0);
});

test('fleet CLI schedule / add / cancel pass every value as one flag', async () => {
  const calls = [];
  const run = async (bin, args) => {
    calls.push(args);
    return { stdout: args.includes('add') ? JSON.stringify({ id: 's1' }) : JSON.stringify({ host: 'h', entries: [] }), stderr: '' };
  };
  const cli = createFleetCli({ run, bin: '/x/fleet' });
  await cli.schedule();
  await cli.scheduleAdd({ at: 'in 2h', dir: '/d', prompt: '-rf', harness: 'codex' });
  await cli.scheduleAdd({ task: '1001', time: '09:00', dir: '/d', name: 'n', ghIdentity: 'bot' });
  await cli.scheduleCancel('s1');
  assert.deepEqual(calls, [
    ['--local', 'schedule', '--json'],
    ['--local', 'schedule', 'add', '--json', '--at=in 2h', '--dir=/d', '--harness=codex', '--', '-rf'],
    ['--local', '--gh-identity=bot', 'schedule', 'add', '--json', '--task=1001', '--time=09:00', '--dir=/d', '--name=n'],
    ['--local', 'schedule', 'cancel', '--', 's1'],
  ]);
});

test('fleet CLI tasks / task show / task status run the CLI and flag a missing command', async () => {
  const calls = [];
  let stderr = null;
  const run = async (bin, args) => {
    calls.push(args);
    if (stderr) throw Object.assign(new Error('exit 1'), { code: 1, stderr });
    return { stdout: JSON.stringify({ tasks: [] }), stderr: '' };
  };
  const cli = createFleetCli({ run, bin: '/x/fleet' });
  await cli.tasks();
  await cli.tasks({ refresh: true });
  await cli.taskShow('1001');
  await cli.taskStatus('1001', 'Peer Review');
  assert.deepEqual(calls, [
    ['--local', 'tasks', '--json'],
    ['--local', 'tasks', '--json', '--refresh'],
    ['--local', 'task', 'show', '--json', '--', '1001'],
    ['--local', 'task', 'status', '--json', '--', '1001', 'Peer Review'],
  ]);
  stderr = 'warning: tasks.refresh: 1s is too short\nError: no Productive API token: set tasks.token\n';
  await assert.rejects(cli.tasks(), /^FleetCliError: no Productive API token: set tasks.token$/);
  stderr = "error: unrecognized subcommand 'tasks'\n";
  await assert.rejects(cli.tasks(), (e) => e.missing === true);
  stderr = "error: unrecognized subcommand 'task'\n";
  await assert.rejects(cli.taskShow('1'), (e) => e.missing === true);
});

test('harnesses: per host, cached, Claude models from the config, proxied to peers', async (t) => {
  const { urls, lap, remote } = await startPair(t);
  const here = await get(`${urls.laptop}/api/hosts/laptop/harnesses`);
  assert.equal(here.status, 200);
  assert.deepEqual(here.body.harnesses.map((h) => [h.id, h.installed]), [['claude', true], ['codex', false]]);
  assert.ok(here.body.harnesses[0].models.some((m) => m.id === '')); // DEFAULT_MODELS, not the CLI's
  await get(`${urls.laptop}/api/hosts/laptop/harnesses`);
  assert.equal(lap.calls.filter((c) => c[0] === 'harnesses').length, 1);
  const there = await get(`${urls.laptop}/api/hosts/workstation/harnesses`);
  assert.deepEqual([there.body.host, there.body.harnesses[1].installed], ['workstation', true]);
  assert.equal(remote.calls.filter((c) => c[0] === 'harnesses').length, 1);
});

test('usage: a CLI failure is a 502 with its reason', async () => {
  const host = fakeHost('broken', []);
  const config = normalizeConfig({ self: 'broken' }, { env: {}, home: '/home/tester' });
  const api = createApi({ config, ...host, warmFleet: false });
  await assert.rejects(api({ method: 'GET', headers: {} }, new URL('http://x/api/hosts/broken/usage')), (e) => e.status === 502 && /no Claude Code login/.test(e.message));
});

test('fleet CLI usage runs `fleet --local usage --json [--refresh]` and surfaces its error', async () => {
  const calls = [];
  let fail = false;
  const run = async (bin, args) => {
    calls.push(args);
    if (fail) throw Object.assign(new Error('exit 1'), { code: 1, stderr: 'Error: no Claude Code login found (run `claude` and /login)\n' });
    return { stdout: JSON.stringify({ limits: [], stale: false }), stderr: '' };
  };
  const cli = createFleetCli({ run, bin: '/x/fleet' });
  assert.deepEqual(await cli.usage(), { limits: [], stale: false });
  await cli.usage({ refresh: true });
  assert.deepEqual(calls, [['--local', 'usage', '--json'], ['--local', 'usage', '--json', '--refresh']]);
  fail = true;
  await assert.rejects(cli.usage(), /^FleetCliError: no Claude Code login found/);
});

test('a question only on screen (not yet in the transcript) shows in messages and is answered tab by tab', async (t) => {
  const id = 'cccccccc-0000-0000-0000-000000000004';
  const host = fakeHost('solo', [{ session_id: id, name: 'q', status: 'waiting', backend: 'tmux', handle: '%4', updated_at: 4 }]);
  host.transcripts = { messages: async () => ({ messages: [{ role: 'assistant', kind: 'assistant', text: 'Need a pick.' }], total: 1, truncated: false }) };
  const tab = (q, cursor = 1) =>
    `←  ☐ A  ☐ B  ✔ Submit  →\n\n${q}\n\n${cursor === 1 ? '❯' : ' '} 1. Yes\n${cursor === 2 ? '❯' : ' '} 2. No\n  3. Type something.\n${'─'.repeat(20)}\n  4. Chat about this\n\nEnter to select · Esc to cancel`;
  let screen = tab('First?');
  host.backend.peek = async () => screen;
  host.backend.type = async (s, text) => void host.calls.push(['type', s.session_id, text]);
  const config = normalizeConfig({ self: 'solo' }, { env: {}, home: '/home/tester' });
  const api = createApi({ config, ...host, warmFleet: false, sleep: async () => {} });
  const server = createHttpServer({ handleApi: api, uiDir: os.tmpdir() });
  const base = await listen(server);
  t.after(() => server.close());
  const pending = async () => (await (await fetch(`${base}/api/hosts/solo/sessions/${id}/messages`)).json()).messages.at(-1);
  const call = async (body) => (await post(`${base}/api/hosts/solo/sessions/${id}/answer`, body)).status;
  const typed = () => host.calls.filter((c) => c[0] === 'keys' || c[0] === 'type').map((c) => c[2]);

  const first = await pending();
  assert.equal(first.kind, 'question');
  assert.match(first.id, /^screen:/);
  assert.equal(first.questions[0].question, 'First?');
  assert.deepEqual(first.questions[0].options.map((o) => o.label), ['Yes', 'No']);

  screen = tab('First?', 2);
  assert.equal(await call({ toolUseId: first.id, answers: [{ options: [0] }] }), 409, 'moved in the terminal');
  screen = tab('First?');
  assert.equal(await call({ toolUseId: first.id, answers: [{ options: [1] }] }), 200);
  assert.deepEqual(typed(), ['Down', 'Enter']);

  screen = tab('Second?');
  const second = await pending();
  assert.notEqual(second.id, first.id);
  assert.equal(await call({ toolUseId: first.id, answers: [{ options: [0] }] }), 409, 'the first tab is gone');

  screen = '⏺ Done.';
  assert.equal((await pending()).kind, 'assistant', 'no prompt on screen, no card');
});

test('answer types the keys for the pending question, only when it is safe to', async (t) => {
  const id = 'cccccccc-0000-0000-0000-000000000003';
  const host = fakeHost('solo', [{ session_id: id, name: 'q', status: 'waiting', backend: 'tmux', handle: '%3', updated_at: 3 }]);
  const questions = [{ question: 'Merge it?', header: 'Merge', multiSelect: false, options: [{ label: 'Yes', description: '' }, { label: 'No', description: '' }] }];
  let answered = null;
  host.transcripts = { messages: async () => ({ messages: [{ role: 'assistant', kind: 'question', id: 'tq1', questions, text: '', ...answered }], total: 1, truncated: false }) };
  let screen = 'Merge it?\n❯ 1. Yes\n  2. No\nEnter to select · ↑/↓ to navigate';
  host.backend.peek = async () => screen;
  host.backend.type = async (s, text) => void host.calls.push(['type', s.session_id, text]);
  const config = normalizeConfig({ self: 'solo' }, { env: {}, home: '/home/tester' });
  const api = createApi({ config, ...host, warmFleet: false, sleep: async () => {} });
  const server = createHttpServer({ handleApi: api, uiDir: os.tmpdir() });
  const base = await listen(server);
  t.after(() => server.close());
  const call = async (body) => (await post(`${base}/api/hosts/solo/sessions/${id}/answer`, body)).status;

  assert.equal(await call({ toolUseId: 'nope', answers: [{ options: [1] }] }), 404);
  assert.equal(await call({ toolUseId: 'tq1', answers: [{ options: [0, 1] }] }), 400);
  screen = 'Merge it?\n  1. Yes\n❯ 2. No\nEnter to select';
  assert.equal(await call({ toolUseId: 'tq1', answers: [{ options: [1] }] }), 409, 'moved in the terminal');
  assert.equal(host.calls.filter((c) => c[0] === 'keys' || c[0] === 'type').length, 0, 'nothing typed yet');
  screen = 'Merge it?\n❯ 1. Yes\n  2. No\n  3. Type something else\n↑/↓ to navigate · enter to select · esc to cancel';
  assert.equal(await call({ toolUseId: 'tq1', answers: [{ text: 'later' }] }), 200);
  assert.deepEqual(
    host.calls.filter((c) => c[0] === 'keys' || c[0] === 'type').map((c) => c[2]),
    ['Down', 'Down', 'later', 'Enter'],
  );
  answered = { answers: ['later'] };
  assert.equal(await call({ toolUseId: 'tq1', answers: [{ options: [0] }] }), 409, 'already answered');
});

test('architecture talk: routes run on the map\'s host, proxied from a peer (long poll included)', async (t) => {
  const calls = [];
  let events = [];
  const archTalks = {
    agents: () => [{ id: 'claude', label: 'Claude', available: true, model: 'sonnet' }],
    list: () => [],
    start: async (o) => (calls.push(['start', o]), { id: 't-000000000001', status: 'starting' }),
    events: async (sid, o) => (calls.push(['events', sid, o]), { events, session: { id: sid, status: 'ready' } }),
    send: (sid, o) => (calls.push(['send', sid, o.text]), { ok: true, context: '[map: x]' }),
    view: (sid) => (calls.push(['view', sid]), { ok: true }),
    ack: (sid, o) => (calls.push(['ack', sid, o.cmd]), { ok: true }),
    interrupt: (sid) => (calls.push(['interrupt', sid]), { ok: true }),
    close: (sid) => (calls.push(['close', sid]), { ok: true }),
  };
  const { urls } = await startPair(t, { deps: { workstation: { archTalks } } });
  const base = `${urls.laptop}/api/hosts/workstation/architectures/shop/talk`;
  const info = await get(base);
  assert.equal(info.status, 200);
  assert.equal(info.body.host, 'workstation');
  assert.equal(info.body.agents[0].id, 'claude');
  const started = await post(base, { agent: 'claude', kind: 'map' });
  assert.equal(started.status, 200);
  assert.deepEqual(calls[0], ['start', { archId: 'shop', kind: 'map', prs: [], agent: 'claude', model: null }]);
  events = [{ seq: 1, type: 'delta', turn: 1, text: 'hi' }];
  const ev = await get(`${base}/t-000000000001/events?after=0&wait=99999`);
  assert.equal(ev.body.events[0].text, 'hi');
  assert.deepEqual(calls[1], ['events', 't-000000000001', { after: 0, waitMs: 25000 }]);
  assert.equal((await post(`${base}/t-000000000001/send`, { text: 'what is this?', view: null })).body.ok, true);
  assert.equal((await post(`${base}/t-000000000001/ack`, { cmd: 3 })).status, 200);
  assert.equal((await post(`${base}/t-000000000001/close`, {})).status, 200);
  assert.deepEqual(calls.slice(2).map((c) => c[0]), ['send', 'ack', 'close']);
  // a malformed session id is no route; the laptop has no archTalks of its own
  assert.equal((await get(`${base}/nope/events`)).status, 404);
  assert.equal((await get(`${urls.laptop}/api/hosts/laptop/architectures/shop/talk`)).status, 501);
});

test('dormant messages: a closed or dormant session reads its transcript without resuming it', async () => {
  const host = fakeHost('solo', []);
  const config = normalizeConfig({ self: 'solo' }, { env: {}, home: '/home/tester' });
  const seen = [];
  const transcripts = {
    messages: async (s, limit) => (seen.push({ s, limit }), s.session_id === 'no-file' ? null : { messages: [{ role: 'user', text: 'hi' }], total: 1, truncated: false, updatedAt: 5 }),
  };
  const dormant = {
    list: async () => ({
      dormant: [{ kind: 'tmux', target: 'old', name: 'old', since: '2026-01-01T00:00:00Z', sessions: [{ sessionId: 'aaa', name: 'n', title: 'Old work', cwd: '/w' }] }],
      closed: [{ kind: 'claude', target: 'bbb', name: 'b', closedAt: '2026-01-02T00:00:00Z', sessions: [{ sessionId: 'bbb', name: 'b', title: 'Closed work', cwd: '/c' }, { sessionId: 'no-file', cwd: '/c' }] }],
    }),
    restore: async () => assert.fail('a peek never restores'),
    forget: async () => assert.fail('a peek never forgets'),
  };
  const api = createApi({ config, ...host, dormant, transcripts, warmFleet: false });
  const get = (q) => api({ method: 'GET', headers: {} }, new URL(`http://x/api/hosts/solo/dormant/messages?local=1&${q}`)).catch((e) => e);

  const d = await get('session=aaa');
  assert.equal(d.status, 200);
  assert.equal(d.body.state, 'dormant');
  assert.equal(d.body.title, 'Old work');
  assert.deepEqual(d.body.messages, [{ role: 'user', text: 'hi' }]);
  assert.deepEqual(seen[0], { s: { session_id: 'aaa', cwd: '/w', harness: 'claude', transcript: null }, limit: 60 });
  const c = await get('session=bbb&limit=200');
  assert.equal(c.body.state, 'closed');
  assert.equal(c.body.since, '2026-01-02T00:00:00Z');
  assert.equal(seen[1].limit, 200);
  assert.equal((await get('session=zzz')).status, 404, 'only sessions the snapshot lists');
  assert.equal((await get('session=no-file')).status, 404);
  assert.equal((await get('')).status, 400);
  const post = await api({ method: 'POST', headers: {} }, new URL('http://x/api/hosts/solo/dormant/messages?local=1&session=aaa')).catch((e) => e);
  assert.equal(post.status, 405);
});

test('kill / sleep record why: Close is `closed` unless the caller says `auto`; Pause is `paused`; a bad reason is a 400', async (t) => {
  const { urls, lap } = await startPair(t);
  await post(`${urls.laptop}/api/hosts/laptop/sessions/aaaaaaaa/kill`, {});
  const id = 'aaaaaaaa-0000-0000-0000-000000000001';
  assert.deepEqual(lap.calls.slice(-2), [['closeReason', id, 'closed', null], ['kill', id]]);
  await post(`${urls.laptop}/api/hosts/laptop/sessions/aaaaaaaa/kill`, { reason: 'auto', note: 'PR #12\nmerged' });
  assert.deepEqual(lap.calls.slice(-2), [['closeReason', id, 'auto', 'PR #12 merged'], ['kill', id]]);
  assert.equal((await post(`${urls.laptop}/api/hosts/laptop/sessions/aaaaaaaa/kill`, { reason: 'paused' })).status, 400);
  await post(`${urls.laptop}/api/hosts/laptop/sessions/aaaaaaaa/sleep`, {});
  assert.deepEqual(lap.calls.at(-1), ['sleep', id, 'paused', null]);
  await post(`${urls.laptop}/api/hosts/laptop/sessions/aaaaaaaa/sleep`, { reason: 'asleep', note: 'Slack: a mention wakes it' });
  assert.deepEqual(lap.calls.at(-1), ['sleep', id, 'asleep', 'Slack: a mention wakes it']);
  assert.equal((await post(`${urls.laptop}/api/hosts/laptop/sessions/aaaaaaaa/sleep`, { reason: 'closed' })).status, 400);
});

test('meetings: a recording on one server links a session on its peer and reaches its queue', async (t) => {
  const { createMemos } = await import('../lib/memos.mjs');
  const { createMeetings } = await import('../lib/meetings.mjs');
  const { createPromptQueue } = await import('../lib/queue.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-api-meetings-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const transcriber = { enabled: async () => true, transcribeAudio: async (audio) => ({ text: `said ${audio.toString()}` }) };
  const memos = createMemos({ dir: path.join(root, 'memos'), audioDir: path.join(root, 'audio'), transcriber });
  const meetings = createMeetings({ store: memos.store });
  memos.setMeetings(meetings);
  const queue = createPromptQueue({ file: path.join(root, 'queue.json'), listSessions: async () => [], send: async () => {} });
  const { urls } = await startPair(t, { deps: { laptop: { memos, meetings, transcriber }, workstation: { queue } } });

  const rec = '20261207-140000-ab12';
  const sid = 'bbbbbbbb-0000-0000-0000-000000000002';
  const put = await fetch(`${urls.laptop}/api/memos/recordings/${rec}/segments/0?at=${Date.UTC(2026, 11, 7, 13)}`, { method: 'PUT', headers: { 'content-type': 'audio/webm' }, body: 'seg0' });
  assert.equal(put.status, 200);
  const link = await fetch(`${urls.laptop}/api/memos/recordings/${rec}/session`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ host: 'workstation', id: sid }) });
  assert.deepEqual(await link.json(), { rec, session: { host: 'workstation', id: sid }, sent: 1 });
  let q = await get(`${urls.workstation}/api/hosts/workstation/sessions/${sid}/queue`);
  assert.equal(q.body.items.length, 2);
  assert.match(q.body.items[0].text, /· start\]/);
  assert.match(q.body.items[1].text, /said seg0$/);

  const ask = await post(`${urls.laptop}/api/memos/recordings/${rec}/ask`, { segment: 0, text: 'koliko?' });
  assert.deepEqual(ask.body, { queued: true });
  for (let i = 0; i < 50 && !q.body.items.some((it) => it.text.includes('· ask]\n')); i++) {
    await new Promise((r) => setTimeout(r, 20));
    q = await get(`${urls.workstation}/api/hosts/workstation/sessions/${sid}/queue`);
  }
  assert.match(q.body.items[0].text, /· start\]/);
  assert.match(q.body.items[1].text, /^\[Fleet meeting 20261207-140000-ab12 · ask\]\n.*said seg0\nQuestion: koliko\?$/);
  assert.equal(q.body.items.length, 2);

  const live = await get(`${urls.laptop}/api/memos/recordings/${rec}`);
  assert.equal(live.body.segments[0].text, 'said seg0');
  const unknown = await fetch(`${urls.laptop}/api/memos/recordings/${rec}/session`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ host: 'workstation', id: 'nope' }) });
  assert.equal(unknown.status, 404);
});
