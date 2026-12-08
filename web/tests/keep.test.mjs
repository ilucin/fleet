import { test } from 'node:test';
import assert from 'node:assert/strict';

import { effectiveKeep, keepView, parseKeep } from '../lib/keep.mjs';
import { connectionsConfig, normalizeConfig } from '../lib/config.mjs';
import { createApi } from '../lib/api.mjs';
import { createHttpServer } from '../lib/app.mjs';

test('parseKeep: durations, forever, default, not given', () => {
  assert.equal(parseKeep(undefined), undefined);
  assert.equal(parseKeep(null), null);
  assert.equal(parseKeep('default'), null);
  assert.equal(parseKeep('forever'), 0);
  assert.equal(parseKeep('Forever'), 0);
  assert.equal(parseKeep('never'), 0, 'its older spelling');
  assert.equal(parseKeep('0'), 0);
  assert.equal(parseKeep(0), 0);
  assert.equal(parseKeep('30m'), 30);
  assert.equal(parseKeep('2h'), 120);
  assert.equal(parseKeep('1d2h'), 1560);
  assert.equal(parseKeep(90), 90);
  assert.throws(() => parseKeep('5m'), /keep must be/);
  assert.throws(() => parseKeep('31d'), /keep must be/);
  assert.throws(() => parseKeep('soon'), /keep must be/);
});

test('effectiveKeep / keepView: the own keep, else the default; 0 = never', () => {
  assert.equal(effectiveKeep({}, () => 60), 60);
  assert.equal(effectiveKeep({ keep: null }, 60), 60);
  assert.equal(effectiveKeep({ keep: 0 }, () => 60), 0);
  assert.equal(effectiveKeep({ keep: 15 }, () => 0), 15);
  assert.equal(effectiveKeep({}, () => 0), 0);
  assert.deepEqual(keepView({}, () => 60), { keep: null, sleepsAfter: 60 });
  assert.deepEqual(keepView({ keep: 0 }, () => 60), { keep: 0, sleepsAfter: null });
});

test('config: connections.keep defaults to 60, takes minutes or 0 / never, refuses the rest', () => {
  assert.deepEqual(connectionsConfig(undefined), { keep: 60 });
  assert.deepEqual(connectionsConfig({ keep: 30 }), { keep: 30 });
  assert.deepEqual(connectionsConfig({ keep: 0 }), { keep: 0 });
  assert.deepEqual(connectionsConfig({ keep: 'never' }), { keep: 0 });
  assert.throws(() => connectionsConfig({ keep: 5 }), /connections.keep must be/);
  assert.throws(() => connectionsConfig({ keep: '1h' }), /connections.keep must be/);
  assert.throws(() => connectionsConfig([]), /must be an object/);
  assert.equal(normalizeConfig({ self: 'shed' }, { env: {} }).connections.keep, 60);
});

test('HTTP: /api/connections/settings reads keep; PUT writes it here and on every other bridge server', async (t) => {
  const sets = { a: [], b: [] };
  const urls = {};
  const start = async (k, raw) => {
    const config = normalizeConfig(raw, { env: {}, home: '/home/tester' });
    const fleet = { localHost: async () => ({ name: raw.self, ok: true, sessions: [] }) };
    const cli = { configSet: async (x) => void sets[k].push(x) };
    const api = createApi({ config, fleet, backend: {}, transcripts: {}, spawner: {}, cli, warmFleet: false });
    t.after(() => api.stop());
    const server = createHttpServer({ handleApi: api, uiDir: null });
    await new Promise((res) => server.listen(0, '127.0.0.1', res));
    t.after(() => server.close());
    urls[k] = `http://127.0.0.1:${server.address().port}`;
    return config;
  };
  const cfgB = await start('b', { self: 'hub', github: { host: 'hub' } });
  const cfgA = await start('a', { self: 'laptop', hosts: { hub: { web: urls.b } }, github: { host: 'hub' }, connections: { keep: 20 } });
  const call = async (u, method = 'GET', body) => {
    const res = await fetch(u, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() };
  };
  const got = await call(`${urls.a}/api/connections/settings`);
  assert.equal(got.body.keep, 20);
  assert.equal(got.body.defaultKeep, 60);
  assert.deepEqual(got.body.bridges, ['hub']);
  const put = await call(`${urls.a}/api/connections/settings`, 'PUT', { keep: '2h' });
  assert.equal(put.status, 200, JSON.stringify(put.body));
  assert.equal(put.body.keep, 120);
  assert.equal(put.body.failed, undefined);
  assert.deepEqual(sets.a, [{ key: 'connections.keep', value: 120, configFile: null }]);
  assert.deepEqual(sets.b.map((x) => [x.key, x.value]), [['connections.keep', 120]]);
  assert.equal(cfgA.connections.keep, 120);
  assert.equal(cfgB.connections.keep, 120);
  assert.equal((await call(`${urls.a}/api/connections/settings`, 'PUT', { keep: 'never' })).body.keep, 0);
  assert.equal((await call(`${urls.a}/api/connections/settings`, 'PUT', { keep: null })).body.keep, 60);
  assert.equal((await call(`${urls.a}/api/connections/settings`, 'PUT', { keep: '1m' })).status, 400);
  assert.equal((await call(`${urls.a}/api/connections/settings`, 'PUT', {})).status, 400);
});
