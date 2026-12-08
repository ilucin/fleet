// Optional features (lib/features.mjs): the `web.features` switches, how a switched-off feature
// is normalized away, and GET / POST /api/features. The CLI is a fake object.
import test from 'node:test';
import assert from 'node:assert/strict';

import { createApi } from '../lib/api.mjs';
import { createHttpServer } from '../lib/app.mjs';
import { createFleet } from '../lib/fleet.mjs';
import { normalizeConfig } from '../lib/config.mjs';
import { FEATURE_IDS, featureSwitches, featuresView } from '../lib/features.mjs';
import { hasInboxToken, INBOX_TOKEN_HINT, inboxTokens } from '../lib/inbox.mjs';

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));
}

async function call(url, method = 'GET', body) {
  const res = await fetch(url, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json() };
}

test('featureSwitches: booleans per known id; anything else is a config error', () => {
  assert.deepEqual(featureSwitches(undefined), {});
  assert.deepEqual(featureSwitches({ inbox: false, code: true }), { inbox: false, code: true });
  assert.throws(() => featureSwitches([]), /must be an object/);
  assert.throws(() => featureSwitches({ nope: true }), /unknown feature/);
  assert.throws(() => featureSwitches({ inbox: 'no' }), /must be true or false/);
});

test('featuresView: absent = on; active = on and nothing missing; beta marked', () => {
  const view = featuresView({ brain: false }, { inbox: ['inbox.host'] });
  assert.deepEqual(view.map((f) => f.id), FEATURE_IDS);
  const by = Object.fromEntries(view.map((f) => [f.id, f]));
  assert.deepEqual([by.inbox.enabled, by.inbox.ready, by.inbox.active, by.inbox.missing], [true, false, false, ['inbox.host']]);
  assert.deepEqual([by.brain.enabled, by.brain.active], [false, false]);
  assert.deepEqual([by.code.enabled, by.code.active], [true, true]);
  assert.equal(by.inbox.beta, true);
  assert.equal(by.operator.beta, true);
  assert.equal(by.code.beta, true);
  assert.equal(by.brain.beta, false);
  // Lanes: after Beads, on by default, nothing it lacks on a server of its own.
  assert.equal(FEATURE_IDS[FEATURE_IDS.indexOf('beads') + 1], 'lanes');
  assert.deepEqual([by.lanes.enabled, by.lanes.ready, by.lanes.active, by.lanes.beta], [true, true, true, false]);
  assert.deepEqual(featureSwitches({ lanes: false }), { lanes: false });
  assert.equal(featuresView({ lanes: false }).find((f) => f.id === 'lanes').active, false);
});

test('a switched-off feature is normalized as if it were not configured', () => {
  const raw = {
    self: 'laptop',
    inbox: { host: 'laptop' },
    web: { notes: { root: '/notes' }, focus: { host: 'laptop' } },
  };
  const on = normalizeConfig(raw, { env: {}, home: '/home/tester' });
  assert.equal(on.inbox.enabled, true);
  assert.equal(on.brain.root, '/notes');
  assert.equal(on.focus.host, 'laptop');
  assert.equal(on.code.enabled, true);

  const off = normalizeConfig({ ...raw, web: { ...raw.web, features: { inbox: false, notes: false, focus: false, code: false } } }, { env: {}, home: '/home/tester' });
  assert.deepEqual(off.features, { inbox: false, brain: false, focus: false, code: false }, 'notes: the old name of brain');
  assert.equal(off.inbox.enabled, false);
  assert.equal(off.inbox.host, null);
  assert.equal(off.brain, null);
  assert.equal(off.focus.host, null);
  assert.equal(off.code.enabled, false);
});

async function startApi(t, raw, deps = {}) {
  const config = normalizeConfig({ self: 'laptop', ...raw }, { env: {}, home: '/home/tester' });
  const sets = [];
  const cli = {
    list: async () => [],
    configSet: async ({ key, value }) => {
      sets.push([key, value]);
    },
  };
  const api = createApi({ config, cli, fleet: createFleet({ cli, self: 'laptop' }), backend: {}, transcripts: {}, spawner: {}, fleetRefreshMs: 60_000, ...deps });
  t.after(() => api.stop());
  const server = createHttpServer({ handleApi: (req, url) => api(req, url), uiDir: null });
  const url = await listen(server);
  t.after(() => server.close());
  return { url, sets };
}

test('GET /api/features: what each feature lacks on this server; /api/settings carries the same list', async (t) => {
  const transcriber = { enabled: async () => true };
  const speaker = { enabled: async () => false };
  const { url } = await startApi(t, { web: { features: { focus: false } } }, { transcriber, speaker });
  const r = await call(`${url}/api/features`);
  assert.equal(r.status, 200);
  assert.equal(r.body.host, 'laptop');
  assert.equal(r.body.restart, false);
  const by = Object.fromEntries(r.body.features.map((f) => [f.id, f]));
  assert.deepEqual(by.inbox.missing, ['inbox.host']);
  assert.deepEqual(by.operator.missing, ['OPENAI_TEXT_TO_SPEECH_API_KEY'], 'speech-to-text is there, the voice is not');
  assert.equal(by.dictation.active, true);
  assert.equal(by.focus.enabled, false);
  assert.equal(by.beads.active, false);

  const s = await call(`${url}/api/settings`);
  assert.deepEqual(s.body.features, r.body.features);
});

test('missing: code without web.code or its CLI, beads switched off by web.beads.enabled', async (t) => {
  const beads = { enabled: false };
  const a = await startApi(t, { web: { code: false } }, { beads, codeCli: () => '/usr/bin/code' });
  const byA = Object.fromEntries((await call(`${a.url}/api/features`)).body.features.map((f) => [f.id, f]));
  assert.deepEqual(byA.code.missing, ['web.code (it is off)']);
  assert.equal(byA.code.active, false);
  assert.deepEqual(byA.beads.missing, ['web.beads.enabled (it is false)']);
  const b = await startApi(t, {}, { beads: { enabled: true }, codeCli: () => null });
  const byB = Object.fromEntries((await call(`${b.url}/api/features`)).body.features.map((f) => [f.id, f]));
  assert.deepEqual(byB.code.missing, ['VS Code (its `code` CLI) on this host']);
  assert.deepEqual(byB.beads.missing, []);
  const c = await startApi(t, {}, { codeCli: () => '/usr/bin/code' });
  assert.deepEqual((await call(`${c.url}/api/features`)).body.features.find((f) => f.id === 'code').missing, []);
});

test('missing: inbox on its host without a running inbox; on a peer, the inbox host\'s own answer (read in the background)', async (t) => {
  const self = await startApi(t, { inbox: { host: 'laptop' } }, { inboxTokens: null, inbox: null });
  assert.deepEqual((await call(`${self.url}/api/features`)).body.features.find((f) => f.id === 'inbox').missing, ['the inbox running on this server (FLEET_WEB_INBOX is off)']);
  const running = await startApi(t, { inbox: { host: 'laptop' } }, { inbox: {} });
  assert.deepEqual((await call(`${running.url}/api/features`)).body.features.find((f) => f.id === 'inbox').missing, []);

  const asked = [];
  const proxyToPeer = async (peerUrl, opts) => {
    asked.push([peerUrl, opts.pathname]);
    return { status: 200, body: { host: 'shed', features: [{ id: 'inbox', missing: [INBOX_TOKEN_HINT] }] } };
  };
  const peer = await startApi(t, { inbox: { host: 'shed' }, hosts: { shed: { web: 'http://shed.example:7777' } } }, { proxyToPeer });
  const inboxOf = async () => (await call(`${peer.url}/api/features`)).body.features.find((f) => f.id === 'inbox').missing;
  assert.deepEqual(await inboxOf(), [], 'not known yet: never waited for');
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(await inboxOf(), [`shed: ${INBOX_TOKEN_HINT}`]);
  assert.deepEqual(asked, [['http://shed.example:7777', '/api/features']], 'read at most once a minute');
  const lost = await startApi(t, { inbox: { host: 'nowhere' } });
  assert.deepEqual((await call(`${lost.url}/api/features`)).body.features.find((f) => f.id === 'inbox').missing, ['inbox.host "nowhere" as a peer with a web url']);
});

test('POST /api/features/<id> writes the switch through the CLI; bad input is refused', async (t) => {
  const { url, sets } = await startApi(t, {});
  const r = await call(`${url}/api/features/inbox`, 'POST', { enabled: false });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { host: 'laptop', id: 'inbox', enabled: false, running: true, restart: false });
  assert.deepEqual(sets, [['web.features.inbox', false]]);

  assert.equal((await call(`${url}/api/features/nope`, 'POST', { enabled: true })).status, 404);
  assert.equal((await call(`${url}/api/features/inbox`, 'POST', { enabled: 'yes' })).status, 400);
  assert.equal((await call(`${url}/api/features/inbox`)).status, 405);
  assert.equal(sets.length, 1);
});

test('inboxTokens: a Slack user token, a Productive token or a GitHub login; none → the inbox does not run', async () => {
  const none = await inboxTokens({ env: {}, gh: async () => Promise.reject(new Error('not logged in')) });
  assert.deepEqual(none, { slack: false, productive: false, github: false });
  assert.equal(hasInboxToken(none), false);
  assert.equal((await inboxTokens({ env: {}, slackToken: 'xoxp-1' })).slack, true);
  assert.equal((await inboxTokens({ env: { PRODUCTIVE_API_TOKEN: 't' } })).productive, true);
  assert.equal((await inboxTokens({ env: {}, tasks: { tokenFile: '~/p.token' }, readFile: async (f) => (f === '~/p.token' ? ' pat \n' : '') })).productive, true);
  assert.equal((await inboxTokens({ env: {}, tasks: { tokenFile: '/nope' }, readFile: async () => { throw new Error('ENOENT'); } })).productive, false);
  assert.equal((await inboxTokens({ env: {}, tasks: { token: 't' } })).productive, true);
  const asked = [];
  const kc = await inboxTokens({ env: {}, tasks: { keychain: 'PRODUCTIVE_TOKEN' }, keychain: async (n) => (asked.push(n), 'secret') });
  assert.deepEqual([kc.productive, asked], [true, ['PRODUCTIVE_TOKEN']]);
  assert.equal((await inboxTokens({ env: {}, gh: async () => ({ stdout: 'gho_x\n' }) })).github, true);
  assert.equal((await inboxTokens({ env: { GH_TOKEN: 'x' } })).github, true);
});

test('the inbox host without a token: Settings says what it needs, /api/inbox says why it is off', async (t) => {
  const { url } = await startApi(t, { inbox: { host: 'laptop' } }, { inboxTokens: { slack: false, productive: false, github: false } });
  const by = Object.fromEntries((await call(`${url}/api/features`)).body.features.map((f) => [f.id, f]));
  assert.deepEqual(by.inbox.missing, [INBOX_TOKEN_HINT]);
  const r = await call(`${url}/api/inbox`);
  assert.equal(r.body.enabled, false);
  assert.match(r.body.error, /token/);
});

test('feature settings: GET shows what the config file sets; POST checks and writes only that feature\'s keys', async (t) => {
  const raw = { self: 'laptop', hosts: { laptop: {}, shed: {} }, web: { notes: { root: '~/old', exclude: ['drafts'] }, focus: { host: 'laptop', minutes: 25 } } };
  const { url, sets } = await startApi(t, raw, { readConfigFile: () => raw });
  const by = Object.fromEntries((await call(`${url}/api/features`)).body.features.map((f) => [f.id, f]));
  const val = (f) => Object.fromEntries(by[f].settings.map((s) => [s.key, s.value]));
  assert.deepEqual(val('focus'), { 'web.focus.host': 'laptop', 'web.focus.start': null, 'web.focus.stop': null, 'web.focus.status': null, 'web.focus.minutes': 25 });
  assert.equal(val('brain')['web.brain.root'], '~/old', 'web.notes, the old name, is shown as web.brain');
  assert.deepEqual(by.dictation.settings, []);

  const r = await call(`${url}/api/features/focus/settings`, 'POST', { values: { 'web.focus.start': ' dnd on {minutes} ', 'web.focus.status': '', 'web.focus.minutes': '50' } });
  assert.equal(r.status, 200);
  assert.deepEqual(sets, [['web.focus.start', 'dnd on {minutes}'], ['web.focus.status', null], ['web.focus.minutes', 50]]);
  assert.equal(r.body.settings.find((s) => s.key === 'web.focus.start').value, 'dnd on {minutes}');

  // The first brain save moves web.notes to web.brain, keeping its other keys.
  sets.length = 0;
  assert.equal((await call(`${url}/api/features/brain/settings`, 'POST', { values: { 'web.brain.root': '~/brain' } })).status, 200);
  assert.deepEqual(sets, [['web.brain', { root: '~/brain', exclude: ['drafts'] }]]);

  sets.length = 0;
  const bad = async (id, values) => (await call(`${url}/api/features/${id}/settings`, 'POST', { values })).status;
  assert.equal(await bad('focus', { 'web.brain.root': '/x' }), 400, 'not this feature\'s key');
  assert.equal(await bad('focus', { 'web.focus.minutes': 'soon' }), 400);
  assert.equal(await bad('focus', { 'web.focus.minutes': 9999 }), 400, 'the config check refuses it');
  assert.equal(await bad('focus', { 'web.focus.host': 'nowhere' }), 400, 'not a configured host');
  assert.equal(await bad('brain', { 'web.brain.root': 'relative' }), 400);
  assert.equal(await bad('nope', { x: 1 }), 404);
  assert.deepEqual(sets, []);
});
