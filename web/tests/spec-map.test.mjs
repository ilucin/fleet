// The spec map: PlainLang modules → a graph of modules and concepts, base against head, across
// repos (lib/spec-map.mjs), its source in the differ (plainAll) and the …/spec-map route.
// Fixtures are invented (a toy shop), never real specs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createApi } from '../lib/api.mjs';
import { createHttpServer } from '../lib/app.mjs';
import { normalizeConfig } from '../lib/config.mjs';
import { createDiffer, parseCatFileBatch } from '../lib/diff.mjs';
import { run } from '../lib/run.mjs';
import { SPEC_MAP_VERSION, buildSpecMap, mentions, parseModule, repoIds } from '../lib/spec-map.mjs';
import { AnnotationError, applyPatch, createSpecMapAnnotations, emptyLayer, mergeAnnotations, validatePatch } from '../lib/spec-map-annotations.mjs';

const CATALOG = `---
description: The products a shop sells.
exported_concepts: [":Product:", ":Price:"]
---

***definitions***

- :Product: is an item for sale, with a :Price:.

- :Price: is an amount in \`EUR\` cents.

***functional specs***

- Every :Product: has a :Price: above zero.
`;

const ORDERS_BASE = `---
description: Orders.
import:
  - catalog
---

***definitions***

- :Order: is a list of :Product: lines.

- :Coupon: is a code that lowers the total.

***functional specs***

- An :Order: totals the :Price: of its lines.
`;

const ORDERS_HEAD = `---
description: Orders.
import:
  - catalog
requires:
  - catalog
---

***definitions***

- :Order: is a list of :Product: lines and an optional :Discount:.
  - It is placed by a :Customer:.

- :Discount: is a share of the total, at most 50%.

***functional specs***

- An :Order: totals the :Price: of its lines.

  ***acceptance tests***
  - An :Order: with no lines totals 0.

- A :Discount: lowers the total of an :Order:.
`;

// The second repo: its specs mention :Order:, which only the first one defines.
const CHECKOUT_BASE = `***definitions***

- :Customer: is a person with an account.

***functional specs***

- A :Customer: sees their cart.
`;
const CHECKOUT_HEAD = `***definitions***

- :Customer: is a person with an account.

***functional specs***

- A :Customer: sees their cart.
- A :Customer: places an :Order: from the cart.
`;

const fixture = () => [
  {
    id: 'acme/shop-api',
    label: 'shop-api',
    remote: 'acme/shop-api',
    branch: 'discounts',
    base: { ref: 'origin/main', sha: 'b'.repeat(40) },
    pr: null,
    plain: {
      base: [
        { path: 'specs/catalog.plain', text: CATALOG },
        { path: 'specs/orders.plain', text: ORDERS_BASE },
      ],
      head: [
        { path: 'specs/catalog.plain', text: CATALOG },
        { path: 'specs/orders.plain', text: ORDERS_HEAD },
      ],
    },
  },
  {
    id: 'acme/shop-web',
    label: 'shop-web',
    remote: 'acme/shop-web',
    branch: 'place-order',
    base: { ref: 'origin/main', sha: 'c'.repeat(40) },
    pr: null,
    plain: { base: [{ path: 'checkout.plain', text: CHECKOUT_BASE }], head: [{ path: 'checkout.plain', text: CHECKOUT_HEAD }] },
  },
];

const byId = (list) => Object.fromEntries(list.map((x) => [x.id, x]));

test('mentions: concept names in order, once each, never inside code spans', () => {
  assert.deepEqual(mentions('A :Order: of :Product: and :Order: again, `:NotThis:` and 10:30:00.'), ['Order', 'Product']);
  assert.deepEqual(mentions(':FieldsMap:: a map'), ['FieldsMap']);
});

test('parseModule: frontmatter lists, definitions with their sub-bullets, uses per spec', () => {
  const m = parseModule(ORDERS_HEAD);
  assert.equal(m.description, 'Orders.');
  assert.deepEqual(m.import, [{ name: 'catalog', line: 4 }]);
  assert.deepEqual(m.requires, [{ name: 'catalog', line: 6 }]);
  assert.deepEqual(
    m.concepts.map((c) => [c.name, c.line]),
    [
      ['Order', 11],
      ['Discount', 14],
    ],
  );
  assert.match(m.concepts[0].text, /placed by a :Customer:/);
  assert.deepEqual(m.specs, ['#1', '#2']);
  assert.deepEqual(
    m.uses.map((u) => `${u.where}:${u.name}`),
    ['#1:Order', '#1:Price', '#1:Order', '#2:Discount', '#2:Order'],
  );
  // `> spec: §x` marks name the specs instead of positions; inline exported lists.
  const e = parseModule('---\nexported_concepts: [":A:"]\n---\n***functional specs***\n\n> spec: §2.1\n- Uses :A:.\n');
  assert.deepEqual(e.exported, ['A']);
  assert.deepEqual(e.uses, [{ name: 'A', line: 7, where: '§2.1' }]);
});

test('buildSpecMap: nodes and edges marked base against head, a cross-repo edge, deterministic', () => {
  const map = buildSpecMap(fixture());
  assert.equal(map.version, SPEC_MAP_VERSION);
  const nodes = byId(map.nodes);
  const edges = byId(map.edges);

  assert.equal(nodes['m:acme/shop-api:specs/catalog'].status, 'same');
  assert.equal(nodes['m:acme/shop-api:specs/orders'].status, 'changed');
  assert.equal(nodes['c:acme/shop-api:Product'].status, 'same');
  assert.equal(nodes['c:acme/shop-api:Order'].status, 'changed');
  assert.equal(nodes['c:acme/shop-api:Order'].oldText, 'is a list of :Product: lines.');
  assert.equal(nodes['c:acme/shop-api:Discount'].status, 'added');
  assert.equal(nodes['c:acme/shop-api:Coupon'].status, 'removed');
  assert.deepEqual(nodes['c:acme/shop-api:Coupon'].at, { path: 'specs/orders.plain', line: 11, side: 'base' });
  assert.deepEqual(nodes['c:acme/shop-api:Discount'].at, { path: 'specs/orders.plain', line: 14, side: 'head' });
  assert.equal(nodes['c:acme/shop-api:Price'].exported, true);
  assert.equal(nodes['c:acme/shop-api:Order'].module, 'm:acme/shop-api:specs/orders');
  assert.deepEqual(nodes['m:acme/shop-api:specs/orders'].stats, { concepts: 2, specs: 2 });

  assert.equal(edges['defines:m:acme/shop-api:specs/orders>c:acme/shop-api:Discount'].status, 'added');
  assert.equal(edges['refers:c:acme/shop-api:Order>c:acme/shop-api:Product'].status, 'same');
  assert.equal(edges['refers:c:acme/shop-api:Order>c:acme/shop-api:Discount'].status, 'added');
  assert.equal(edges['imports:m:acme/shop-api:specs/orders>m:acme/shop-api:specs/catalog'].status, 'same');
  assert.equal(edges['requires:m:acme/shop-api:specs/orders>m:acme/shop-api:specs/catalog'].status, 'added');
  assert.deepEqual(edges['uses:m:acme/shop-api:specs/orders>c:acme/shop-api:Order'].via, ['#1', '#2']);
  assert.equal(edges['uses:m:acme/shop-api:specs/orders>c:acme/shop-api:Order'].status, 'changed', 'used by one more spec');

  // :Customer: is defined only in shop-web; :Order: only in shop-api: cross-repo both ways.
  const fromApi = edges['refers:c:acme/shop-api:Order>c:acme/shop-web:Customer'];
  assert.equal(fromApi.crossRepo, true);
  assert.equal(fromApi.status, 'added');
  const fromWeb = edges['uses:m:acme/shop-web:checkout>c:acme/shop-api:Order'];
  assert.equal(fromWeb.crossRepo, true);
  assert.equal(fromWeb.status, 'added');
  assert.deepEqual(fromWeb.via, ['#2']);
  assert.equal(edges['uses:m:acme/shop-web:checkout>c:acme/shop-web:Customer'].crossRepo, false);
  assert.ok(map.edges.every((e) => e.source === 'spec') && map.nodes.every((n) => n.source === 'spec'));

  assert.deepEqual(
    map.repos.map((r) => [r.id, r.modules, r.concepts]),
    [
      ['acme/shop-api', 2, 5],
      ['acme/shop-web', 1, 1],
    ],
  );
  assert.equal(map.stats.crossRepo, 2);

  // Sorted ids; the same input (in any file order) is byte-identical.
  assert.deepEqual(
    map.nodes.map((n) => n.id),
    map.nodes.map((n) => n.id).slice().sort(),
  );
  const shuffled = fixture();
  shuffled[0].plain.head.reverse();
  shuffled[0].plain.base.reverse();
  assert.equal(JSON.stringify(buildSpecMap(shuffled)), JSON.stringify(map));
});

test('buildSpecMap: a concept defined in both repos stays per repo; failed entries are listed', () => {
  const both = fixture();
  both[1].plain.head.push({ path: 'order.plain', text: '***definitions***\n\n- :Order: is what the web shows.\n' });
  both.push({ id: 'acme/gone', label: 'gone', error: 'no such worktree' });
  const map = buildSpecMap(both);
  const edges = byId(map.edges);
  assert.equal(edges['uses:m:acme/shop-web:checkout>c:acme/shop-web:Order'].crossRepo, false, 'its own definition wins');
  assert.equal(edges['uses:m:acme/shop-web:checkout>c:acme/shop-api:Order'], undefined, 'no edge across');
  assert.deepEqual(map.repos.at(-1), { id: 'acme/gone', label: 'gone', remote: null, branch: null, base: null, pr: null, error: 'no such worktree' });
});

test('repoIds: the remote, else the label; a clash gets #2', () => {
  assert.deepEqual(repoIds([{ remote: 'a/b', label: 'x' }, { remote: null, label: 'wt/one' }, { remote: 'a/b', label: 'y' }]), ['a/b', 'wt/one', 'a/b#2']);
});

test('parseCatFileBatch: blobs by sha, missing ones skipped, multi-byte text intact', () => {
  const body = Buffer.from('é\n', 'utf8');
  const buf = Buffer.concat([Buffer.from(`${'a'.repeat(40)} blob ${body.length}\n`), body, Buffer.from(`\n${'b'.repeat(40)} missing\n`)]);
  assert.deepEqual(parseCatFileBatch(buf), [['a'.repeat(40), 'é\n']]);
});

function repo(t, prefix = 'fleet-specmap-') {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 't@example.com',
    GIT_COMMITTER_NAME: 't',
    GIT_COMMITTER_EMAIL: 't@example.com',
  };
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { env, encoding: 'utf8' });
  const write = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  };
  git('init', '-q', '-b', 'main');
  return { dir, git, write };
}

/** Two checkouts on a branch each: the shop's API specs and its web specs, changed since main. */
function twoRepos(t) {
  const api = repo(t);
  api.write('specs/catalog.plain', CATALOG);
  api.write('specs/orders.plain', ORDERS_BASE);
  api.git('add', '-A');
  api.git('commit', '-qm', 'base');
  api.git('checkout', '-qb', 'discounts');
  api.write('specs/orders.plain', ORDERS_HEAD);
  api.git('commit', '-qam', 'discounts');
  const web = repo(t);
  web.write('checkout.plain', CHECKOUT_BASE);
  web.write('README.md', 'x\n');
  web.git('add', '-A');
  web.git('commit', '-qm', 'base');
  web.git('checkout', '-qb', 'place-order');
  web.write('checkout.plain', CHECKOUT_HEAD); // uncommitted: the live worktree counts
  return { api, web };
}

test('differ.plainAll: every .plain file at the base and at the head; since → unchanged', async (t) => {
  const { api, web } = twoRepos(t);
  const differ = createDiffer({ run, home: '/nonexistent-home' });
  const all = await differ.plainAll([api.dir, web.dir]);
  assert.equal(all.unchanged, false);
  const [a, w] = all.repos;
  assert.deepEqual(a.plain.base.map((f) => f.path), ['specs/catalog.plain', 'specs/orders.plain']);
  assert.equal(a.plain.base[1].text, ORDERS_BASE);
  assert.equal(a.plain.head[1].text, ORDERS_HEAD);
  assert.equal(w.plain.head[0].text, CHECKOUT_HEAD);
  assert.deepEqual(await differ.plainAll([api.dir, web.dir], { since: all.fingerprint }), { fingerprint: all.fingerprint, unchanged: true });
  web.write('checkout.plain', CHECKOUT_BASE);
  assert.notEqual((await differ.plainAll([api.dir, web.dir], { since: all.fingerprint })).fingerprint, all.fingerprint);
});

test('HTTP: …/spec-map — both checkouts of the session as one graph, cheap polling, ?root=', async (t) => {
  const { api: apiRepo, web } = twoRepos(t);
  const id = 'aaaaaaaa-0000-0000-0000-000000000002';
  const config = normalizeConfig({ self: 'laptop' }, { env: {}, home: '/home/tester' });
  const fleet = { localHost: async () => ({ name: 'laptop', ok: true, sessions: [{ session_id: id, cwd: apiRepo.dir, status: 'idle', backend: 'tmux' }] }) };
  const touched = { get: async () => ({ version: '1', paths: [], worked: [path.join(web.dir, 'checkout.plain')] }) };
  const api = createApi({ config, fleet, backend: {}, transcripts: {}, spawner: {}, differ: createDiffer({ run, home: '/nonexistent-home' }), touched, warmFleet: false });
  t.after(() => api.stop());
  const server = createHttpServer({ handleApi: api, uiDir: null });
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}/api/hosts/laptop/sessions/aaaaaaaa/spec-map`;
  const res = await fetch(base);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.version, 1);
  assert.equal(body.unchanged, false);
  // No GitHub remote: repos are named by their labels (the cwd's own checkout by its ~ path).
  assert.equal(body.repos.length, 2);
  const [apiId, webId] = body.repos.map((r) => r.id);
  assert.deepEqual(
    body.repos.map((r) => [r.branch, r.modules, r.concepts, r.source]),
    [
      ['discounts', 2, 5, 'worktree'],
      ['place-order', 1, 1, 'worktree'],
    ],
  );
  const edges = byId(body.edges);
  const cross = edges[`uses:m:${webId}:checkout>c:${apiId}:Order`];
  assert.equal(cross.crossRepo, true);
  assert.equal(cross.status, 'added');
  assert.equal(byId(body.nodes)[`c:${apiId}:Discount`].status, 'added');
  // Byte-identical on a second build; `since` answers unchanged.
  const again = await (await fetch(base)).text();
  assert.equal(again, JSON.stringify(body));
  assert.deepEqual(await (await fetch(`${base}?since=${body.fingerprint}`)).json(), { host: 'laptop', id, version: 1, fingerprint: body.fingerprint, unchanged: true });
  // ?root=: just that checkout (a mention of :Order: now resolves nowhere).
  const one = await (await fetch(`${base}?root=${encodeURIComponent(web.dir)}`)).json();
  assert.equal(one.repos.length, 1);
  assert.ok(!one.edges.some((e) => e.crossRepo));
  assert.equal((await fetch(`${base}?root=%2F`)).status, 400);
  assert.equal((await fetch(base, { method: 'POST' })).status, 405);
});

// --- the agent layer (lib/spec-map-annotations.mjs) ------------------------------------------

const AGENT = 'bbbbbbbb-0000-0000-0000-000000000009';
const OTHER = 'cccccccc-0000-0000-0000-000000000003';

test('validatePatch: slugs, kinds, references, unknown fields and sizes are refused with a reason', () => {
  const ok = validatePatch({ author: AGENT, upsert: { nodes: [{ id: 'orders-table', kind: 'table', name: 'orders', why: '  stored\n here ' }] }, remove: { edges: ['ae:old'] } });
  assert.equal(ok.upsert.nodes[0].why, 'stored here');
  assert.deepEqual(ok.remove.edges, ['old']);
  const bad = (body, re) => assert.throws(() => validatePatch(body), (err) => err instanceof AnnotationError && err.status === 400 && re.test(err.message));
  bad({ upsert: {} }, /author/);
  bad({ author: AGENT }, /nothing to do/);
  bad({ author: AGENT, upsert: { nodes: [{ id: 'x y', kind: 'table', name: 'n' }] } }, /slug/);
  bad({ author: AGENT, upsert: { nodes: [{ id: 'x', kind: 'database', name: 'n' }] } }, /kind must be one of/);
  bad({ author: AGENT, upsert: { nodes: [{ id: 'x', kind: 'table', name: 'n', colour: 'red' }] } }, /unknown field "colour"/);
  bad({ author: AGENT, upsert: { edges: [{ id: 'e', from: 'Order', to: 'a:x', label: 'l' }] } }, /must be an id from the map/);
  bad({ author: AGENT, upsert: { edges: [{ id: 'e', from: 'a:x', to: 'a:x', label: 'l' }] } }, /same node/);
  bad({ author: AGENT, upsert: { notes: [{ id: 'n', on: 'c:r:X', text: 'x'.repeat(601) }] } }, /longer than 600/);
  bad({ author: AGENT, upsert: { groups: [{ id: 'g', label: 'G', members: [] }] } }, /non-empty/);
  bad({ author: AGENT, upsert: { nodes: [{ id: 'x', kind: 'table', name: 'a' }, { id: 'x', kind: 'table', name: 'b' }] } }, /twice/);
  bad({ author: AGENT, upsert: { tables: [] } }, /unknown kind "tables"/);
  bad({ author: AGENT, upsert: { nodes: Array.from({ length: 301 }, (_, i) => ({ id: `n${i}`, kind: 'table', name: 'n' })) } }, /at most 300/);
  // A note may sit on a spec edge.
  assert.equal(validatePatch({ author: AGENT, upsert: { notes: [{ id: 'n', on: 'uses:m:r:a>c:r:B', text: 't' }] } }).upsert.notes[0].on, 'uses:m:r:a>c:r:B');
});

test('applyPatch: upsert keeps createdAt, an item belongs to its author (force takes it over), replace clears own items', () => {
  const p = (body) => validatePatch({ author: AGENT, ...body });
  let { layer, changed } = applyPatch(emptyLayer('s'), p({ upsert: { nodes: [{ id: 'b', kind: 'service', name: 'B' }, { id: 'a', kind: 'table', name: 'A' }] } }), 10);
  assert.equal(changed, 2);
  assert.deepEqual(layer.nodes.map((n) => [n.id, n.author, n.source, n.createdAt]), [
    ['a', AGENT, 'agent', 10],
    ['b', AGENT, 'agent', 10],
  ]);
  ({ layer } = applyPatch(layer, p({ upsert: { nodes: [{ id: 'a', kind: 'table', name: 'A2' }] } }), 20));
  assert.deepEqual([layer.nodes[0].name, layer.nodes[0].createdAt, layer.nodes[0].updatedAt], ['A2', 10, 20]);
  const theirs = validatePatch({ author: OTHER, remove: { nodes: ['a'] } });
  assert.throws(() => applyPatch(layer, theirs, 30), (err) => err.status === 409 && /belongs to/.test(err.message));
  assert.equal(applyPatch(layer, { ...theirs, force: true }, 30).layer.nodes.length, 1);
  assert.equal(applyPatch(layer, p({ replace: true }), 30).layer.nodes.length, 0);
});

test('mergeAnnotations: agent items join the map apart, notes attach, dangling items are listed not drawn', () => {
  const map = buildSpecMap(fixture());
  let layer = emptyLayer('s');
  ({ layer } = applyPatch(
    layer,
    validatePatch({
      author: AGENT,
      upsert: {
        nodes: [{ id: 'orders-table', kind: 'table', name: 'orders', repo: 'acme/shop-api', status: 'added', why: 'Orders are stored.' }],
        edges: [
          { id: 'order-stored', from: 'c:acme/shop-api:Order', to: 'a:orders-table', label: 'stored in' },
          { id: 'gone', from: 'c:acme/shop-api:Basket', to: 'a:orders-table', label: 'was' },
        ],
        notes: [
          { id: 'n1', on: 'c:acme/shop-api:Discount', text: 'Capped at half.' },
          { id: 'n2', on: 'c:acme/shop-api:Nope', text: 'x' },
        ],
        groups: [{ id: 'ordering', label: 'Ordering', kind: 'bounded-context', members: ['c:acme/shop-api:Order', 'a:orders-table', 'c:acme/shop-api:Basket'] }],
      },
    }),
    5,
  ));
  const m = mergeAnnotations(map, { ...layer, rev: 1 });
  const nodes = byId(m.nodes);
  assert.equal(nodes['a:orders-table'].source, 'agent');
  assert.equal(nodes['a:orders-table'].at, null);
  assert.equal(nodes['a:orders-table'].status, 'added');
  assert.equal(nodes['a:orders-table'].author, AGENT);
  assert.deepEqual(nodes['c:acme/shop-api:Discount'].notes.map((n) => n.text), ['Capped at half.']);
  assert.equal(map.nodes.find((n) => n.id === 'c:acme/shop-api:Discount').notes, undefined, 'the input map is not changed');
  const e = byId(m.edges)['ae:order-stored'];
  assert.deepEqual([e.kind, e.label, e.source, e.crossRepo], ['agent', 'stored in', 'agent', false]);
  assert.ok(!byId(m.edges)['ae:gone']);
  assert.deepEqual(m.groups.map((g) => [g.id, g.members, g.missing]), [['g:ordering', ['a:orders-table', 'c:acme/shop-api:Order'], ['c:acme/shop-api:Basket']]]);
  assert.deepEqual(
    m.annotations.dangling.map((d) => [d.type, d.id, d.missing]),
    [
      ['edge', 'ae:gone', ['c:acme/shop-api:Basket']],
      ['group', 'g:ordering', ['c:acme/shop-api:Basket']],
      ['note', 'n:n2', ['c:acme/shop-api:Nope']],
    ],
  );
  assert.deepEqual(m.annotations.counts, { groups: 1, nodes: 1, edges: 2, notes: 2 });
  assert.deepEqual(m.annotations.authors, [AGENT]);
  assert.deepEqual(m.stats, map.stats, 'stats stay the specs’ own');
  assert.equal(JSON.stringify(mergeAnnotations(map, { ...layer, rev: 1 })), JSON.stringify(m), 'deterministic');
  // No layer: the map plus an empty annotations block.
  const bare = mergeAnnotations(map, null);
  assert.equal(bare.nodes.length, map.nodes.length);
  assert.deepEqual(bare.groups, []);
  assert.equal(bare.annotations.rev, 0);
});

test('createSpecMapAnnotations: one 0600 file per session, rev counts writes, enrich remembered', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-specmap-ann-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let clock = 100;
  const store = createSpecMapAnnotations({ dir: path.join(dir, 'spec-maps'), now: () => clock++ });
  const sid = 'aaaaaaaa-0000-0000-0000-000000000002';
  assert.deepEqual(await store.read(sid), emptyLayer(sid));
  const r = await store.patch(sid, { author: AGENT, upsert: { nodes: [{ id: 'q', kind: 'queue', name: 'events' }] } });
  assert.equal(r.changed, 1);
  assert.equal(r.layer.rev, 1);
  // A no-op patch does not bump rev.
  assert.equal((await store.patch(sid, { author: AGENT, remove: { nodes: ['nothing'] } })).layer.rev, 1);
  const file = path.join(dir, 'spec-maps', `${sid}.json`);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
  const e = await store.setEnrich(sid, { host: 'workstation', tmuxSession: 'enrich-1' });
  assert.deepEqual(e.enrich, { host: 'workstation', session: null, tmuxSession: 'enrich-1', startedAt: e.enrich.startedAt });
  assert.equal(e.rev, 2);
  await assert.rejects(store.setEnrich(sid, { host: 'workstation' }), /session and\/or tmuxSession/);
  await assert.rejects(store.read('../x'), /invalid session id/);
  // Concurrent patches serialize (no lost write).
  await Promise.all(Array.from({ length: 5 }, (_, i) => store.patch(sid, { author: AGENT, upsert: { notes: [{ id: `n${i}`, on: 'a:q', text: 't' }] } })));
  assert.equal((await store.read(sid)).notes.length, 5);
});

test('differ.plainAll reuses the diff poll’s fresh snapshot (no second write-tree)', async (t) => {
  const { api, web } = twoRepos(t);
  let writes = 0;
  let clock = 1000;
  const counting = (bin, args, opts) => {
    if (args.includes('write-tree')) writes++;
    return run(bin, args, opts);
  };
  const differ = createDiffer({ run: counting, home: '/nonexistent-home', now: () => clock });
  await differ.diffAll([api.dir, web.dir]);
  assert.equal(writes, 2);
  await differ.plainAll([api.dir, web.dir]);
  assert.equal(writes, 2, 'reused');
  clock += 10_000;
  await differ.plainAll([api.dir, web.dir]);
  assert.equal(writes, 4, 'too old: a fresh one');
  await differ.plainAll([api.dir, web.dir]);
  assert.equal(writes, 6, 'plainAll keeps none of its own');
});

test('HTTP: …/spec-map/annotations — write, read back merged, fingerprint moves, errors; …/enrich', async (t) => {
  const { api: apiRepo, web } = twoRepos(t);
  const id = 'aaaaaaaa-0000-0000-0000-000000000002';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-specmap-ann-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = normalizeConfig({ self: 'laptop' }, { env: {}, home: '/home/tester' });
  const fleet = { localHost: async () => ({ name: 'laptop', ok: true, sessions: [{ session_id: id, cwd: apiRepo.dir, status: 'idle', backend: 'tmux' }] }) };
  const touched = { get: async () => ({ version: '1', paths: [], worked: [path.join(web.dir, 'checkout.plain')] }) };
  const api = createApi({ config, fleet, backend: {}, transcripts: {}, spawner: {}, differ: createDiffer({ run, home: '/nonexistent-home' }), touched, specMapAnnotations: createSpecMapAnnotations({ dir }), warmFleet: false });
  t.after(() => api.stop());
  const server = createHttpServer({ handleApi: api, uiDir: null });
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}/api/hosts/laptop/sessions/aaaaaaaa/spec-map`;
  const post = (body) => fetch(`${base}/annotations`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const first = await (await fetch(base)).json();
  assert.equal(first.annotations.rev, 0);
  assert.deepEqual(first.groups, []);
  const apiId = first.repos[0].id;
  const r = await post({ author: AGENT, upsert: { nodes: [{ id: 'orders-table', kind: 'table', name: 'orders', repo: apiId }], edges: [{ id: 'stored', from: `c:${apiId}:Order`, to: 'a:orders-table', label: 'stored in' }, { id: 'typo', from: `c:${apiId}:Ordr`, to: 'a:orders-table', label: 'x' }] } });
  assert.equal(r.status, 200);
  const rb = await r.json();
  assert.equal(rb.rev, 1);
  assert.deepEqual(rb.counts, { groups: 0, nodes: 1, edges: 2, notes: 0 });
  assert.deepEqual(rb.dangling.map((d) => d.id), ['ae:typo'], 'the write says what does not resolve');
  // The old fingerprint is no longer current: the poller gets the merged map.
  const next = await (await fetch(`${base}?since=${first.fingerprint}`)).json();
  assert.equal(next.unchanged, false);
  assert.notEqual(next.fingerprint, first.fingerprint);
  assert.equal(byId(next.nodes)['a:orders-table'].source, 'agent');
  assert.equal(byId(next.edges)['ae:stored'].label, 'stored in');
  assert.deepEqual((await (await fetch(`${base}?since=${next.fingerprint}`)).json()).unchanged, true);
  // The raw layer.
  const raw = await (await fetch(`${base}/annotations`)).json();
  assert.deepEqual(raw.nodes.map((n) => n.id), ['orders-table']);
  // Errors: a bad body (400), another author's item (409), wrong methods (405).
  const bad = await post({ author: AGENT, upsert: { nodes: [{ id: 'x', kind: 'nope', name: 'n' }] } });
  assert.equal(bad.status, 400);
  assert.match((await bad.json()).error, /kind must be one of/);
  assert.equal((await post({ author: OTHER, remove: { nodes: ['orders-table'] } })).status, 409);
  assert.equal((await fetch(`${base}/annotations`, { method: 'PUT' })).status, 405);
  assert.equal((await fetch(`${base}/enrich`, { method: 'GET' })).status, 405);
  // The enrich session: remembered, shown in the map's annotations.
  const en = await fetch(`${base}/enrich`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ host: 'laptop', tmuxSession: 'enrich-shop', session: AGENT }) });
  assert.equal(en.status, 200);
  const withEnrich = await (await fetch(base)).json();
  assert.deepEqual([withEnrich.annotations.enrich.session, withEnrich.annotations.enrich.tmuxSession], [AGENT, 'enrich-shop']);
  assert.equal((await fetch(`${base}/enrich`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: '{"host":"laptop"}' })).status, 400);
});

test('buildSpecMap: broken imports / requires are flagged; skipped files listed; non-ASCII names', () => {
  const mod = (fm, body) => `---\n${fm}---\n\n***definitions***\n\n${body}\n`;
  const map = buildSpecMap([
    {
      id: 'acme/x',
      label: 'x',
      plain: {
        base: [
          { path: 'a.plain', text: mod('import:\n  - gone\n', '- :Alpha: uses :Čvor:.') },
          { path: 'gone.plain', text: mod('', '- :Gone: is removed.') },
          { path: 'čvorovi.plain', text: mod('', '- :Čvor: je čvor.') },
        ],
        head: [
          { path: 'a.plain', text: mod('import:\n  - gone\nrequires:\n  - never-was\n', '- :Alpha: uses :Čvor:.') },
          { path: 'čvorovi.plain', text: mod('', '- :Čvor: je čvor.') },
        ],
      },
      truncated: true,
      skipped: [{ path: 'huge.plain', bytes: 600000, reason: 'size', side: 'head' }],
    },
  ]);
  const nodes = Object.fromEntries(map.nodes.map((n) => [n.id, n]));
  assert.deepEqual(nodes['m:acme/x:a'].broken, [
    { kind: 'imports', name: 'gone', line: 3, target: 'm:acme/x:gone' },
    { kind: 'requires', name: 'never-was', line: 5, target: null },
  ]);
  const e = map.edges.find((x) => x.id === 'imports:m:acme/x:a>m:acme/x:gone');
  assert.equal(e.status, 'removed');
  assert.equal(e.broken, true);
  assert.equal(map.stats.broken, 2);
  assert.ok(nodes['c:acme/x:Čvor'], 'a non-ASCII concept is a node');
  assert.ok(map.edges.some((x) => x.id === 'refers:c:acme/x:Alpha>c:acme/x:Čvor'));
  assert.deepEqual(map.repos[0].skipped, [{ path: 'huge.plain', bytes: 600000, reason: 'size', side: 'head' }]);
  assert.equal(nodes['m:acme/x:čvorovi'].broken, undefined);
});

test('createSpecMapAnnotations: a corrupt file reads as an empty layer that says so; a write sets it aside', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-specmap-bad-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createSpecMapAnnotations({ dir, now: () => 4242 });
  const sid = 'aaaaaaaa-0000-0000-0000-000000000003';
  const file = path.join(dir, `${sid}.json`);
  fs.writeFileSync(file, '{"rev": 3, "nodes": [');
  const bad = await store.read(sid);
  assert.equal(bad.rev, 0);
  assert.match(bad.corrupt.error, /not valid JSON/);
  const merged = mergeAnnotations({ nodes: [], edges: [], repos: [] }, bad);
  assert.match(merged.annotations.corrupt.error, /not valid JSON/);
  // A no-op patch leaves it alone; a real one moves it aside and starts anew.
  assert.ok((await store.patch(sid, { author: AGENT, remove: { nodes: ['x'] } })).layer.corrupt);
  assert.equal(fs.readFileSync(file, 'utf8'), '{"rev": 3, "nodes": [');
  const r = await store.patch(sid, { author: AGENT, upsert: { nodes: [{ id: 'q', kind: 'queue', name: 'q' }] } });
  assert.equal(r.layer.rev, 1);
  assert.equal(r.layer.corrupt, undefined);
  assert.equal(fs.readFileSync(`${file}.corrupt-4242`, 'utf8'), '{"rev": 3, "nodes": [');
  assert.equal((await store.read(sid)).nodes.length, 1);
  fs.writeFileSync(file, '[1]');
  assert.ok((await store.read(sid)).corrupt, 'not an object counts as corrupt too');
});

test('buildSpecMap: the plain-tools providers convention — self, a reviewed provider, one outside, broken', () => {
  const mod = (fm, body) => `---\ndescription: ${body.split(':')[1] ?? 'x'} module.\n${fm}---\n\n***definitions***\n\n${body}\n`;
  const meta = (self, providers) => [
    { path: 'plain/plain.config.json', text: JSON.stringify({ self, definitionOrder: true }) },
    { path: 'plain/providers/providers.json', text: JSON.stringify(providers) },
  ];
  const agentFiles = [
    { path: 'plain/internal/core.plain', text: mod('', '- :AgentCore: is shared.') },
    { path: 'plain/internal/runner.plain', text: mod('import:\n  - internal/core\n  - providers/shop/orders\n  - providers/mail/send\n  - providers/agent/events\nrequires:\n  - providers/nope/x\n  - providers/shop/missing\n', '- :AgentRunner: runs.') },
    { path: 'plain/external/events.plain', text: mod('', '- :AgentEvent: is emitted.') },
    // A committed provider copy is another repo's spec, not this repo's module.
    { path: 'plain/providers/shop/orders.plain', text: mod('', '- :ShopOrder: copy.') },
  ];
  const shopFiles = [
    { path: 'plain/external/orders.plain', text: mod('', '- :ShopOrder: is an order.') },
    { path: 'plain/internal/checkout.plain', text: mod('import:\n  - providers/agent/events\n  - providers/shop/orders\n', '- :ShopCheckout: pays.') },
  ];
  const side = (files, m, copies = []) => ({ base: files, head: files, baseMeta: m, headMeta: m, headCopies: copies });
  const map = buildSpecMap([
    { id: 'acme/agent', label: 'agent', remote: 'acme/agent', plain: side(agentFiles, meta('agent', { shop: { repo: 'acme/shop', path: 'plain/external' }, mail: { repo: 'acme/mail', path: 'plain/external' } }), [{ path: 'plain/providers/mail/send.plain', text: mod('', '- :MailSend: sends mail.') }]) },
    { id: 'acme/shop', label: 'shop', remote: 'Acme/Shop', plain: side(shopFiles, meta('shop', { agent: { repo: 'acme/agent', path: 'plain/external' } })) },
  ]);
  const edges = new Set(map.edges.map((e) => e.id));
  const nodes = Object.fromEntries(map.nodes.map((n) => [n.id, n]));
  assert.ok(edges.has('imports:m:acme/agent:plain/internal/runner>m:acme/agent:plain/internal/core'), 'a path under plain/');
  assert.ok(edges.has('imports:m:acme/agent:plain/internal/runner>m:acme/shop:plain/external/orders'), 'a reviewed provider: across repos');
  assert.ok(edges.has('imports:m:acme/agent:plain/internal/runner>m:acme/agent:plain/external/events'), 'self');
  assert.ok(edges.has('imports:m:acme/shop:plain/internal/checkout>m:acme/agent:plain/external/events'));
  assert.ok(edges.has('imports:m:acme/shop:plain/internal/checkout>m:acme/shop:plain/external/orders'), 'self in the other repo');
  const mail = nodes['p:acme/mail:plain/external/send'];
  assert.deepEqual(mail.provider, { name: 'mail', repo: 'acme/mail', fetched: true });
  assert.equal(mail.repo, null);
  assert.equal(mail.at, null);
  assert.equal(mail.text, 'MailSend module.');
  assert.ok(edges.has('imports:m:acme/agent:plain/internal/runner>p:acme/mail:plain/external/send'));
  assert.equal(map.edges.find((e) => e.to === mail.id).crossRepo, true);
  assert.deepEqual(nodes['m:acme/agent:plain/internal/runner'].broken.map((b) => b.name), ['providers/nope/x', 'providers/shop/missing']);
  assert.equal(map.stats.broken, 2);
  assert.ok(!nodes['m:acme/agent:plain/providers/shop/orders'], 'a provider copy is never a module of the repo');
  assert.ok(!map.nodes.some((n) => n.id === 'c:acme/agent:ShopOrder'), 'nor are its concepts');
  assert.equal(JSON.stringify(buildSpecMap([{ id: 'acme/agent', label: 'agent', remote: 'acme/agent', plain: side(agentFiles, meta('agent', {})) }]).stats.broken), '4', 'unknown providers are broken');
});

test('differ.plainAll: the providers convention’s config comes along; git-ignored provider copies are read from disk, apart', async (t) => {
  const r = repo(t);
  r.write('plain/plain.config.json', '{"self": "agent"}');
  r.write('plain/providers/providers.json', '{"mail": {"repo": "acme/mail", "path": "plain/external"}}');
  r.write('.gitignore', 'plain/providers/*/\n');
  r.write('plain/internal/a.plain', '---\ndescription: A.\nimport:\n  - providers/mail/send\n---\n');
  r.git('add', '-A');
  r.git('commit', '-qm', 'base');
  r.write('plain/providers/mail/send.plain', '---\ndescription: Sends mail.\n---\n');
  const differ = createDiffer({ run, home: '/nonexistent-home' });
  const all = await differ.plainAll([r.dir]);
  const e = all.repos[0];
  assert.deepEqual(e.plain.headMeta.map((x) => x.path).sort(), ['plain/plain.config.json', 'plain/providers/providers.json']);
  assert.deepEqual(e.plain.head.map((x) => x.path), ['plain/internal/a.plain'], 'the ignored copy is not a module');
  assert.deepEqual(e.plain.headCopies.map((x) => x.path), ['plain/providers/mail/send.plain']);
  const map = buildSpecMap([{ ...e, id: 'acme/agent', remote: 'acme/agent' }]);
  assert.equal(map.stats.broken, 0);
  assert.equal(map.nodes.find((n) => n.provider)?.text, 'Sends mail.');
});
