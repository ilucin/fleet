// "Fleet isn't set up yet" (lib/setup.mjs): the prompt, the page, and where the server sends it.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createHttpServer } from '../lib/app.mjs';
import { createAuth } from '../lib/auth.mjs';
import { SETUP_DOCS_URL, SETUP_HEADLINE, createSetup, setupDocs, setupPage, setupPrompt } from '../lib/setup.mjs';

const CONFIG = '/home/tester/.config/fleet/config.json';

/** A checkout in a temp dir: <root>/web (with or without UI sources), <root>/docs/setup.md. */
function tmpCheckout(t, { sources = true, docs = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-setup-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const webDir = path.join(root, 'web');
  fs.mkdirSync(path.join(webDir, 'ui', 'dist'), { recursive: true });
  if (sources) fs.writeFileSync(path.join(webDir, 'ui', 'package.json'), '{}');
  if (docs) {
    fs.mkdirSync(path.join(root, 'docs'));
    fs.writeFileSync(path.join(root, 'docs', 'setup.md'), '# Setup guide\n');
  }
  return { root, webDir, uiDir: path.join(webDir, 'ui', 'dist') };
}

async function listen(t, server) {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}`;
}

test('setupDocs: the checkout guide when there is one, else the public URL', (t) => {
  const { root, webDir } = tmpCheckout(t);
  assert.equal(setupDocs(webDir), path.join(root, 'docs', 'setup.md'));
  const installed = tmpCheckout(t, { docs: false });
  assert.equal(setupDocs(installed.webDir), SETUP_DOCS_URL);
  assert.equal(setupDocs(null), SETUP_DOCS_URL);
});

test('setupPrompt: names what is wrong here, the fix and the guide; null when nothing is', () => {
  assert.equal(setupPrompt([]), null);
  const p = setupPrompt([{ kind: 'no-config', path: CONFIG }], { docs: '/src/fleet/docs/setup.md' });
  assert.match(p, /^Please set up Fleet on this machine\./);
  assert.match(p, new RegExp(`no Fleet config at \`${CONFIG}\`\\. Run \`fleet init\``));
  assert.match(p, /Fleet's setup guide: \/src\/fleet\/docs\/setup\.md\./);

  const built = setupPrompt([{ kind: 'ui-not-built', webDir: '/src/fleet/web', uiDir: '/src/fleet/web/ui/dist', sources: true, custom: false }]);
  assert.match(built, /Run `fleet web build --dir \/src\/fleet\/web`/);
  const installed = setupPrompt([{ kind: 'ui-not-built', webDir: '/opt/fleet/web', sources: false, custom: false }], { self: 'workstation' });
  assert.match(installed, /installed copy without the UI sources.*`fleet install --host workstation`/);
  const custom = setupPrompt([{ kind: 'ui-not-built', webDir: '/src/fleet/web', uiDir: '/srv/ui', sources: true, custom: true }]);
  assert.match(custom, /`\/srv\/ui` \(set by `web\.ui` or `\$FLEET_WEB_UI`\) has no index\.html/);

  assert.match(setupPrompt([{ kind: 'auth-token', keychain: 'fleet-web-token', config: CONFIG }]), /`web\.auth` is on in `.+config\.json`, but its token can't be read from the Keychain item `fleet-web-token`/);
  assert.match(setupPrompt([{ kind: 'auth-token', tokenFile: '~/.config/fleet/web-token' }]), /token file `~\/\.config\/fleet\/web-token` can't be used.*`chmod 600`/);

  const two = setupPrompt([{ kind: 'ui-not-built', webDir: '/w', sources: true }, { kind: 'no-config', path: CONFIG }]);
  assert.equal(two.split('\n').filter((l) => l.startsWith('- ')).length, 2, 'one line per problem');
});

test('setupPage: plain HTML for light and dark, the prompt escaped, a Copy button', () => {
  const html = setupPage([{ kind: 'no-config', path: '/tmp/<x>&"y"/config.json' }]);
  assert.match(html, /^<!doctype html>/);
  assert.match(html, /color-scheme: light dark/);
  assert.ok(html.includes(SETUP_HEADLINE.replace("'", '&#39;')));
  assert.ok(html.includes('/tmp/&lt;x&gt;&amp;&quot;y&quot;/config.json'));
  assert.ok(!html.includes('<x>'));
  assert.match(html, /<button type="button" id="copy">Copy prompt<\/button>/);
  assert.doesNotMatch(html, /<script src=|<link /, 'no external resources');
});

test('createSetup: the missing config only when there is none; settings carries the prompt', (t) => {
  const { webDir, uiDir } = tmpCheckout(t);
  const none = createSetup({ configFile: null, configPath: CONFIG, webDir, uiDir });
  assert.deepEqual(none.configProblems(), [{ kind: 'no-config', path: CONFIG }]);
  const s = none.settings();
  assert.deepEqual(s.problems, [{ kind: 'no-config', path: CONFIG }]);
  assert.match(s.prompt, /fleet init/);
  assert.equal(s.docs, path.join(path.dirname(webDir), 'docs', 'setup.md'));

  const ok = createSetup({ configFile: CONFIG, configPath: CONFIG, webDir, uiDir, self: 'laptop' });
  assert.deepEqual(ok.settings().problems, []);
  assert.equal(ok.settings().prompt, null);
  assert.deepEqual(ok.uiProblem(), { kind: 'ui-not-built', uiDir, webDir, sources: true, custom: false });
  assert.equal(createSetup({ webDir, uiDir: '/srv/ui' }).uiProblem().custom, true);
});

test('server, UI not built: GET / is the setup page (200), with the missing config; the API and 404s as before', async (t) => {
  const { webDir, uiDir } = tmpCheckout(t);
  const setup = createSetup({ configFile: null, configPath: CONFIG, webDir, uiDir });
  const base = await listen(t, createHttpServer({ handleApi: async () => ({ status: 200, body: { ok: true } }), uiDir, setup }));

  const page = await fetch(`${base}/`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /text\/html/);
  const html = await page.text();
  assert.ok(html.includes("Fleet&#39;s server is running on this machine, but its web UI hasn&#39;t been built yet."));
  assert.ok(html.includes(`fleet web build --dir ${webDir}`));
  assert.ok(html.includes(`no Fleet config at \`${CONFIG}\``));
  assert.ok(html.includes('/api/'));

  assert.equal((await fetch(`${base}/index.html`)).status, 200);
  const head = await fetch(`${base}/`, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal((await fetch(`${base}/api/health`)).status, 200);
  const asset = await fetch(`${base}/assets/app.js`);
  assert.equal(asset.status, 404);
  assert.deepEqual(await asset.json(), { error: 'not found' });
});

test('server, UI not built, no setup given: the page still names the build', async (t) => {
  const { webDir, uiDir } = tmpCheckout(t);
  const base = await listen(t, createHttpServer({ handleApi: async () => ({ status: 404, body: {} }), uiDir }));
  const html = await (await fetch(`${base}/`)).text();
  assert.ok(html.includes(`fleet web build --dir ${webDir}`));
  assert.ok(!html.includes('no Fleet config'));
});

test('server, web.auth token unreadable: a page navigation gets the setup page with 503, the API keeps its JSON', async (t) => {
  const { webDir, uiDir } = tmpCheckout(t);
  fs.writeFileSync(path.join(uiDir, 'index.html'), '<p>ui</p>');
  const setup = createSetup({ configFile: CONFIG, configPath: CONFIG, webDir, uiDir, self: 'laptop', authKeychain: 'fleet-web-token' });
  const auth = createAuth({ enabled: true, getToken: async () => null });
  const base = await listen(t, createHttpServer({ handleApi: async () => ({ status: 200, body: { ok: true } }), uiDir, auth, setup }));

  for (const p of ['/', '/login']) {
    const nav = await fetch(`${base}${p}`, { headers: { accept: 'text/html,application/xhtml+xml' } });
    assert.equal(nav.status, 503);
    assert.match(nav.headers.get('content-type'), /text\/html/);
    assert.equal(nav.headers.get('cache-control'), 'no-store');
    const html = await nav.text();
    assert.ok(html.includes('set to ask for a sign-in'));
    assert.ok(html.includes('Keychain item `fleet-web-token`'));
  }

  const api = await fetch(`${base}/api/fleet`, { headers: { accept: 'text/html' } });
  assert.equal(api.status, 503);
  assert.deepEqual(await api.json(), { error: 'web.auth: the token is not readable from the Keychain (missing, or the Keychain is locked)' });
  const asset = await fetch(`${base}/index.html`);
  assert.equal(asset.status, 503, 'no Accept: text/html → JSON');
  assert.match(asset.headers.get('content-type'), /application\/json/);
  await asset.text();
  assert.equal((await fetch(`${base}/api/health`)).status, 200);
});
