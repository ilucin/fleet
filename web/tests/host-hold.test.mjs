import test from 'node:test';
import assert from 'node:assert/strict';

import { createApi } from '../lib/api.mjs';
import { createHostHold } from '../lib/host-hold.mjs';

const good = (name, id) => ({ name, ok: true, fetchedAt: 1, sessions: [{ session_id: id, status: 'busy' }] });
const failed = (name, error) => ({ name, ok: false, error, fetchedAt: 2, sessions: [] });

test('§hosts.hold: a failed host keeps its last good entry, marked stale, until it is too old', () => {
  let t = 0;
  const hold = createHostHold({ holdMs: 1000, now: () => t });
  assert.equal(hold(failed('box', 'down')).ok, false, 'never seen: the failure');
  assert.equal('stale' in hold(good('box', 'a')), false);
  t = 1000;
  assert.deepEqual(hold(failed('box', 'timed out')), { ...good('box', 'a'), stale: true, error: 'timed out' });
  assert.equal(hold(failed('other', 'down')).ok, false, 'one host never answers for another');
  t = 1001;
  assert.equal(hold(failed('box', 'timed out')).ok, false, 'failures do not extend the hold');
  assert.deepEqual(hold(good('box', 'b')), good('box', 'b'), 'an answer clears it');
});

test('§hosts.hold: GET /api/fleet bridges a slow peer and a slow local list; ?local=1 reports the failure', async () => {
  let slow = false;
  const api = createApi({
    config: { self: 'laptop', peers: { workstation: 'http://w' } },
    fleet: { localHost: async () => (slow ? failed('laptop', 'fleet list timed out after 8s') : good('laptop', 'a')) },
    fetchPeerHost: async (name) => (slow ? failed(name, 'unreachable: timed out after 6000ms') : good(name, 'b')),
    warmFleet: false,
  });
  const get = async (q = '') => (await api({ method: 'GET', headers: {} }, new URL(`http://x/api/fleet${q}`))).body.hosts;
  await get();
  slow = true;
  const hosts = await get();
  assert.deepEqual(hosts.map((h) => [h.name, h.ok, h.stale, h.sessions.length]), [['laptop', true, true, 1], ['workstation', true, true, 1]]);
  assert.match(hosts[1].error, /timed out/);
  assert.equal((await get('?local=1'))[0].ok, false);
});
