// Entry point so that `node --test tests/` works on Node 24, which resolves a
// directory positional through normal module resolution instead of expanding it.
// `node --test` (auto-discovery) and `node --test tests/*.test.mjs` work too.
// Every *.test.mjs beside this file is imported, so a new test file needs no wiring.
import { readdirSync } from 'node:fs';

const dir = new URL('./', import.meta.url);
for (const name of readdirSync(dir).filter((f) => f.endsWith('.test.mjs')).sort()) {
  await import(new URL(name, dir));
}
