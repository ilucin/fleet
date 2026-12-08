// Settings → Hosts (lib/hosts.mjs, plain/internal/core/hosts.plain §hosts.settings-*): the hosts as
// this server's config sees them (no secrets), each host's own info and roles, and moving a role.
import test from 'node:test';
import assert from 'node:assert/strict';

import { createApi } from '../lib/api.mjs';
import { createHttpServer } from '../lib/app.mjs';
import { createFleet } from '../lib/fleet.mjs';
import { normalizeConfig } from '../lib/config.mjs';
import { checkRoleWrites, fleetRoles, hostConnection, hostsView, rolesOf } from '../lib/hosts.mjs';

const HOME = '/home/tester';

const RAW = {
  self: 'laptop',
  defaultHost: 'workstation',
  hosts: {
    laptop: { ssh: null, web: 'http://100.x.y.z:7777/' },
    workstation: { ssh: 'workstation', web: 'http://100.x.y.z:7778', webTokenKeychain: 'FLEET_WS_TOKEN', webProxy: 'http://127.0.0.1:3128' },
    shed: { ssh: 'shed', web: 'https://shed.example.com', webTokenFile: '~/.config/fleet/shed.token', webConnect: '100.x.y.z:443', shared: true },
    box: { ssh: 'box' },
  },
  grouping: { host: 'workstation' },
  inbox: { host: 'workstation', scanMinutes: 30 },
  slack: { host: 'workstation', bridges: { shed: 'shed' }, spawn: { host: 'laptop' } },
  github: { host: 'laptop' },
  web: { focus: { host: 'laptop' }, operator: { hosts: ['workstation', 'laptop'] }, auth: { keychain: 'FLEET_WEB_TOKEN' } },
};

test('fleetRoles reads every host role of a config; unset roles are null', () => {
  const r = fleetRoles(RAW);
  assert.equal(r.defaultHost, 'workstation');
  assert.equal(r.grouping, 'workstation');
  assert.equal(r.inbox, 'workstation');
  assert.equal(r.slack, 'workstation');
  assert.deepEqual(r.slackBridges, { shed: 'shed' });
  assert.equal(r.slackSpawn, 'laptop');
  assert.equal(r.github, 'laptop');
  assert.equal(r.productive, null);
  assert.equal(r.veranda, null);
  assert.equal(r.focus, 'laptop');
  assert.deepEqual(r.operator, ['workstation', 'laptop']);
  assert.deepEqual(fleetRoles(null).operator, []);
});

test('hostConnection names a token by its source only; the file wins over the Keychain item', () => {
  assert.deepEqual(hostConnection(RAW.hosts.workstation).token, { source: 'keychain', service: 'FLEET_WS_TOKEN' });
  assert.deepEqual(hostConnection({ webTokenKeychain: 'K', webTokenFile: '~/t' }).token, { source: 'file', file: '~/t' });
  assert.equal(hostConnection({}).token, null);
  assert.equal(hostConnection(RAW.hosts.laptop).web, 'http://100.x.y.z:7777', 'trailing / dropped');
});

test('rolesOf lists a host’s roles in a fixed order', () => {
  const roles = fleetRoles(RAW);
  assert.deepEqual(
    rolesOf('workstation', roles, { self: 'laptop' }).map((r) => r.id),
    ['default', 'grouping', 'inbox', 'slack', 'operator'],
  );
  assert.deepEqual(
    rolesOf('laptop', roles, { self: 'laptop' }).map((r) => r.id),
    ['self', 'slack-spawn', 'github', 'focus', 'operator'],
  );
  const shed = rolesOf('shed', roles, { self: 'laptop', shared: true });
  assert.deepEqual(shed.map((r) => r.id), ['shared', 'slack-bridge']);
  assert.match(shed[1].detail, /shed/);
  assert.equal(rolesOf('workstation', roles).find((r) => r.id === 'operator').detail, 'Runs the operator first');
  assert.equal(rolesOf('laptop', roles).find((r) => r.id === 'operator').detail, 'Takes over as number 2');
});

test('hostsView lists self first, then the config’s hosts, ssh-only ones too, and never a secret', () => {
  const v = hostsView(RAW, 'laptop');
  assert.deepEqual(v.hosts.map((h) => h.name), ['laptop', 'workstation', 'shed', 'box']);
  assert.equal(v.hosts[0].self, true);
  assert.equal(v.hosts[2].shared, true);
  assert.equal(v.hosts[3].connection.web, null);
  assert.deepEqual(Object.keys(v.editable), ['inbox']);
  assert.ok(v.locked.grouping && v.locked.slack);
  const text = JSON.stringify(v);
  assert.ok(!text.includes('FLEET_WEB_TOKEN'), 'this server’s own web.auth is not part of it');
  assert.equal(hostsView({}, 'local').hosts.length, 1, 'no config: a single local host');
});

test('checkRoleWrites: only movable roles, to a configured host or null', () => {
  const hosts = ['laptop', 'workstation'];
  assert.deepEqual(checkRoleWrites({ roles: { inbox: 'laptop' } }, hosts), { ok: [['inbox.host', 'laptop']] });
  assert.deepEqual(checkRoleWrites({ roles: { inbox: null } }, hosts), { ok: [['inbox.host', null]] });
  assert.match(checkRoleWrites({ roles: { inbox: 'nope' } }, hosts).error, /not a configured host/);
  assert.match(checkRoleWrites({ roles: { slack: 'laptop' } }, hosts).error, /can't be moved/);
  assert.match(checkRoleWrites({ roles: { mystery: 'laptop' } }, hosts).error, /unknown role/);
  assert.match(checkRoleWrites({}, hosts).error, /roles is required/);
});

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));
}

async function call(url, method = 'GET', body) {
  const res = await fetch(url, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json() };
}

async function startApi(t, { raw = RAW, configSet = true, proxyToPeer } = {}) {
  const config = normalizeConfig(raw, { env: {}, home: HOME });
  const sets = [];
  const cli = { list: async () => [], ...(configSet ? { configSet: async ({ key, value }) => sets.push([key, value]) } : {}) };
  const fleet = createFleet({ cli, self: 'laptop' });
  fleet.localHost = async () => ({ name: 'laptop', ok: true, sessions: [] });
  const api = createApi({
    config,
    cli,
    fleet,
    backend: {},
    transcripts: {},
    spawner: {},
    warmFleet: false,
    readConfigFile: () => raw,
    build: { commit: 'abc1234', committedAt: '2026-12-01T10:00:00+01:00' },
    restartSelf: () => {},
    ...(proxyToPeer ? { proxyToPeer } : {}),
  });
  t.after(() => api.stop());
  const server = createHttpServer({ handleApi: (req, url) => api(req, url), uiDir: null });
  const url = await listen(server);
  t.after(() => server.close());
  return { url, sets };
}

test('GET /api/hosts: the config’s hosts and roles', async (t) => {
  const { url } = await startApi(t);
  const r = await call(`${url}/api/hosts`);
  assert.equal(r.status, 200);
  assert.equal(r.body.self, 'laptop');
  assert.deepEqual(r.body.hosts.map((h) => h.name), ['laptop', 'workstation', 'shed', 'box']);
  assert.deepEqual(r.body.hosts[1].connection.token, { source: 'keychain', service: 'FLEET_WS_TOKEN' });
  assert.equal((await call(`${url}/api/hosts`, 'POST', {})).status, 405);
});

test('GET /api/hosts/<self>/info: build, what it does and its own roles; /api/health gains the build', async (t) => {
  const { url } = await startApi(t);
  const r = await call(`${url}/api/hosts/laptop/info`);
  assert.equal(r.status, 200);
  assert.equal(r.body.host, 'laptop');
  assert.equal(r.body.commit, 'abc1234');
  assert.equal(r.body.spawn, true);
  assert.equal(r.body.restart, true);
  assert.equal(r.body.roles.inbox, 'workstation');
  assert.equal(typeof r.body.uptime, 'number');
  const h = await call(`${url}/api/health`);
  assert.equal(h.body.commit, 'abc1234');
});

test('GET /api/hosts/<peer>/info is proxied to that peer; an unknown host is 404', async (t) => {
  const seen = [];
  const proxyToPeer = async (peerUrl, o) => (seen.push([peerUrl, o.pathname]), { status: 200, body: { host: 'workstation', commit: 'def5678', roles: {} } });
  const { url } = await startApi(t, { proxyToPeer });
  const r = await call(`${url}/api/hosts/workstation/info`);
  assert.equal(r.status, 200);
  assert.equal(r.body.commit, 'def5678');
  assert.deepEqual(seen, [['http://100.x.y.z:7778', '/api/hosts/workstation/info']]);
  assert.equal((await call(`${url}/api/hosts/nowhere/info`)).status, 404);
});

test('POST /api/hosts/<self>/roles: a dry run writes nothing; a save writes inbox.host and carries the Inbox settings', async (t) => {
  const { url, sets } = await startApi(t);
  const dry = await call(`${url}/api/hosts/laptop/roles`, 'POST', { roles: { inbox: 'laptop' }, inbox: { scanMinutes: 30, stewardModel: 'sonnet' }, dryRun: true });
  assert.equal(dry.status, 200);
  assert.equal(dry.body.dryRun, true);
  assert.equal(dry.body.roles.inbox, 'laptop');
  assert.deepEqual(sets, []);
  const r = await call(`${url}/api/hosts/laptop/roles`, 'POST', { roles: { inbox: 'laptop' }, inbox: { scanMinutes: 30, stewardModel: 'sonnet' } });
  assert.equal(r.status, 200);
  assert.equal(r.body.restart, true);
  assert.deepEqual(sets, [
    ['inbox.host', 'laptop'],
    ['inbox.scanMinutes', 30],
    ['inbox.stewardModel', 'sonnet'],
  ]);
});

test('POST /api/hosts/<self>/roles: the settings are carried only to the new Inbox host', async (t) => {
  const { url, sets } = await startApi(t);
  const r = await call(`${url}/api/hosts/laptop/roles`, 'POST', { roles: { inbox: 'workstation' }, inbox: { scanMinutes: 30 } });
  assert.equal(r.status, 200);
  assert.deepEqual(sets, [['inbox.host', 'workstation']]);
});

test('POST /api/hosts/<self>/roles refuses a locked role, an unknown host, bad carried settings and a missing CLI', async (t) => {
  const { url, sets } = await startApi(t);
  assert.equal((await call(`${url}/api/hosts/laptop/roles`, 'POST', { roles: { slack: 'laptop' } })).status, 400);
  assert.equal((await call(`${url}/api/hosts/laptop/roles`, 'POST', { roles: { inbox: 'elsewhere' } })).status, 400);
  const bad = await call(`${url}/api/hosts/laptop/roles`, 'POST', { roles: { inbox: 'laptop' }, inbox: { scanMinutes: 1 } });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /^inbox: scanMinutes/);
  assert.equal((await call(`${url}/api/hosts/laptop/roles`)).status, 405);
  assert.deepEqual(sets, []);
  const { url: noCli } = await startApi(t, { configSet: false });
  assert.equal((await call(`${noCli}/api/hosts/laptop/roles`, 'POST', { roles: { inbox: 'laptop' } })).status, 501);
});
