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
