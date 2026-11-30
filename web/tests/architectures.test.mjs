// Architecture maps (lib/architectures.mjs) and the viewer module (arch-viewer/index.mjs): config
// validation, the command line, builds (a fake runner, and one real /bin/sh run), the model and
// the page. Temp dirs only; no real config or checkouts.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { canonicalArchitectures, checkModel, commandLine, createArchitectures, parsePrRef, remoteSlug, validateArchitectures } from '../lib/architectures.mjs';
import { canvasData, renderPage } from '../arch-viewer/index.mjs';

const MODEL = {
  format: 'test',
  name: 'Shop',
  repos: [{ name: 'api', remote: 'acme/api', branch: 'main' }],
  groups: [{ id: 'People', title: 'People', parent: null }],
  elements: [
    { id: 'User', kind: 'actor', title: 'Shopper', group: 'People' },
    { id: 'Api', kind: 'service', title: 'API', repo: 'api', container: true },
    { id: 'Api.Orders', kind: 'component', title: 'Orders', parent: 'Api' },
    { id: 'Db', kind: 'datastore', title: 'Postgres' },
  ],
  entities: [{ id: 'Order', store: 'Db', links: [], title: 'Order' }],
  relations: [
    { source: 'User', target: 'Api.Orders', kind: 'call', title: 'places an order', contract: 'providers/api/orders' },
    { source: 'Api.Orders', target: 'Db', kind: 'data', title: 'stores orders' },
  ],
  flows: [],
  files: [{ file: 'api:arch/shop.plain' }],
  contracts: { 'providers/api/orders': { repo: 'api', path: 'docs/orders.md', branch: 'main' } },
};

function tmpdir(t) {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-arch-test-')));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

function setup(t, { architectures, run, gitRemote } = {}) {
  const home = tmpdir(t);
  fs.mkdirSync(path.join(home, 'shop', 'api'), { recursive: true });
  const configFile = path.join(home, 'config.json');
  const arch = architectures ?? [{ name: 'Shop', repos: ['~/shop/api'], central: '~/shop', map: 'tool map --out {out}', diff: 'tool diff {prs} --out {out}' }];
  fs.writeFileSync(configFile, JSON.stringify({ version: 1, self: 'workstation', keep: 'me', architectures: arch }));
  const calls = [];
  const sets = [];
  const cli = {
    configSet: async ({ key, value }) => {
      sets.push({ key, value });
      const raw = JSON.parse(fs.readFileSync(configFile, 'utf8'));
      raw[key] = value;
      fs.writeFileSync(configFile, JSON.stringify(raw));
    },
  };
  const a = createArchitectures({
    config: { self: 'workstation' },
    configFile,
    cli,
    home,
    stateDir: path.join(home, 'state'),
    gitRemote: gitRemote ?? (async () => 'git@github.com:Acme/API.git'),
    run:
      run ??
      (async (cmd, opts) => {
        calls.push({ cmd, opts });
        fs.writeFileSync(opts.env.FLEET_ARCH_OUT, JSON.stringify(opts.env.FLEET_ARCH_KIND === 'diff' ? { ...MODEL, diff: { title: 'x', counts: { added: 1, changed: 0, removed: 0 }, changes: [{}] } } : MODEL));
        opts.onOutput('built\n');
        return { code: 0, stdout: '' };
      }),
  });
  return { a, home, configFile, calls, sets };
}

const settle = async (a, id, opts) => {
  for (let i = 0; i < 200; i++) {
    const s = a.status(id, opts);
    if (s.state === 'ready' || s.state === 'error') return s;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('build did not settle');
};

test('remotes, PR refs and the command line', () => {
  assert.equal(remoteSlug('git@github.com:Acme/Api.git'), 'acme/api');
  assert.equal(remoteSlug('https://github.com/acme/web/'), 'acme/web');
  assert.equal(remoteSlug('https://gitlab.com/acme/web'), null);
  assert.deepEqual(parsePrRef('Acme/API#12'), { owner: 'Acme', repo: 'API', number: 12, ref: 'acme/api#12', url: 'https://github.com/Acme/API/pull/12' });
  assert.equal(parsePrRef('acme/api#12; rm -rf /'), null);
  assert.equal(commandLine("t diff {prs} --out {out}", { out: "/tmp/a b'c", prs: [parsePrRef('a/b#1'), parsePrRef('a/c#2')] }), "t diff 'https://github.com/a/b/pull/1' 'https://github.com/a/c/pull/2' --out '/tmp/a b'\\''c'");
});

test('validation: canonical shape, ids, paths, {prs}, unknown keys kept', () => {
  const ok = validateArchitectures([{ name: 'My Shop', repos: ['~/a', { path: '/b', remote: 'acme/b' }], map: 'm {out}', extra: 1 }]);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.list[0], { name: 'My Shop', id: 'my-shop', repos: [{ path: '~/a' }, { path: '/b', remote: 'acme/b' }], central: null, map: 'm {out}', diff: null, extra: 1 });
  const bad = validateArchitectures([{ name: 'A', repos: ['rel'], diff: 'no placeholder' }, { id: 'a', name: 'B' }]);
  assert.equal(bad.ok, false);
  assert.match(bad.errors.join('\n'), /must be absolute/);
  assert.match(bad.errors.join('\n'), /\{prs\}/);
  assert.match(bad.errors.join('\n'), /used twice/);
  assert.match(bad.errors.join('\n'), /map command, a diff command, or both/);
  assert.deepEqual(canonicalArchitectures('nope'), []);
  assert.throws(() => checkModel({ elements: [] }), /relations/);
});

test('describe: repos resolved with their remotes; summary for /api/fleet', async (t) => {
  const { a } = setup(t);
  const [shop] = await a.describe();
  assert.equal(shop.id, 'shop');
  assert.equal(shop.repos[0].exists, true);
  assert.equal(shop.repos[0].remote, 'acme/api');
  assert.deepEqual(await a.summary(), [{ id: 'shop', name: 'Shop', remotes: ['acme/api'], map: true, diff: true }]);
});

test('a map build: ensure starts it once, the model and the page come from it, it survives a restart', async (t) => {
  const { a, home, calls, configFile } = setup(t);
  assert.equal(a.status('shop', { kind: 'map' }).state, 'none');
  assert.equal(a.page('shop', { kind: 'map' }), null);
  assert.throws(() => a.model('shop'), /no map built yet/);
  a.status('shop', { kind: 'map', ensure: true });
  a.status('shop', { kind: 'map', ensure: true }); // no second build while one runs
  const s = await settle(a, 'shop', { kind: 'map' });
  assert.equal(s.state, 'ready', s.error);
  assert.equal(calls.length, 1);
  assert.match(calls[0].cmd, /^tool map --out '.+model\.json'$/);
  assert.equal(calls[0].opts.cwd, path.join(home, 'shop'));
  assert.equal(calls[0].opts.env.FLEET_ARCH_REPOS, path.join(home, 'shop', 'api'));
  assert.deepEqual(s.stats, { boxes: 5, relations: 2 });
  assert.equal(s.log, 'built\n');
  assert.equal(a.model('shop').name, 'Shop');
  const page = a.page('shop', { kind: 'map' });
  assert.match(page, /<title>Shop · architecture<\/title>/);
  assert.ok(!page.includes('/*__DATA__*/null'));
  // a new instance (a restart) reads the kept result
  const again = createArchitectures({ config: { self: 'workstation' }, configFile, home, stateDir: path.join(home, 'state'), run: async () => assert.fail('no build') });
  assert.equal(again.status('shop', { kind: 'map' }).state, 'ready');
  assert.equal(again.model('shop').elements.length, 4);
});

test('a diff build: PRs validated and sorted, rebuilt when their heads move', async (t) => {
  const { a, calls } = setup(t);
  assert.throws(() => a.status('shop', { kind: 'diff', prs: [] }), /at least one PR/);
  assert.throws(() => a.status('shop', { kind: 'diff', prs: ['nope'] }), /not a PR/);
  const opts = { kind: 'diff', prs: ['acme/web#2', 'Acme/API#1'], rev: 'r1' };
  const s0 = a.status('shop', { ...opts, ensure: true });
  assert.deepEqual(s0.prs, ['acme/api#1', 'acme/web#2']);
  const s = await settle(a, 'shop', opts);
  assert.equal(s.builtRev, 'r1');
  assert.equal(s.stats.changes, 1);
  assert.match(calls[0].cmd, /tool diff 'https:\/\/github.com\/Acme\/API\/pull\/1' 'https:\/\/github.com\/acme\/web\/pull\/2'/);
  a.status('shop', { ...opts, ensure: true }); // same heads: nothing
  assert.equal(calls.length, 1);
  a.status('shop', { ...opts, rev: 'r2', ensure: true });
  await settle(a, 'shop', { ...opts, rev: 'r2' });
  assert.equal(calls.length, 2);
});

test('a failed build keeps the output and says why; stdout works without {out}', async (t) => {
  const failing = setup(t, { run: async (cmd, o) => (o.onOutput('boom\n'), { code: 3, stdout: '' }) });
  failing.a.build('shop', { kind: 'map' });
  const s = await settle(failing.a, 'shop', { kind: 'map' });
  assert.equal(s.state, 'error');
  assert.match(s.error, /exit 3/);
  assert.equal(s.log, 'boom\n');
  const junk = setup(t, { run: async () => ({ code: 0, stdout: 'not json' }) });
  junk.a.build('shop', { kind: 'map' });
  assert.match((await settle(junk.a, 'shop', { kind: 'map' })).error, /no model JSON/);
  const stdout = setup(t, { run: async () => ({ code: 0, stdout: JSON.stringify(MODEL) }) });
  stdout.a.build('shop', { kind: 'map' });
  assert.equal((await settle(stdout.a, 'shop', { kind: 'map' })).state, 'ready');
});

test('a real /bin/sh build', async (t) => {
  const home = tmpdir(t);
  const modelFile = path.join(home, 'm.json');
  fs.writeFileSync(modelFile, JSON.stringify(MODEL));
  const configFile = path.join(home, 'config.json');
  fs.writeFileSync(configFile, JSON.stringify({ architectures: [{ id: 'shop', name: 'Shop', repos: [], map: `cp ${modelFile} {out} && echo copied` }] }));
  const a = createArchitectures({ config: { self: 'w' }, configFile, home, stateDir: path.join(home, 'state') });
  a.build('shop', { kind: 'map' });
  let s;
  for (let i = 0; i < 400 && !['ready', 'error'].includes((s = a.status('shop')).state); i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(s.state, 'ready', s.error);
  assert.equal(s.log, 'copied\n');
});

test('settings: a save goes through the CLI, junk is a 400 with every error', async (t) => {
  const { a, sets, configFile } = setup(t);
  await assert.rejects(a.put({ architectures: [{ name: '' }] }), (e) => e.status === 400 && e.errors.length > 0);
  const r = await a.put({ architectures: [{ name: 'Web', repos: ['~/shop/api'], map: 'm {out}' }] });
  assert.equal(r.saved, true);
  assert.equal(sets[0].key, 'architectures');
  const raw = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  assert.equal(raw.keep, 'me');
  assert.equal(raw.architectures[0].id, 'web');
  assert.throws(() => a.status('shop'), /no architecture "shop"/);
});

test('viewer: canvas data from a model, contract urls, the page self-contained', () => {
  const d = canvasData(MODEL);
  assert.equal(d.name, 'Shop');
  assert.equal(d.seed, null);
  assert.ok(d.nodes.some((n) => n.id === 'Api.Orders' && n.parent === 'Api'));
  assert.ok(d.nodes.some((n) => n.id === 'Order' && n.kind === 'entity' && n.parent === 'Db'));
  assert.equal(d.edges.length, 2);
  assert.equal(d.contracts['providers/api/orders'], 'https://github.com/acme/api/blob/main/docs/orders.md');
  const page = renderPage(d);
  assert.match(page, /<title>Shop · architecture<\/title>/);
  assert.ok(!page.includes('/*__LAYOUT__*/'));
  assert.ok(!/productive/i.test(page), 'the viewer names no company');
  // a diff model carries its summary through
  assert.equal(canvasData({ ...MODEL, diff: { title: 'T', changes: [] } }).diff.title, 'T');
});
