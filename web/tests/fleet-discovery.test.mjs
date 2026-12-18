// lib/fleet.mjs: local discovery's cache, and the last discovery that worked when one fails
// (plain: §disc.web-session-id).
import test from 'node:test';
import assert from 'node:assert/strict';

import { createFleet } from '../lib/fleet.mjs';

test('localHostOrLast: a failed discovery falls back to the last one that worked while it is young enough', async () => {
  let clock = 1_000_000;
  let fail = false;
  const cli = {
    list: async () => {
      if (fail) throw new Error('fleet list timed out after 8s');
      return [{ session_id: 'abc12345', status: 'busy', pid: 1 }];
    },
  };
  const fleet = createFleet({ cli, self: 'workstation', ttlMs: 2000, now: () => clock });
  assert.equal((await fleet.localHostOrLast({ maxAgeMs: 60_000 })).ok, true);

  fail = true;
  clock += 5000;
  const host = await fleet.localHostOrLast({ maxAgeMs: 60_000 });
  assert.equal(host.ok, true);
  assert.equal(host.stale, true);
  assert.equal(host.error, 'fleet list timed out after 8s');
  assert.equal(host.sessions[0].session_id, 'abc12345');
  assert.equal((await fleet.localHost()).ok, false, 'localHost itself still reports the failure');

  clock += 60_000;
  assert.equal((await fleet.localHostOrLast({ maxAgeMs: 60_000 })).ok, false, 'too old: the failure');
});
