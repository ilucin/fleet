// The switches of Architectures, Session stacks, Slack and GitHub (web.features.<id>, lib/features.mjs):
// switched off, the server does no background work for the feature, refuses its writes with 409
// and keeps its data and config; absent, everything is as before the switch existed.
import test from 'node:test';
import assert from 'node:assert/strict';

import { createApi } from '../lib/api.mjs';
import { createHttpServer } from '../lib/app.mjs';
import { createFleet } from '../lib/fleet.mjs';
import { normalizeConfig } from '../lib/config.mjs';
import { FEATURE_IDS, FEATURE_OFF, featuresView } from '../lib/features.mjs';
import { createGrouper } from '../lib/grouping.mjs';
import { createInbox } from '../lib/inbox.mjs';

const HOME = '/home/tester';
const ALL_OFF = { architectures: false, stacks: false, slack: false, github: false };

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));
}

async function call(url, method = 'GET', body) {
  const res = await fetch(url, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = text;
  }
  return { status: res.status, body: parsed };
}

/** Fakes of the four features' modules; `calls` records every use, so a refused route is seen not to reach them. */
function fakes() {
  const calls = [];
  const note = (name, value) => (...args) => (calls.push([name, ...args]), value);
  const architectures = {
    get: async () => (calls.push(['arch.get']), { host: 'laptop', architectures: [{ id: 'app', name: 'App', repos: [] }] }),
    put: note('arch.put', { saved: true }),
    summary: async () => (calls.push(['arch.summary']), [{ id: 'app', name: 'App', repos: ['acme/app'] }]),
    build: note('arch.build', { state: 'running' }),
    status: note('arch.status', { state: 'idle' }),
    model: note('arch.model', {}),
    page: note('arch.page', '<html></html>'),
  };
  const archTalks = { agents: note('talk.agents', []), list: note('talk.list', []), start: note('talk.start', {}), closeAll: () => {} };
  const stacks = {
    status: () => ({ sync: true }),
    compact: () => [],
    list: note('stacks.list', { stacks: [] }),
    sync: async (why) => (calls.push(['stacks.sync', why]), {}),
    syncNow: note('stacks.syncNow', {}),
    settings: async () => ({ leadPrompt: 'lead', reportPrompt: null, siblingReports: true }),
  };
  const slack = { status: async () => (calls.push(['slack.status']), { enabled: true, links: [{ id: 'sl-aaaaaa' }], ended: [] }), link: note('slack.link', {}), unlink: note('slack.unlink', {}) };
  const github = { status: async () => (calls.push(['github.status']), { enabled: true, links: [{ id: 'gl-aaaaaa' }], ended: [] }), link: note('github.link', {}), unlink: note('github.unlink', {}) };
  return { calls, deps: { architectures, archTalks, stacks, slack, github } };
}

async function startApi(t, features, extra = {}) {
  const raw = { self: 'laptop', slack: { host: 'laptop' }, github: { host: 'laptop' }, web: features ? { features } : {}, ...extra };
  const config = normalizeConfig(raw, { env: {}, home: HOME });
  const sets = [];
  const cli = {
    list: async () => [],
    configSet: async ({ key, value }) => sets.push([key, value]),
    prs: async () => (sets.push(['prs']), { prs: [] }),
  };
  const { calls, deps } = fakes();
  const fleet = createFleet({ cli, self: 'laptop' });
  fleet.localHost = async () => ({ name: 'laptop', ok: true, sessions: [] });
  const api = createApi({ config, cli, fleet, backend: {}, transcripts: {}, spawner: {}, warmFleet: false, ...deps, readConfigFile: () => raw });
  t.after(() => api.stop());
  const server = createHttpServer({ handleApi: (req, url) => api(req, url), uiDir: null });
  const url = await listen(server);
  t.after(() => server.close());
  return { url, sets, calls, config };
}

test('registry: the four are listed after Lanes, on by default, Slack and GitHub with their host setting', () => {
  assert.deepEqual(FEATURE_IDS.slice(-5), ['lanes', 'architectures', 'stacks', 'slack', 'github']);
  const by = Object.fromEntries(featuresView({}).map((f) => [f.id, f]));
  for (const id of ['architectures', 'stacks', 'slack', 'github']) {
    assert.deepEqual([by[id].enabled, by[id].active, by[id].beta], [true, true, false], id);
    assert.ok(FEATURE_OFF[id].endsWith(`(web.features.${id})`), id);
  }
  assert.deepEqual(by.slack.settings.map((s) => [s.key, s.kind]), [['slack.host', 'host']]);
  assert.deepEqual(by.github.settings.map((s) => [s.key, s.kind]), [['github.host', 'host']]);
  assert.deepEqual([by.architectures.settings, by.stacks.settings], [[], []]);
  // The four, and Live voice: opt-in, off while its switch is absent.
  assert.equal(featuresView(ALL_OFF).filter((f) => f.active).length, FEATURE_IDS.length - 5);
});

test('config: switched off, the Slack and GitHub bridges, the stacks sync and the inbox PRs are off; their config is kept', () => {
  const raw = { self: 'laptop', slack: { host: 'laptop', owner: 'U12345' }, github: { host: 'laptop' }, inbox: { host: 'laptop' } };
  const on = normalizeConfig(raw, { env: {}, home: HOME });
  assert.deepEqual([on.slack.enabled, on.github.enabled, on.stacks.sync, on.inbox.github], [true, true, true, true]);
  const off = normalizeConfig({ ...raw, web: { features: ALL_OFF } }, { env: {}, home: HOME });
  assert.deepEqual([off.slack.enabled, off.github.enabled, off.stacks.sync, off.inbox.github], [false, false, false, false]);
  assert.deepEqual([off.slack.host, off.slack.owner, off.github.host], ['laptop', 'U12345', 'laptop'], 'kept for when it is back on');
});

test('Architectures off: the settings still read (enabled: false), every other route 409, no maps on /api/fleet', async (t) => {
  const { url, calls } = await startApi(t, { architectures: false });
  const get = await call(`${url}/api/hosts/laptop/architectures`);
  assert.equal(get.status, 200);
  assert.equal(get.body.enabled, false);
  assert.equal(get.body.architectures.length, 1, 'the config is kept');
  const refused = [
    ['PUT', '/api/hosts/laptop/architectures', { architectures: [] }],
    ['POST', '/api/hosts/laptop/architectures/app/build', {}],
    ['GET', '/api/hosts/laptop/architectures/app/build?ensure=1'],
    ['GET', '/api/hosts/laptop/architectures/app/model'],
    ['GET', '/api/hosts/laptop/architectures/app/view'],
    ['GET', '/api/hosts/laptop/architectures/app/talk'],
    ['POST', '/api/hosts/laptop/architectures/app/talk', { agent: 'claude' }],
  ];
  for (const [method, path, body] of refused) {
    const r = await call(`${url}${path}`, method, body);
    assert.equal(r.status, 409, `${method} ${path}`);
    assert.equal(r.body.error, FEATURE_OFF.architectures);
  }
  const fleet = await call(`${url}/api/fleet?local=1`);
  assert.equal(fleet.body.hosts[0].architectures, undefined);
  assert.deepEqual(calls.map((c) => c[0]), ['arch.get']);

  // On (absent): the routes reach the module and the maps are on the host.
  const on = await startApi(t, null);
  assert.equal((await call(`${on.url}/api/hosts/laptop/architectures`)).body.enabled, undefined);
  assert.equal((await call(`${on.url}/api/hosts/laptop/architectures/app/build`, 'POST', {})).status, 200);
  assert.equal((await call(`${on.url}/api/fleet?local=1`)).body.hosts[0].architectures.length, 1);
});

test('Session stacks off: reads answer, writes 409, no sync after a close; /api/settings says stacks.enabled false', async (t) => {
  const { url, calls, sets } = await startApi(t, { stacks: false });
  assert.equal((await call(`${url}/api/hosts/laptop/stacks`)).status, 200);
  const settings = await call(`${url}/api/hosts/laptop/stacks/settings`);
  assert.equal(settings.status, 200);
  assert.equal(settings.body.leadPrompt, 'lead', 'the settings are kept');
  const refused = [
    ['POST', '/api/hosts/laptop/stacks/sync', {}],
    ['PUT', '/api/hosts/laptop/stacks/settings', { leadPrompt: 'x' }],
    ['PUT', '/api/hosts/laptop/stacks/st-abc123', { markdown: '# x' }],
    ['DELETE', '/api/hosts/laptop/stacks/st-abc123'],
    ['POST', '/api/hosts/laptop/stacks/st-abc123/rename', { label: 'x' }],
    ['POST', '/api/hosts/laptop/stacks/st-abc123/add', { session: 'a1' }],
    ['POST', '/api/hosts/laptop/stacks/st-abc123/spawn', { prompt: 'x' }],
    ['POST', '/api/hosts/laptop/sessions/a1/stack/spawn', { prompt: 'x' }],
    ['POST', '/api/hosts/laptop/sessions/a1/stack/link', { stack: 'st-abc123' }],
  ];
  for (const [method, path, body] of refused) {
    const r = await call(`${url}${path}`, method, body);
    assert.equal(r.status, 409, `${method} ${path}`);
    assert.equal(r.body.error, FEATURE_OFF.stacks);
  }
  assert.deepEqual(sets, []);
  assert.ok(!calls.some((c) => c[0] === 'stacks.sync' || c[0] === 'stacks.syncNow'));
  assert.equal((await call(`${url}/api/settings`)).body.stacks.enabled, false);
  const on = await startApi(t, null);
  assert.equal((await call(`${on.url}/api/settings`)).body.stacks.enabled, true);
});

test('Slack off: /api/slack is off with no links (no bridge asked), writes and Slack spawns 409', async (t) => {
  const { url, calls, sets } = await startApi(t, { slack: false });
  const st = await call(`${url}/api/slack`);
  assert.equal(st.status, 200);
  assert.deepEqual([st.body.enabled, st.body.links, st.body.ended, st.body.error], [false, [], [], FEATURE_OFF.slack]);
  const refused = [
    ['POST', '/api/slack/link', { url: 'https://acme.slack.com/archives/C1/p1', session: 'a1' }],
    ['POST', '/api/slack/reply', { text: 'hi' }],
    ['POST', '/api/slack/links/sl-aaaaaa/unlink', {}],
    ['PUT', '/api/slack/spawn', { spawn: null }],
    ['POST', '/api/hosts/laptop/spawn', { dir: '~', prompt: 'x', slack: { url: '@someone' } }],
  ];
  for (const [method, path, body] of refused) {
    const r = await call(`${url}${path}`, method, body);
    assert.equal(r.status, 409, `${method} ${path}`);
    assert.equal(r.body.error, FEATURE_OFF.slack);
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(sets, []);
  // On: the bridge here answers.
  const on = await startApi(t, null);
  const r = await call(`${on.url}/api/slack`);
  assert.deepEqual([r.body.enabled, r.body.links.length], [true, 1]);
});

test('GitHub off: /api/github off with no links, connection writes, PR list and PR reviews 409; nothing read from GitHub', async (t) => {
  const { url, calls, sets } = await startApi(t, { github: false });
  const st = await call(`${url}/api/github`);
  assert.equal(st.status, 200);
  assert.deepEqual([st.body.enabled, st.body.links, st.body.error], [false, [], FEATURE_OFF.github]);
  const refused = [
    ['POST', '/api/github/link', { url: 'https://github.com/acme/app/pull/1', session: 'a1' }],
    ['POST', '/api/github/links/gl-aaaaaa/unlink', {}],
    ['GET', '/api/hosts/laptop/prs'],
    ['POST', '/api/hosts/laptop/prs/seen', { pr: 'acme/app#1' }],
    ['POST', '/api/hosts/laptop/prs/approve', { pr: 'acme/app#1' }],
    ['GET', '/api/hosts/laptop/prs/acme/app/1/diff'],
    ['GET', '/api/hosts/laptop/prs/acme/app/1/notes'],
    ['POST', '/api/hosts/laptop/prs/acme/app/1/notes', { text: 'x' }],
  ];
  for (const [method, path, body] of refused) {
    const r = await call(`${url}${path}`, method, body);
    assert.equal(r.status, 409, `${method} ${path}`);
    assert.equal(r.body.error, FEATURE_OFF.github);
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(sets, [], 'no `fleet prs`');
  const on = await startApi(t, null);
  assert.deepEqual((await call(`${on.url}/api/github`)).body.links.length, 1);
});

test('missing: Slack without slack.host, GitHub without gh on this host', async (t) => {
  const a = await startApi(t, null, { slack: {}, github: {} });
  const by = Object.fromEntries((await call(`${a.url}/api/features`)).body.features.map((f) => [f.id, f]));
  assert.deepEqual(by.slack.missing, ['slack.host']);
  assert.deepEqual([by.github.missing, by.architectures.missing, by.stacks.missing], [[], [], []]);
  const b = await startApi(t, null);
  const byB = Object.fromEntries((await call(`${b.url}/api/features`)).body.features.map((f) => [f.id, f]));
  assert.deepEqual(byB.slack.missing, []);
});

test('grouping with GitHub off: the pass is given no PR list, so sessions carry no PR hint', async () => {
  // server.mjs passes `getPrs: null` with web.features.github false; the grouper then reads none.
  const runs = [];
  const cli = { groupRun: async (o) => (runs.push(o), { groups: [], lanes: [], lastRun: {} }) };
  const fleet = { self: 'laptop', hosts: [{ name: 'laptop', ok: true, sessions: [{ session_id: 'a1', cwd: '~/Code/project' }] }] };
  const g = createGrouper({ cli, getFleet: async () => fleet, getPrs: null, self: 'laptop' });
  await g.runOnce('manual');
  assert.equal(runs[0].fleet.hosts[0].sessions[0].pr, undefined);
});

test('inbox with GitHub off: no `fleet prs`, the other sources still read', async () => {
  const asked = [];
  const cli = { prs: async () => (asked.push('prs'), { prs: [] }), tasks: async () => (asked.push('tasks'), { tasks: [] }) };
  const config = normalizeConfig({ self: 'laptop', inbox: { host: 'laptop', comms: false }, web: { features: { github: false } } }, { env: {}, home: HOME });
  const inbox = createInbox({ settings: config.inbox, cli, getFleet: async () => ({ hosts: [] }), ask: async () => '', agent: async () => ({ text: '' }), slackApi: null, file: null, log: () => {} });
  await inbox.refresh();
  assert.deepEqual(asked, ['tasks']);
  // On: the PRs are read too.
  const onCfg = normalizeConfig({ self: 'laptop', inbox: { host: 'laptop', comms: false } }, { env: {}, home: HOME });
  asked.length = 0;
  await createInbox({ settings: onCfg.inbox, cli, getFleet: async () => ({ hosts: [] }), ask: async () => '', agent: async () => ({ text: '' }), slackApi: null, file: null, log: () => {} }).refresh();
  assert.deepEqual(asked.sort(), ['prs', 'tasks']);
});
