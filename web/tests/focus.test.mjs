import test from 'node:test';
import assert from 'node:assert/strict';

import { createFocus, focusCommand, parseFocusStatus } from '../lib/focus.mjs';

test('parseFocusStatus: the exit code decides, unless the output is a JSON status', () => {
  assert.deepEqual(parseFocusStatus({ code: 0, stdout: 'on\n' }), { active: true, endsAt: null });
  assert.deepEqual(parseFocusStatus({ code: 1, stdout: '' }), { active: false, endsAt: null });
  assert.deepEqual(parseFocusStatus({ code: 0, stdout: '{"active": false}' }), { active: false, endsAt: null });
  assert.deepEqual(parseFocusStatus({ code: 0, stdout: '{"active": true, "remainingMs": 60000}' }, 1000), { active: true, endsAt: 61000 });
  assert.deepEqual(parseFocusStatus({ code: 0, stdout: '{"active": true, "endsAt": 5}' }), { active: true, endsAt: 5 });
  assert.deepEqual(parseFocusStatus({ code: 0, stdout: '{not json' }), { active: true, endsAt: null });
});

test('focusCommand fills in {minutes}', () => {
  assert.equal(focusCommand('dnd on --for {minutes}m', 25), 'dnd on --for 25m');
  assert.equal(focusCommand('dnd on', 25), 'dnd on');
});

/** A fake shell: `on` / `off` / `is-on` as the commands, state in `state.on`. */
function fakeRun(state) {
  const calls = [];
  const run = async (bin, args) => {
    calls.push(args[1]);
    if (state.missing) throw Object.assign(new Error('spawn sh ENOENT'), { code: 'ENOENT' });
    const cmd = args[1];
    if (cmd.startsWith('on')) state.on = true;
    if (cmd === 'off') state.on = false;
    if (cmd === 'fail') throw Object.assign(new Error('exit 2'), { code: 2, stderr: 'no permission' });
    if (cmd === 'is-on' && !state.on) throw Object.assign(new Error('exit 1'), { code: 1, stdout: '' });
    return { stdout: '', stderr: '' };
  };
  return { calls, run };
}

test('with a status command: start and stop run only when they change something', async () => {
  const state = { on: false };
  const { calls, run } = fakeRun(state);
  const focus = createFocus({ run, start: 'on {minutes}', stop: 'off', status: 'is-on', now: () => 0 });
  const s = await focus.start(25);
  assert.deepEqual(s, { active: true, remainingMs: 25 * 60000, endsAt: 25 * 60000, apps: [], stale: false });
  assert.deepEqual(calls, ['is-on', 'on 25', 'is-on']);
  calls.length = 0;
  assert.equal((await focus.start()).active, true);
  assert.deepEqual(calls, ['is-on']);
  calls.length = 0;
  assert.equal((await focus.stop()).active, false);
  assert.deepEqual(calls, ['is-on', 'off', 'is-on']);
});

test('without a status command the server keeps the state, until the minutes run out', async () => {
  let t = 0;
  const { calls, run } = fakeRun({ on: false });
  const focus = createFocus({ run, start: 'on {minutes}', stop: 'off', minutes: 30, now: () => t });
  assert.equal((await focus.status()).active, false);
  assert.equal((await focus.start()).endsAt, 30 * 60000);
  assert.deepEqual(calls, ['on 30']);
  t = 31 * 60000;
  assert.equal((await focus.status()).active, false);
});

test('not configured, a missing shell and a failing command are errors', async () => {
  await assert.rejects(createFocus({ run: fakeRun({}).run }).status(), (e) => e.missing === true && /web\.focus\.start/.test(e.message));
  await assert.rejects(createFocus({ run: fakeRun({ missing: true }).run, start: 'on', stop: 'off', status: 'is-on' }).status(), (e) => e.missing === true);
  await assert.rejects(createFocus({ run: fakeRun({}).run, start: 'fail', stop: 'off' }).start(), /no permission/);
});

test('config web.focus: commands and minutes are read and checked', async () => {
  const { normalizeConfig } = await import('../lib/config.mjs');
  const norm = (focus) => normalizeConfig({ version: 1, self: 'laptop', web: { focus } }, { env: {}, home: '/home/tester' }).focus;
  assert.deepEqual(norm({ host: 'laptop', start: ' dnd on {minutes} ', stop: 'dnd off' }), { host: 'laptop', start: 'dnd on {minutes}', stop: 'dnd off', status: null, minutes: 60 });
  assert.equal(norm({ minutes: 25 }).minutes, 25);
  assert.throws(() => norm({ start: 3 }), /web\.focus\.start must be a shell command/);
  assert.throws(() => norm({ minutes: 0 }), /web\.focus\.minutes/);
});
