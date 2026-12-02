// Talking about a map (lib/arch-talk.mjs): the lookups over the viewer's canvas data, the context
// line, the tools (a fake page), and the conversations (a fake agent-talk): events, the long poll,
// map commands and their acks, limits and the end of a conversation.
import test from 'node:test';
import assert from 'node:assert/strict';

import { canvasData } from '../arch-viewer/index.mjs';
import { contextLine, createArchTalks, mapIndex, mapInstructions, mapTools, viewSummary } from '../lib/arch-talk.mjs';

const MODEL = {
  name: 'Shop',
  groups: [{ id: 'People', title: 'People', parent: null }],
  elements: [
    { id: 'User', kind: 'actor', title: 'Shopper', group: 'People' },
    { id: 'Api', kind: 'service', title: 'API', repo: 'api', scope: 'central', description: 'The shop backend.' },
    { id: 'Api.Orders', kind: 'component', title: 'Orders', parent: 'Api' },
    { id: 'Pay', kind: 'service', title: 'Payments', repo: 'pay', scope: 'central' },
    { id: 'Pay.Charge', kind: 'component', title: 'Charges', parent: 'Pay' },
    { id: 'Db', kind: 'datastore', title: 'Postgres' },
  ],
  entities: [],
  relations: [
    { source: 'User', target: 'Api.Orders', kind: 'call', title: 'places an order' },
    { source: 'Api.Orders', target: 'Db', kind: 'data', title: 'stores orders' },
    { source: 'Api.Orders', target: 'Pay.Charge', kind: 'call', title: 'charges the card' },
  ],
  flows: [{ id: 'Checkout', title: 'A shopper checks out', steps: [{ n: 1, source: 'User', target: 'Api.Orders', label: 'POST /orders' }, { n: 2, source: 'Api.Orders', target: 'Pay.Charge', label: 'charge' }] }],
  files: [],
  repos: [],
  contracts: {},
};
const data = canvasData(MODEL);

test('mapIndex: describe, who a box talks to (by counterpart container), search, flows', () => {
  const ix = mapIndex(data);
  const d = ix.describe('Api');
  assert.equal(d.title, 'API');
  assert.equal(d.relationsTotal, 3);
  assert.deepEqual(d.talksTo.map((x) => [x.id, x.out, x.in]).sort(), [['Db', 1, 0], ['Pay', 1, 0], ['User', 0, 1]]);
  assert.deepEqual(d.flows, [{ id: 'Checkout', title: 'A shopper checks out' }]);
  assert.equal(ix.describe('Nope'), null);
  assert.equal(ix.search('orders').boxes[0].id, 'Api.Orders');
  assert.equal(ix.search('checks out').flows[0].flow, 'Checkout');
  assert.equal(ix.flowOf('Checkout').steps[1].to, 'Charges [Pay.Charge]');
  assert.deepEqual(ix.listFlows('nothing'), []);
});

test('the context line names the selection with its ids and counterparts, the flow step, what is on screen', () => {
  const ix = mapIndex(data);
  const line = contextLine(ix, { sel: { type: 'node', id: 'Api' }, persp: 'structure', onScreen: ['Api', 'Pay', 'Ghost'] });
  assert.match(line, /^\[map: perspective structure · selected service "API", id Api — The shop backend\./);
  assert.match(line, /it talks to \(3 relations\): .*Payments \(id Pay; 1 out; call: charges the card\)/);
  assert.match(line, /on screen: API, Payments\]$/);
  const flow = contextLine(ix, { sel: null, persp: 'flows', flowId: 'Checkout', step: 1 });
  assert.match(flow, /nothing selected · use case "A shopper checks out" \(id Checkout\) at step 2 of 2 \(Orders \[Api\.Orders\] → Charges \[Pay\.Charge\]: charge\)/);
  assert.equal(contextLine(ix, null), '[map: the person has the map open]');
  assert.equal(viewSummary(ix, null).connected, false);
  assert.match(mapInstructions({ name: 'Shop' }), /architecture map of Shop/);
});

test('the tools: lookups answer from the model, moves go to the page and return what it shows', async () => {
  const ix = mapIndex(data);
  const sent = [];
  let view = { sel: null, persp: 'structure', onScreen: [] };
  const page = { view: () => view, command: async (name, args) => (sent.push([name, args]), (view = { ...view, sel: { type: 'node', id: args.id ?? null } }), { ok: true, view }) };
  const tools = Object.fromEntries(mapTools(ix, page).map((t) => [t.name, t]));
  assert.deepEqual(Object.keys(tools), ['viewer_state', 'describe', 'search', 'list_flows', 'show', 'play_flow', 'set_perspective', 'diff_changes']);
  assert.deepEqual(['show', 'play_flow', 'set_perspective'].map((n) => tools[n].pointer), [true, true, true]);
  const shown = await tools.show.run({ id: 'Pay', note: 'here' });
  assert.equal(shown.ok, true);
  assert.equal(shown.nowShowing.selected.id, 'Pay');
  await assert.rejects(tools.show.run({ id: 'Ghost' }), /no box with id Ghost/);
  const played = await tools.play_flow.run({ id: 'Checkout', step: 9 });
  assert.equal(played.step, 2);
  assert.deepEqual(sent[1], ['flow', { id: 'Checkout', step: 1, note: null }]);
  await assert.rejects(tools.set_perspective.run({ perspective: 'sideways' }), /perspective is one of/);
  assert.equal(await tools.diff_changes.run({}), 'this map is not a diff');
});

/** A fake agent-talk: records sends, lets the test call tools and emit events as the agent would. */
function fakeTalkFactory() {
  const made = [];
  const createTalk = (o) => {
    const talk = { model: o.model ?? 'fast', sent: [], closed: false, o, send: async (text) => (talk.sent.push(text), { text: 'ok' }), interrupt() {}, close() { talk.closed = true; o.onEvent({ type: 'status', status: 'closed' }); } };
    made.push(talk);
    setImmediate(() => o.onEvent({ type: 'status', status: 'ready' }));
    return talk;
  };
  return { made, createTalk };
}

test('conversations: start, a message carries the context line, map commands wait for the page ack', async (t) => {
  const { made, createTalk } = fakeTalkFactory();
  const talks = createArchTalks({ load: async () => ({ name: 'Shop', data }), createTalk, available: () => ({ claude: '/bin/claude', codex: null, pi: null }), commandTimeoutMs: 500 });
  t.after(() => talks.closeAll());
  assert.deepEqual(talks.agents().map((a) => [a.id, a.available]), [['claude', true], ['codex', false], ['pi', false]]);
  await assert.rejects(talks.start({ archId: 'shop', agent: 'codex' }), /not installed/);
  await assert.rejects(talks.start({ archId: 'shop', agent: 'claude', model: 'bad model!' }), /bad model/);
  const s = await talks.start({ archId: 'shop', agent: 'claude' });
  assert.match(s.id, /^t-[a-f0-9]{12}$/);
  assert.match(made[0].o.instructions, /Shop/);

  // the long poll wakes on the first event
  const first = await talks.events(s.id, { after: 0, waitMs: 2000 });
  assert.equal(first.events[0].status, 'ready');

  const r = talks.send(s.id, { text: 'what does this talk to?', view: { sel: { type: 'node', id: 'Api' }, persp: 'structure', onScreen: [] } });
  assert.match(r.context, /selected service "API"/);
  assert.match(made[0].sent[0], /^\[map: .*\]\nwhat does this talk to\?$/);

  // the agent calls show: a map event goes out, the tool waits for the ack and gets the new view
  const show = made[0].o.tools.find((x) => x.name === 'show');
  const pending = show.run({ id: 'Pay' });
  const ev = await talks.events(s.id, { after: first.session.last, waitMs: 2000 });
  const cmd = ev.events.find((e) => e.type === 'map');
  assert.equal(cmd.name, 'show');
  talks.ack(s.id, { cmd: cmd.cmd, view: { sel: { type: 'node', id: 'Pay' }, persp: 'structure', onScreen: ['Pay'] } });
  assert.equal((await pending).nowShowing.selected.id, 'Pay');
  // no ack: the tool says the map did not answer
  const lost = await show.run({ id: 'Api' });
  assert.match(lost.error, /did not answer/);

  assert.throws(() => talks.send(s.id, { text: '  ' }), /nothing to send/);
  talks.close(s.id);
  assert.equal(made[0].closed, true);
  assert.throws(() => talks.send(s.id, { text: 'x' }), /no such conversation/);
});

test('conversations: at most maxSessions at once, a closed one frees its place', async (t) => {
  const { createTalk } = fakeTalkFactory();
  let clock = 0;
  const talks = createArchTalks({ load: async () => ({ name: 'Shop', data }), createTalk, available: () => ({ claude: '/bin/claude' }), maxSessions: 1, now: () => clock });
  t.after(() => talks.closeAll());
  const a = await talks.start({ archId: 'shop', agent: 'claude' });
  await assert.rejects(talks.start({ archId: 'shop', agent: 'claude' }), /1 conversations are open/);
  assert.equal(talks.list().length, 1);
  talks.close(a.id);
  assert.equal(talks.list().length, 0);
});
