// Smart grouping: the scheduler (lib/grouping.mjs), /api/groups served by the grouping host
// and proxied from peers, the config keys, and `run`'s stdin. The `fleet` CLI is faked.
import test from 'node:test';
import assert from 'node:assert/strict';

import { createApi, groupEditOp } from '../lib/api.mjs';
import { createHttpServer } from '../lib/app.mjs';
import { createFleet } from '../lib/fleet.mjs';
import { createFleetCli } from '../lib/fleet-cli.mjs';
import { normalizeConfig } from '../lib/config.mjs';
import { featureOn } from '../lib/features.mjs';
import { LANES_OFF, createGrouper, liveKeys, memberKeys, withPrHints } from '../lib/grouping.mjs';
import { DEFAULT_LANES, checkLanes, readLanes } from '../lib/lanes.mjs';
import { run } from '../lib/run.mjs';

const HOME = '/home/tester';

function report(groups, lastRun = { mode: 'incremental', ok: true, modelCalls: 1, classified: 2 }) {
  return { version: 1, applied: true, updatedAt: 42, lastRun, groups, ungrouped: [], hosts: {} };
}

const BOARD = { id: 'g-1', label: 'Fleet Board', description: 'Kanban', source: 'llm', members: [{ host: 'laptop', id: 'a1', name: 'board' }] };

function fakeCli({ fail = false } = {}) {
  const calls = [];
  return {
    calls,
    groupCached: async () => (calls.push(['cached']), report([BOARD], { mode: 'noop', ok: true, modelCalls: 0, classified: 0 })),
    groupEdit: async (op) => {
      calls.push(['edit', op]);
      if (op.to === 'g-gone') throw Object.assign(new Error('no group g-gone'), { refused: true });
      return report([{ ...BOARD, label: op.label ?? BOARD.label }]);
    },
    groupRun: async ({ fleet, refresh }) => {
      calls.push(['run', fleet, refresh]);
      if (fail) throw new Error('fleet group timed out after 300s');
      return report([BOARD, { id: 'g-2', label: 'Team Reviews', description: null, source: 'llm', members: [{ host: 'workstation', id: 'b1' }] }]);
    },
  };
}

const FLEET = {
  self: 'laptop',
  hosts: [
    { name: 'laptop', ok: true, sessions: [{ host: 'laptop', session_id: 'a1' }] },
    { name: 'workstation', ok: true, sessions: [{ host: 'workstation', session_id: 'b1' }] },
    { name: 'down', ok: false, sessions: [{ host: 'down', session_id: 'z' }] },
  ],
};

test('liveKeys / memberKeys', () => {
  assert.deepEqual([...liveKeys(FLEET)], ['laptop/a1', 'workstation/b1']);
  assert.deepEqual([...memberKeys(report([BOARD]))], ['laptop/a1']);
});

test('grouper: stored groups first, a run feeds the fleet to the CLI and reports lastRun', async () => {
  const cli = fakeCli();
  let t = 1000;
  const g = createGrouper({ cli, getFleet: async () => FLEET, self: 'laptop', now: () => t, intervalMs: 600000 });
  await g.loadCached();
  let r = g.response();
  assert.equal(r.enabled, true);
  assert.equal(r.host, 'laptop');
  assert.equal(r.intervalMinutes, 10);
  assert.equal(r.groups.length, 1);
  assert.deepEqual(r.groups[0].members, [{ host: 'laptop', id: 'a1' }], 'members reduced to host/id');
  assert.equal(r.lastRun.reason, 'stored');

  const a = g.runOnce('manual');
  const b = g.runOnce('manual');
  assert.equal(a, b, 'concurrent runs are de-duplicated');
  t = 1500;
  r = await a;
  assert.equal(cli.calls.filter((c) => c[0] === 'run').length, 1);
  assert.equal(cli.calls.at(-1)[1], FLEET);
  assert.equal(r.groups.length, 2);
  assert.equal(r.running, false);
  assert.equal(r.updatedAt, 42);
  assert.deepEqual(
    { ...r.lastRun },
    { at: 1000, ms: 500, ok: true, reason: 'manual', mode: 'incremental', modelCalls: 1, classified: 2, laned: 0 },
  );
});

test('grouper: a failing run keeps the last groups and reports the error', async () => {
  const g = createGrouper({ cli: fakeCli({ fail: true }), getFleet: async () => FLEET });
  await g.loadCached();
  const r = await g.runOnce('scheduled');
  assert.equal(r.lastRun.ok, false);
  assert.match(r.lastRun.error, /timed out/);
  assert.equal(r.groups.length, 1, 'stored groups survive');
});

test('grouper: the change check runs early only for unknown live sessions, never discovers', async () => {
  const cli = fakeCli();
  let t = 0;
  let peek = null;
  let built = 0;
  const g = createGrouper({
    cli,
    getFleet: async () => (built++, FLEET),
    peekFleet: () => peek,
    now: () => t,
    minGapMs: 1000,
  });
  await g.loadCached();
  assert.equal(await g.checkChanges(), false, 'no snapshot → nothing');
  peek = { hosts: [{ name: 'laptop', ok: true, sessions: [{ host: 'laptop', session_id: 'a1' }] }] };
  assert.equal(await g.checkChanges(), false, 'every live session is known');
  assert.equal(built, 0);
  peek = FLEET; // workstation/b1 is new
  assert.equal(await g.checkChanges(), true);
  assert.equal(cli.calls.at(-1)[0], 'run');
  assert.equal(g.lastRun.reason, 'changes');
  peek = { hosts: [{ name: 'laptop', ok: true, sessions: [{ host: 'laptop', session_id: 'new' }] }] };
  t = 500;
  assert.equal(await g.checkChanges(), false, 'within the minimum gap');
  t = 5000;
  assert.equal(await g.checkChanges(), true);
});

test('fleet-cli groupRun pipes the fleet on stdin and parses the report', async () => {
  const seen = [];
  const cli = createFleetCli({
    run: async (bin, args, opts) => (seen.push({ args, opts }), { stdout: JSON.stringify(report([BOARD])), stderr: '' }),
  });
  const r = await cli.groupRun({ fleet: FLEET, refresh: true });
  assert.equal(r.groups[0].id, 'g-1');
  assert.deepEqual(seen[0].args, ['group', '--input', '-', '--apply', '--json', '--refresh']);
  assert.deepEqual(JSON.parse(seen[0].opts.input), FLEET);
  const bad = createFleetCli({ run: async () => ({ stdout: 'nope', stderr: '' }) });
  await assert.rejects(bad.groupRun({ fleet: FLEET }), /non-JSON/);
  const cached = createFleetCli({ run: async (b, args) => (seen.push({ args }), { stdout: '{"groups":[]}', stderr: '' }) });
  await cached.groupCached();
  assert.deepEqual(seen.at(-1).args, ['group', '--cached', '--json']);
});

test('run() writes opts.input to the child stdin', async () => {
  const { stdout } = await run(process.execPath, ['-e', 'process.stdin.pipe(process.stdout)'], { input: 'hello' });
  assert.equal(stdout, 'hello');
});

test('config: web.grouping is opt-in, grouping.host makes one host authoritative', () => {
  const n = (raw, env = {}) => normalizeConfig(raw, { env, home: HOME }).grouping;
  assert.deepEqual(n({}), { enabled: false, intervalMinutes: 10, host: null });
  assert.deepEqual(n({ self: 'laptop', web: { grouping: { enabled: true, intervalMinutes: 3 } } }), {
    enabled: true,
    intervalMinutes: 3,
    host: null,
  });
  assert.equal(n({ self: 'laptop', web: { grouping: { enabled: true } }, grouping: { host: 'laptop' } }).enabled, true);
  // Enabled here but another host is the grouping host: this one stays off.
  assert.equal(n({ self: 'laptop', web: { grouping: { enabled: true } }, grouping: { host: 'workstation' } }).enabled, false);
  assert.equal(n({ self: 'laptop' }, { FLEET_WEB_GROUPING: '1' }).enabled, true);
  assert.throws(() => n({ web: { grouping: { enabled: 'yes' } } }), /grouping.enabled/);
  assert.throws(() => n({ web: { grouping: { intervalMinutes: 0 } } }), /intervalMinutes/);
  assert.throws(() => n({ grouping: { host: '' } }), /grouping.host/);
});

// --- over HTTP: laptop runs grouping, workstation proxies to it -------------------------

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));
}

async function startPair(t, { workstationGrouping = {}, laptopFile = {}, features = {} } = {}) {
  const hosts = {
    laptop: [{ session_id: 'a1', name: 'board', status: 'idle', backend: 'tmux' }],
    workstation: [{ session_id: 'b1', name: 'review', status: 'idle', backend: 'tmux' }],
  };
  const servers = {};
  const urls = {};
  const handles = {};
  for (const name of Object.keys(hosts)) {
    servers[name] = createHttpServer({ handleApi: (req, url) => handles[name](req, url), uiDir: null });
    urls[name] = await listen(servers[name]);
    t.after(() => servers[name].close());
  }
  const groupCli = fakeCli();
  // The laptop's config file as written: `fleet config set` (faked) writes a dotted key into it.
  const file = structuredClone(laptopFile);
  const configCli = {
    sets: [],
    configSet: async ({ key, value }) => {
      configCli.sets.push([key, value]);
      const parts = key.split('.');
      let o = file;
      for (const p of parts.slice(0, -1)) o = o[p] ??= {};
      o[parts.at(-1)] = value;
    },
  };
  for (const name of Object.keys(hosts)) {
    const raw = {
      self: name,
      hosts: { laptop: { web: urls.laptop }, workstation: { web: urls.workstation } },
      web: { ...(name === 'laptop' ? { grouping: { enabled: true } } : {}), ...(features[name] ? { features: features[name] } : {}) },
      ...(name === 'workstation' ? { grouping: workstationGrouping } : {}),
    };
    const config = normalizeConfig(raw, { env: {}, home: HOME });
    const cli = createFleetCli({ run: async () => ({ stdout: JSON.stringify(hosts[name]), stderr: '' }) });
    const fleet = createFleet({ cli, self: name });
    let api = null;
    const grouper = config.grouping.enabled
      ? createGrouper({ cli: groupCli, getFleet: () => api.buildFleet(), peekFleet: () => api.peekFleet(), self: name, lanes: featureOn(config.features, 'lanes') })
      : null;
    const own = name === 'laptop' ? { cli: configCli, readConfigFile: () => file } : {};
    api = createApi({ config, fleet, backend: {}, transcripts: {}, spawner: {}, grouper, warmFleet: false, ...own });
    t.after(() => api.stop());
    handles[name] = api;
  }
  return { urls, groupCli, configCli, file };
}

async function get(url) {
  const res = await fetch(url);
  return { status: res.status, body: await res.json() };
}
async function put(url, body) {
  const res = await fetch(url, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
}
async function post(url, body) {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
}

test('/api/groups: served by the grouping host, proxied by grouping.host, runs over the merged fleet', async (t) => {
  const { urls, groupCli } = await startPair(t, { workstationGrouping: { host: 'laptop' } });
  const empty = await get(`${urls.laptop}/api/groups`);
  assert.equal(empty.status, 200);
  assert.equal(empty.body.enabled, true);
  assert.deepEqual(empty.body.groups, []);

  const ran = await post(`${urls.workstation}/api/groups/run`, {});
  assert.equal(ran.status, 200);
  assert.equal(ran.body.host, 'laptop');
  assert.equal(ran.body.lastRun.reason, 'manual');
  const fed = groupCli.calls.at(-1)[1];
  assert.deepEqual(
    fed.hosts.map((h) => [h.name, h.sessions.map((s) => s.session_id)]),
    [
      ['laptop', ['a1']],
      ['workstation', ['b1']],
    ],
    'the CLI gets every host, fetched over HTTP',
  );

  const viaPeer = await get(`${urls.workstation}/api/groups`);
  assert.equal(viaPeer.status, 200);
  assert.equal(viaPeer.body.host, 'laptop');
  assert.deepEqual(viaPeer.body.groups.map((g) => g.label), ['Fleet Board', 'Team Reviews']);

  const h = await get(`${urls.laptop}/api/health`);
  assert.equal(h.body.grouping.enabled, true);
  assert.equal(h.body.grouping.lastRun.reason, 'manual');
  assert.equal((await get(`${urls.laptop}/api/groups/run`)).status, 405);
  assert.equal((await post(`${urls.laptop}/api/groups`, {})).status, 405);
});

test('/api/groups: without grouping.host a peer finds the grouping host itself', async (t) => {
  const { urls } = await startPair(t);
  const r = await get(`${urls.workstation}/api/groups`);
  assert.equal(r.body.enabled, true);
  assert.equal(r.body.host, 'laptop');
});

test('/api/groups: nobody runs grouping → disabled response and 501 on run', async () => {
  const config = normalizeConfig({ self: 'solo' }, { env: {}, home: HOME });
  const cli = createFleetCli({ run: async () => ({ stdout: '[]', stderr: '' }) });
  const api = createApi({ config, fleet: createFleet({ cli, self: 'solo' }), backend: {}, transcripts: {}, spawner: {}, warmFleet: false });
  const r = await api({ method: 'GET', headers: {} }, new URL('http://x/api/groups'));
  assert.equal(r.status, 200);
  assert.equal(r.body.enabled, false);
  assert.deepEqual(r.body.groups, []);
  const req = Object.assign(new (await import('node:stream')).PassThrough(), { method: 'POST', headers: {} });
  req.end('{}');
  await assert.rejects(api(req, new URL('http://x/api/groups/run')), (err) => err.status === 501);
});

test('grouper: an edit waits for a running pass and a pass waits for an edit', async () => {
  const order = [];
  let release;
  const gate = new Promise((r) => (release = r));
  const cli = {
    groupCached: async () => report([BOARD]),
    groupRun: async () => (order.push('run:start'), await gate, order.push('run:end'), report([BOARD])),
    groupEdit: async (op) => (order.push(`edit:${op.label}`), report([{ ...BOARD, label: op.label }])),
  };
  const g = createGrouper({ cli, getFleet: async () => FLEET });
  const run = g.runOnce('manual');
  await new Promise((r) => setImmediate(r));
  const edit = g.edit({ op: 'rename', id: 'g-1', label: 'Renamed' });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(order, ['run:start'], 'the edit waits');
  release();
  await run;
  const r = await edit;
  assert.deepEqual(order, ['run:start', 'run:end', 'edit:Renamed']);
  assert.equal(r.groups[0].label, 'Renamed');
});

test('fleet-cli groupEdit: flags as --k=v, the CLI error surfaces as refused', async () => {
  const seen = [];
  const cli = createFleetCli({ run: async (b, args) => (seen.push(args), { stdout: JSON.stringify(report([BOARD])), stderr: '' }) });
  await cli.groupEdit({ op: 'rename', id: 'g-1', label: '-dash' });
  await cli.groupEdit({ op: 'move', host: 'laptop', session: 'a1', to: 'g-2' });
  await cli.groupEdit({ op: 'move', host: 'laptop', session: 'a1', label: 'New One' });
  await cli.groupEdit({ op: 'create', label: 'Spikes' });
  await cli.groupEdit({ op: 'delete', id: 'g-3' });
  await cli.groupEdit({ op: 'lane', host: 'laptop', session: 'a1', lane: 'review' });
  await cli.groupEdit({ op: 'lane', host: 'laptop', session: 'a1', lane: null });
  assert.deepEqual(seen, [
    ['group', '--rename=g-1', '--label=-dash', '--json'],
    ['group', '--move=laptop/a1', '--to=g-2', '--json'],
    ['group', '--move=laptop/a1', '--label=New One', '--json'],
    ['group', '--create', '--label=Spikes', '--json'],
    ['group', '--delete=g-3', '--json'],
    ['group', '--lane=laptop/a1', '--to=review', '--json'],
    ['group', '--lane=laptop/a1', '--auto', '--json'],
  ]);
  const failing = createFleetCli({
    run: async () => {
      throw Object.assign(new Error('Command failed'), { code: 1, stderr: 'warning: grouping.lanes[0]: a lane must be an object\nError: no group g-9\n' });
    },
  });
  await assert.rejects(failing.groupEdit({ op: 'move', host: 'laptop', session: 'a1', to: 'g-9' }), (e) => e.refused && e.message === 'no group g-9');
});

test('groupEditOp validates the body', () => {
  assert.deepEqual(groupEditOp({ op: 'rename', id: 'g-1', label: '  X  ' }), { op: 'rename', id: 'g-1', label: 'X' });
  assert.deepEqual(groupEditOp({ op: 'move', host: 'laptop', session: 'a1', to: 'repo-app' }), { op: 'move', host: 'laptop', session: 'a1', to: 'repo-app' });
  assert.deepEqual(groupEditOp({ op: 'move', host: 'laptop', session: '123', label: 'New' }), { op: 'move', host: 'laptop', session: '123', label: 'New' });
  assert.deepEqual(groupEditOp({ op: 'create', label: ' Spikes ', id: 'ignored' }), { op: 'create', label: 'Spikes' });
  assert.deepEqual(groupEditOp({ op: 'delete', id: 'g-3' }), { op: 'delete', id: 'g-3' });
  assert.deepEqual(groupEditOp({ op: 'lane', host: 'laptop', session: 'a1', lane: 'review' }), { op: 'lane', host: 'laptop', session: 'a1', lane: 'review' });
  assert.deepEqual(groupEditOp({ op: 'lane', host: 'laptop', session: 'a1', lane: null }), { op: 'lane', host: 'laptop', session: 'a1', lane: null });
  for (const bad of [
    null,
    { op: 'nuke' },
    { op: 'rename', id: 'g-1', label: '   ' },
    { op: 'rename', id: 'g 1', label: 'X' },
    { op: 'move', host: 'a/b', session: 'a1', to: 'g-1' },
    { op: 'move', host: 'laptop', session: '../x', to: 'g-1' },
    { op: 'move', host: 'laptop', session: 'a1' },
    { op: 'create' },
    { op: 'delete', id: '' },
    { op: 'lane', host: 'laptop', session: 'a1' },
    { op: 'lane', host: 'laptop', session: 'a1', lane: 'Review!' },
  ]) {
    assert.throws(() => groupEditOp(bad), (e) => e.status === 400, JSON.stringify(bad));
  }
});

test('/api/groups/edit: applied on the grouping host, proxied from a peer, refusals are 409', async (t) => {
  const { urls, groupCli } = await startPair(t, { workstationGrouping: { host: 'laptop' } });
  const r = await post(`${urls.workstation}/api/groups/edit`, { op: 'rename', id: 'g-1', label: 'Board UI' });
  assert.equal(r.status, 200);
  assert.equal(r.body.groups[0].label, 'Board UI');
  assert.deepEqual(groupCli.calls.at(-1), ['edit', { op: 'rename', id: 'g-1', label: 'Board UI' }]);
  const refused = await post(`${urls.laptop}/api/groups/edit`, { op: 'move', host: 'laptop', session: 'a1', to: 'g-gone' });
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /no group g-gone/);
  assert.equal((await post(`${urls.laptop}/api/groups/edit`, { op: 'rename', id: 'g-1' })).status, 400);
  assert.equal((await get(`${urls.laptop}/api/groups/edit`)).status, 405);
});

test('grouper: a member\'s `dormant: true` passes through to /api/groups (only when true)', async () => {
  const members = [{ host: 'laptop', id: 'a1', dormant: true }, { host: 'laptop', id: 'a2', dormant: false }, { host: 'laptop', id: 'a3' }];
  const cli = { ...fakeCli(), groupCached: async () => report([{ ...BOARD, members }]) };
  const g = createGrouper({ cli, getFleet: async () => FLEET, self: 'laptop', intervalMs: 600000 });
  await g.loadCached();
  assert.deepEqual(g.response().groups[0].members, [{ host: 'laptop', id: 'a1', dormant: true }, { host: 'laptop', id: 'a2' }, { host: 'laptop', id: 'a3' }]);
});

test('withPrHints: sessions in a linked worktree of a PR carry its author, and whether it is mine', () => {
  const prs = {
    user: 'Me',
    prs: [
      { owner: 'acme', repo: 'app', number: 12, author: 'alice', headBranch: 'fix-login' },
      { owner: 'acme', repo: 'app', number: 13, author: 'me', headBranch: 'feat-x' },
      { owner: 'acme', repo: 'fork', number: 7, author: 'bob', headBranch: 'main' },
    ],
  };
  const s = (id, git) => ({ host: 'laptop', session_id: id, git });
  const fleet = {
    hosts: [
      {
        name: 'laptop',
        ok: true,
        sessions: [
          s('a', { branch: 'fix-login', linked: true, repo: 'Acme/App' }),
          s('b', { branch: 'feat-x', linked: true, repo: 'acme/app' }),
          s('c', { branch: 'fix-login', linked: false, repo: 'acme/app' }),
          s('d', { branch: 'pr-7', linked: true, repo: 'acme/fork' }),
          s('e', null),
        ],
      },
    ],
  };
  const out = withPrHints(fleet, prs).hosts[0].sessions.map((x) => x.pr ?? null);
  assert.deepEqual(out, [
    { pr: 'acme/app#12', author: 'alice', mine: false },
    { pr: 'acme/app#13', author: 'me', mine: true },
    null,
    { pr: 'acme/fork#7', author: 'bob', mine: false },
    null,
  ]);
  assert.equal(withPrHints(fleet, null), fleet, 'no PR list: the body as it was');
});

test('grouper: lanes are served, the PR list feeds the run, unpinning runs a pass', async () => {
  const LANES = [
    { id: 'mine', label: 'My work', description: 'x', default: true, members: [{ host: 'laptop', id: 'a1', source: 'manual', name: 'dropped' }] },
    { id: 'review', label: 'Reviewing', description: null, default: false, members: [] },
  ];
  const cli = fakeCli();
  cli.groupRun = async ({ fleet }) => (cli.calls.push(['run', fleet]), { ...report([BOARD]), lanes: LANES });
  cli.groupEdit = async (op) => (cli.calls.push(['edit', op]), { ...report([BOARD]), lanes: LANES });
  const fleet = { hosts: [{ name: 'laptop', ok: true, sessions: [{ host: 'laptop', session_id: 'a1', git: { branch: 'b', linked: true, repo: 'acme/app' } }] }] };
  const prs = { user: 'me', prs: [{ owner: 'acme', repo: 'app', number: 1, author: 'alice', headBranch: 'b' }] };
  const g = createGrouper({ cli, getFleet: async () => fleet, getPrs: async () => prs });
  const r = await g.runOnce('manual');
  assert.deepEqual(r.lanes[0], { id: 'mine', label: 'My work', description: 'x', default: true, members: [{ host: 'laptop', id: 'a1', source: 'manual' }] });
  assert.deepEqual(cli.calls[0][1].hosts[0].sessions[0].pr, { pr: 'acme/app#1', author: 'alice', mine: false });

  // A failing PR list is not a failing pass.
  const g2 = createGrouper({ cli, getFleet: async () => fleet, getPrs: async () => { throw new Error('gh down'); } });
  assert.equal((await g2.runOnce('manual')).lastRun.ok, true);

  cli.calls.length = 0;
  await g.edit({ op: 'lane', host: 'laptop', session: 'a1', lane: 'review' });
  await new Promise((res) => setImmediate(res));
  assert.deepEqual(cli.calls.map((c) => c[0]), ['edit'], 'pinning needs no pass');
  await g.edit({ op: 'lane', host: 'laptop', session: 'a1', lane: null });
  for (let i = 0; i < 5; i++) await new Promise((res) => setImmediate(res));
  assert.deepEqual(cli.calls.map((c) => c[0]), ['edit', 'edit', 'run'], 'unpinning runs a pass');
  assert.deepEqual(createGrouper({ cli: fakeCli(), getFleet: async () => fleet }).response().lanes, []);
});

test('grouper: the Lanes feature switched off — the pass runs --no-lanes, no PR list, no lanes served, lane edits refused', async () => {
  const LANES = [{ id: 'mine', label: 'My work', description: null, default: true, members: [{ host: 'laptop', id: 'a1', source: 'manual' }] }];
  const cli = fakeCli();
  const runs = [];
  const cached = [];
  cli.groupRun = async (o) => (runs.push(o), { ...report([BOARD]), lanes: LANES });
  cli.groupCached = async (o) => (cached.push(o), { ...report([BOARD]), lanes: LANES });
  let prsAsked = 0;
  const g = createGrouper({ cli, getFleet: async () => FLEET, getPrs: async () => (prsAsked++, { prs: [] }), lanes: false });
  await g.loadCached();
  assert.deepEqual(cached, [{ lanes: false }]);
  const r = await g.runOnce('manual');
  assert.equal(runs[0].lanes, false);
  assert.equal(prsAsked, 0, 'the PR list only feeds lane rules');
  assert.deepEqual(r.lanes, []);
  assert.equal(r.lanesEnabled, false);
  assert.deepEqual(r.groups.map((x) => x.id), ['g-1'], 'topic groups as before');
  await assert.rejects(g.edit({ op: 'lane', host: 'laptop', session: 'a1', lane: 'mine' }), (err) => err.refused === true && err.message === LANES_OFF);
  assert.equal((await g.edit({ op: 'rename', id: 'g-1', label: 'X' })).lanesEnabled, false);

  // On (the default): the lanes and the flag.
  const on = createGrouper({ cli, getFleet: async () => FLEET });
  const r2 = await on.runOnce('manual');
  assert.equal(r2.lanesEnabled, true);
  assert.equal(r2.lanes.length, 1);
  assert.equal(runs.at(-1).lanes, undefined);
});

test('fleet-cli: groupRun / groupCached pass --no-lanes only when lanes are off', async () => {
  const seen = [];
  const cli = createFleetCli({ run: async (_bin, args) => (seen.push(args), { stdout: '{}', stderr: '' }) });
  await cli.groupRun({ fleet: FLEET });
  await cli.groupRun({ fleet: FLEET, lanes: false });
  await cli.groupCached();
  await cli.groupCached({ lanes: false });
  assert.deepEqual(seen.map((a) => a.includes('--no-lanes')), [false, true, false, true]);
});

test('/api/groups with the Lanes feature off on the grouping host: no lanes anywhere, lane edits and lane writes refused, config kept', async (t) => {
  const { urls, configCli, file } = await startPair(t, { workstationGrouping: { host: 'laptop' }, laptopFile: { self: 'laptop', grouping: { lanes: THREE } }, features: { laptop: { lanes: false } } });
  for (const host of ['laptop', 'workstation']) {
    const r = await get(`${urls[host]}/api/groups`);
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.lanes, []);
    assert.equal(r.body.lanesEnabled, false);
    const edit = await post(`${urls[host]}/api/groups/edit`, { op: 'lane', host: 'laptop', session: 'a1', lane: 'work' });
    assert.equal(edit.status, 409, host);
    assert.match(edit.body.error, /lanes are switched off \(web\.features\.lanes\)/);
    assert.equal((await put(`${urls[host]}/api/groups/lanes`, { lanes: [] })).status, 409);
  }
  const view = await get(`${urls.workstation}/api/groups/lanes`);
  assert.equal(view.status, 200);
  assert.equal(view.body.enabled, false);
  assert.deepEqual(view.body.lanes.map((l) => l.id), ['fleet', 'review', 'work'], 'the lanes config is still there');
  assert.deepEqual(configCli.sets, []);
  assert.deepEqual(file.grouping.lanes, THREE);
  // Other edits still work.
  assert.equal((await post(`${urls.workstation}/api/groups/edit`, { op: 'rename', id: 'g-1', label: 'Board UI' })).status, 200);
});

test('/api/groups with the Lanes feature off on a peer only: that server serves no lanes, the grouping host still does', async (t) => {
  const LANES = [{ id: 'mine', label: 'My work', description: null, default: true, members: [] }];
  const { urls, groupCli } = await startPair(t, { workstationGrouping: { host: 'laptop' }, features: { workstation: { lanes: false } } });
  groupCli.groupRun = async () => ({ ...report([BOARD]), lanes: LANES });
  await post(`${urls.laptop}/api/groups/run`, {});
  const own = await get(`${urls.laptop}/api/groups`);
  assert.equal(own.body.lanesEnabled, true);
  assert.equal(own.body.lanes.length, 1);
  const peer = await get(`${urls.workstation}/api/groups`);
  assert.deepEqual(peer.body.lanes, []);
  assert.equal(peer.body.lanesEnabled, false);
  assert.equal((await post(`${urls.workstation}/api/groups/edit`, { op: 'lane', host: 'laptop', session: 'a1', lane: 'mine' })).status, 409);
  assert.equal((await get(`${urls.workstation}/api/groups/lanes`)).body.enabled, false);
  assert.equal((await get(`${urls.laptop}/api/groups/lanes`)).body.enabled, true);
});

// --- Settings → Lanes: grouping.lanes on the grouping host -------------------------------

// Three lanes as a real config has them: rules on cwd / name, one on PRs, the default last.
const THREE = [
  { id: 'fleet', label: 'Fleet', description: 'Developing Fleet itself.', rules: [{ cwd: '/Code/fleet' }, { name: 'fleet' }] },
  { id: 'review', label: 'Reviewing', description: "Reviewing other people's pull requests.", rules: [{ pr: 'others' }] },
  { id: 'work', label: 'Work', description: 'Work for the employer.', default: true },
];

test('readLanes: as the CLI reads grouping.lanes (defaults, off, lenient)', () => {
  assert.deepEqual(readLanes(undefined), { configured: false, lanes: DEFAULT_LANES, warnings: [] });
  assert.deepEqual(readLanes(null).lanes.map((l) => l.id), ['mine', 'review']);
  assert.deepEqual(readLanes([]), { configured: true, lanes: [], warnings: [] });
  const three = readLanes(THREE);
  assert.deepEqual(three.lanes.map((l) => [l.id, l.default, l.rules.length]), [['fleet', false, 2], ['review', false, 1], ['work', true, 0]]);
  assert.deepEqual(three.warnings, []);
  const bad = readLanes([{ id: 'Bad' }, { id: 'a', rules: [{ pr: 'theirs' }, {}] }, { id: 'a' }, 'x']);
  assert.deepEqual(bad.lanes.map((l) => [l.id, l.label, l.default]), [['a', 'a', true]]);
  assert.deepEqual(bad.warnings, [
    'grouping.lanes[0].id: "Bad" must be 1-32 of a-z, 0-9, - and _',
    'grouping.lanes[1].rules[0].pr: "theirs" is not mine, others or any',
    'grouping.lanes[1].rules[1]: an empty rule matches nothing',
    'grouping.lanes[2].id: "a" is taken',
    'grouping.lanes[3]: a lane must be an object',
  ]);
  const many = readLanes(Array.from({ length: 13 }, (_, i) => ({ id: `l${i}` })));
  assert.equal(many.lanes.length, 12);
  assert.deepEqual(many.warnings, ['grouping.lanes[12]: at most 12 lanes']);
  assert.match(readLanes({}).warnings[0], /must be a list/);
});

test('checkLanes: a write is the stored shape, refused where the CLI would drop or cut', () => {
  // The three lanes, as read and sent back by the editor, store exactly as they were.
  const sent = readLanes(THREE).lanes;
  assert.deepEqual(checkLanes(sent), { value: THREE });
  assert.deepEqual(checkLanes(null), { value: null });
  assert.deepEqual(checkLanes([]), { value: [] });
  // No default marked: the first becomes it; whitespace folds; pr is lower-cased.
  assert.deepEqual(checkLanes([{ id: 'a', label: '  A \n lane ', rules: [{ pr: 'Mine', cwd: '' }] }, { id: 'b', label: 'B' }]).value, [
    { id: 'a', label: 'A lane', default: true, rules: [{ pr: 'mine' }] },
    { id: 'b', label: 'B' },
  ]);
  const paths = (v) => checkLanes(v).errors.map((e) => e.path);
  assert.deepEqual(paths({}), ['lanes']);
  assert.deepEqual(paths([{ id: 'X', label: 'x' }, { id: 'b', label: '' }, { id: 'b', label: 'b', default: true }, { id: 'c', label: 'c', default: true }]), [
    'lanes[0].id',
    'lanes[1].label',
    'lanes[2].id',
    'lanes',
  ]);
  assert.deepEqual(paths([{ id: 'a', label: 'a'.repeat(49), description: 'd'.repeat(301) }]), ['lanes[0].label', 'lanes[0].description']);
  assert.deepEqual(paths([{ id: 'a', label: 'a', rules: [{ pr: 'theirs' }, {}, { cwd: 'x'.repeat(201) }, 'r', { name: 3 }] }]), [
    'lanes[0].rules[0].pr',
    'lanes[0].rules[1]',
    'lanes[0].rules[2].cwd',
    'lanes[0].rules[3]',
    'lanes[0].rules[4].name',
  ]);
  assert.deepEqual(paths(Array.from({ length: 13 }, (_, i) => ({ id: `l${i}`, label: `L${i}` }))), ['lanes']);
  const e = checkLanes([{ id: 'a', label: 'a', rules: [{ pr: 'theirs' }] }]).errors[0];
  assert.equal(e.message, 'lanes[0].rules[0].pr: "theirs" is not mine, others or any');
});

test('/api/groups/lanes: read and written on the grouping host, proxied from a peer, then a pass', async (t) => {
  const { urls, groupCli, configCli, file } = await startPair(t, { workstationGrouping: { host: 'laptop' }, laptopFile: { self: 'laptop', grouping: { lanes: THREE }, other: { kept: true } } });
  const r = await get(`${urls.workstation}/api/groups/lanes`);
  assert.equal(r.status, 200);
  assert.equal(r.body.host, 'laptop');
  assert.equal(r.body.configured, true);
  assert.deepEqual(r.body.lanes.map((l) => l.label), ['Fleet', 'Reviewing', 'Work']);
  assert.deepEqual(r.body.defaults.map((l) => l.id), ['mine', 'review']);

  // Saved unchanged: the same value goes back to the file.
  groupCli.calls.length = 0;
  const same = await put(`${urls.workstation}/api/groups/lanes`, { lanes: r.body.lanes });
  assert.equal(same.status, 200);
  assert.deepEqual(configCli.sets.at(-1), ['grouping.lanes', THREE]);
  assert.deepEqual(file.grouping.lanes, THREE);
  assert.deepEqual(file.other, { kept: true }, 'the rest of the file is left alone');
  for (let i = 0; i < 10 && !groupCli.calls.some((c) => c[0] === 'run'); i++) await new Promise((res) => setTimeout(res, 10));
  assert.ok(groupCli.calls.some((c) => c[0] === 'run'), 'a save runs a pass');

  // A bad write: 400 with every problem by path, nothing written.
  const n = configCli.sets.length;
  const bad = await put(`${urls.workstation}/api/groups/lanes`, { lanes: [{ id: 'a', label: '' }, { id: 'a', label: 'b', rules: [{}] }] });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error, 'lanes[0].label: a lane needs a label');
  assert.deepEqual(bad.body.errors.map((e) => e.path), ['lanes[0].label', 'lanes[1].id', 'lanes[1].rules[0]']);
  assert.equal(configCli.sets.length, n);
  assert.equal((await put(`${urls.laptop}/api/groups/lanes`, {})).status, 400);

  // Off, then back to the defaults.
  assert.deepEqual((await put(`${urls.laptop}/api/groups/lanes`, { lanes: [] })).body.lanes, []);
  const back = await put(`${urls.laptop}/api/groups/lanes`, { lanes: null });
  assert.equal(back.body.configured, false);
  assert.deepEqual(back.body.lanes.map((l) => l.id), ['mine', 'review']);
  assert.equal(file.grouping.lanes, null);
  assert.equal((await post(`${urls.laptop}/api/groups/lanes`, {})).status, 405);
});

test('/api/groups/lanes: nobody runs grouping → 501', async () => {
  const config = normalizeConfig({ self: 'solo' }, { env: {}, home: HOME });
  const cli = createFleetCli({ run: async () => ({ stdout: '[]', stderr: '' }) });
  const api = createApi({ config, fleet: createFleet({ cli, self: 'solo' }), backend: {}, transcripts: {}, spawner: {}, warmFleet: false });
  await assert.rejects(api({ method: 'GET', headers: {} }, new URL('http://x/api/groups/lanes')), (err) => err.status === 501);
});
