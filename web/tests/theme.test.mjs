// web.theme.palette: the default palette, written on index.html's <html> when it is served.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createHttpServer, withDefaultPalette } from '../lib/app.mjs';
import { normalizeConfig } from '../lib/config.mjs';

test('config web.theme.palette: a palette id, null by default', () => {
  const opts = { env: {}, home: '/home/tester' };
  assert.deepEqual(normalizeConfig({}, opts).theme, { palette: null });
  assert.deepEqual(normalizeConfig({ web: { theme: { palette: 'my-brand' } } }, opts).theme, { palette: 'my-brand' });
  for (const bad of [{ palette: 'Suite' }, { palette: 3 }, { palette: '"><script>' }, 'suite']) {
    assert.throws(() => normalizeConfig({ web: { theme: bad } }, opts), /web\.theme/);
  }
});

test('withDefaultPalette marks <html>; nothing without a palette', () => {
  assert.equal(withDefaultPalette('<!doctype html>\n<html lang="en" class="dark"><head>', 'earth'), '<!doctype html>\n<html data-default-palette="earth" lang="en" class="dark"><head>');
  assert.equal(withDefaultPalette('<html>', null), '<html>');
});

test('index.html is served with the default palette (its own ETag); other files as they are', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-theme-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><html lang="en"><body></body></html>');
  fs.writeFileSync(path.join(dir, 'favicon.svg'), '<svg/>');
  const server = createHttpServer({ handleApi: async () => null, uiDir: dir, theme: { palette: 'dusk' } });
  const url = await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));
  t.after(() => server.close());
  const r = await fetch(`${url}/`);
  const html = await r.text();
  assert.match(html, /<html data-default-palette="dusk" lang="en">/);
  assert.equal(Number(r.headers.get('content-length')), Buffer.byteLength(html));
  const again = await fetch(`${url}/`, { headers: { 'if-none-match': r.headers.get('etag') } });
  assert.equal(again.status, 304);
  assert.equal(await (await fetch(`${url}/favicon.svg`)).text(), '<svg/>');
});
