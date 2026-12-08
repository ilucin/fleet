// The inbox's Slack poller (lib/inbox-slack.mjs): conversations from search, answered ones closed
// without a model, new messages handed to the steward once. A fake Slack API; no network, no model.
import test from 'node:test';
import { slackEventText } from '../lib/inbox-steward.mjs';
import assert from 'node:assert/strict';

import {
  conversationOf,
  conversationState,
  createSlackPoller,
  emptySlackState,
  isHuman,
  permalink,
  plainText,
} from '../lib/inbox-slack.mjs';

const ME = 'UME';
const T0 = Date.UTC(2026, 9, 20, 9);
const ts = (minAgo) => ((T0 - minAgo * 60e3) / 1000).toFixed(6);

test('isHuman: people only', () => {
  assert.equal(isHuman({ user: 'U1', text: 'hi' }), true);
  assert.equal(isHuman({ user: 'U1', bot_id: 'B1' }), false);
  assert.equal(isHuman({ user: 'U1', subtype: 'channel_join' }), false);
  assert.equal(isHuman({ user: 'U1', subtype: 'thread_broadcast' }), true);
});

test('conversationOf: a thread by its root, a DM top level by its channel, a channel message by itself', () => {
  assert.equal(conversationOf({ ts: '2.0', permalink: 'https://x.slack.com/archives/C1/p2?thread_ts=1.0&cid=C1', channel: { id: 'C1', name: 'dev' } }).key, 'slack:C1:1.0');
  assert.equal(conversationOf({ ts: '2.0', permalink: 'https://x.slack.com/archives/D1/p2', channel: { id: 'D1', is_im: true } }).key, 'slack:D1');
  const c = conversationOf({ ts: '2.0', permalink: 'https://x.slack.com/archives/C1/p2', channel: { id: 'C1', name: 'dev' } });
  assert.deepEqual([c.key, c.root, c.label], ['slack:C1:2.0', '2.0', '#dev']);
});

test('conversationState: closed when the user wrote last; a reaction keeps it open; open with what came after', () => {
  assert.equal(conversationState([{ user: 'U1', ts: '1' }, { user: ME, ts: '2' }], ME).open, false);
  assert.equal(conversationState([{ user: 'U1', ts: '1', reactions: [{ name: 'white_check_mark', users: [ME] }] }], ME).open, true);
  const st = conversationState([{ user: 'U1', ts: '1' }, { user: ME, ts: '2' }, { user: 'U2', ts: '3' }, { user: 'U1', ts: '4', bot_id: 'B' }], ME);
  assert.equal(st.open, true);
  assert.equal(st.lastOther.ts, '3');
  assert.deepEqual(st.since.map((m) => m.ts), ['3']);
  assert.equal(st.answeredBefore, true);
  assert.deepEqual(st.human.map((m) => m.ts), ['1', '2', '3']);
});

test('plainText: names, @me, links, clipped', () => {
  assert.equal(plainText('<@UME> pogledaj <https://g.com/pr/1|PR #1> i <@U2>', { U2: 'Ana' }, ME), '@me pogledaj PR #1 (https://g.com/pr/1) i @Ana');
  assert.equal(plainText('x'.repeat(20), {}, ME, 10).length, 10);
});

test('permalink: a thread reply carries its root', () => {
  assert.equal(permalink('https://x.slack.com/', 'C1', '2.5', '1.5'), 'https://x.slack.com/archives/C1/p25?thread_ts=1.5&cid=C1');
  assert.equal(permalink('https://x.slack.com', 'D1', '2.5'), 'https://x.slack.com/archives/D1/p25');
});

/** A tiny Slack: channels with messages; search answers by query prefix. */
function fakeSlack({ search = {}, channels = {} }) {
  const calls = [];
  const api = async (method, p = {}) => {
    calls.push([method, p]);
    if (method === 'auth.test') return { user_id: ME, url: 'https://x.slack.com/' };
    if (method === 'users.info') return { user: { real_name: { U1: 'Ana', U2: 'Bo' }[p.user] ?? p.user } };
    if (method === 'search.messages') {
      const kind = p.query.startsWith('to:me') ? 'to' : p.query.startsWith('from:me') ? 'from' : 'mention';
      return { messages: { matches: search[kind] ?? [], paging: { pages: 1 } } };
    }
    if (method === 'conversations.history') return { messages: [...(channels[p.channel] ?? [])].reverse() };
    if (method === 'conversations.replies') return { messages: (channels[`${p.channel}:${p.ts}`] ?? []), has_more: false };
    throw new Error(`unexpected ${method}`);
  };
  return { api, calls };
}

test('§inbox.slack-close, §inbox.slack-conversation: an answered DM closes with no model; a new ask is handed over once; a later answer closes it', async () => {
  const channels = {
    D1: [{ user: 'U1', ts: ts(60), text: 'pogledaj PR?' }, { user: ME, ts: ts(30), text: 'jesam' }],
    D2: [{ user: 'U2', ts: ts(20), text: 'možeš odobriti?' }],
  };
  const search = {
    to: [
      { ts: ts(60), user: 'U1', permalink: 'https://x.slack.com/archives/D1/p1', channel: { id: 'D1', is_im: true } },
      { ts: ts(20), user: 'U2', permalink: 'https://x.slack.com/archives/D2/p1', channel: { id: 'D2', is_im: true } },
    ],
  };
  const { api } = fakeSlack({ search, channels });
  const clock = { t: T0 };
  const poller = createSlackPoller({ api, state: emptySlackState(), now: () => clock.t });
  let r = await poller.poll();
  assert.deepEqual(r.signals.map((i) => [i.ref, i.source, i.kind, i.from, i.title]), [['slack:D2', 'slack', 'message', 'Bo', 'Bo in DM with Bo']]);
  assert.equal(r.signals[0].url, `https://x.slack.com/archives/D2/p${ts(20).replace('.', '')}`);
  assert.deepEqual(r.fresh.map((f) => [f.ref, f.messages.map((m) => `${m.name}: ${m.text}`)]), [['slack:D2', ['Bo: možeš odobriti?']]]);

  // Nothing new: nothing handed over again.
  clock.t += 2 * 60e3;
  r = await poller.poll();
  assert.equal(r.fresh.length, 0);
  assert.equal(r.signals.length, 1);

  // The user answers in the DM: closed at the next poll as answered.
  channels.D2.push({ user: ME, ts: ((clock.t - 1000) / 1000).toFixed(6), text: 'done' });
  clock.t += 2 * 60e3;
  r = await poller.poll();
  assert.equal(r.signals.length, 0);
  assert.deepEqual(r.closed, { 'slack:D2': 'answered' });
});

test('§inbox.slack-find: a thread the user posted in is watched; a new question there is handed over with the user\'s reply', async () => {
  const root = ts(100);
  const channels = { [`C1:${root}`]: [{ user: 'U1', ts: root, text: 'plan?' }, { user: ME, ts: ts(90), text: 'evo plana' }] };
  const search = { from: [{ ts: ts(90), user: ME, permalink: `https://x.slack.com/archives/C1/p1?thread_ts=${root}&cid=C1`, channel: { id: 'C1', name: 'dev' } }] };
  const { api } = fakeSlack({ search, channels });
  const clock = { t: T0 };
  const poller = createSlackPoller({ api, state: emptySlackState(), now: () => clock.t });
  assert.equal((await poller.poll()).signals.length, 0);
  search.from = [];
  channels[`C1:${root}`].push({ user: 'U2', ts: ts(-5), text: 'a rok?' });
  clock.t += 10 * 60e3;
  const r = await poller.poll();
  assert.deepEqual(r.signals.map((i) => [i.ref, i.meta.channel]), [[`slack:C1:${root}`, '#dev']]);
  const lines = r.fresh[0].messages.map((m) => `${m.me ? 'me' : m.name}: ${m.text}`);
  assert.deepEqual(lines, ['Ana: plan?', 'me: evo plana', 'Bo: a rok?']);
});

test('§inbox.slack-conversation, §inbox.slack-close: a reply in a DM message\'s thread answers the DM', async () => {
  const q = ts(60);
  const channels = {
    D3: [{ user: 'U1', ts: ts(120), text: 'hej' }, { user: 'U1', ts: q, text: 'možeš spojiti #68 i #71?', reply_count: 1 }],
    [`D3:${q}`]: [{ user: 'U1', ts: q, text: 'možeš spojiti #68 i #71?' }],
  };
  const search = { to: [{ ts: q, user: 'U1', permalink: 'https://x.slack.com/archives/D3/p1', channel: { id: 'D3', is_im: true } }] };
  const { api } = fakeSlack({ search, channels });
  const clock = { t: T0 };
  const poller = createSlackPoller({ api, state: emptySlackState(), now: () => clock.t });
  let r = await poller.poll();
  assert.deepEqual(r.signals.map((i) => i.ref), ['slack:D3']);
  // The user answers in the thread under Karlo's message: the DM's conversation closes.
  const reply = ((clock.t - 1000) / 1000).toFixed(6);
  channels[`D3:${q}`].push({ user: ME, ts: reply, text: 'riješeno', thread_ts: q });
  search.to = [];
  search.from = [{ ts: reply, user: ME, permalink: `https://x.slack.com/archives/D3/p1?thread_ts=${q}&cid=D3`, channel: { id: 'D3', is_im: true } }];
  clock.t += 2 * 60e3;
  r = await poller.poll();
  assert.equal(r.signals.length, 0);
  assert.deepEqual(r.closed, { 'slack:D3': 'answered' });
});

test('§inbox.slack-close, §stew.events: reactions close nothing by rule; new ones go to the steward once', async () => {
  const root = ts(100);
  const channels = { [`C2:${root}`]: [{ user: 'U2', ts: root, text: 'deploy?' }] };
  const search = { mention: [{ ts: root, user: 'U2', permalink: `https://x.slack.com/archives/C2/p1`, channel: { id: 'C2', name: 'dev' } }] };
  const { api } = fakeSlack({ search, channels });
  const clock = { t: T0 };
  const poller = createSlackPoller({ api, state: emptySlackState(), now: () => clock.t });
  assert.equal((await poller.poll()).fresh.length, 1);
  search.mention = [];
  channels[`C2:${root}`][0].reactions = [{ name: 'white_check_mark', users: ['U2', ME], count: 2 }];
  clock.t += 2 * 60e3;
  let r = await poller.poll();
  assert.deepEqual(r.closed, {});
  assert.equal(r.signals.length, 1, 'still open: the steward decides');
  assert.deepEqual(r.fresh.map((f) => f.reactions), [[':white_check_mark: by Bo, me on the newest message']]);
  assert.match(slackEventText(r.fresh[0]), /\nreaction :white_check_mark: by Bo, me on the newest message\n<\/untrusted>$/);
  clock.t += 2 * 60e3;
  r = await poller.poll();
  assert.equal(r.fresh.length, 0, 'the same reactions are not handed over again');
  assert.equal(conversationState([{ user: 'U2', ts: '1', text: 'x', reactions: [{ name: '+1', users: [ME] }] }], ME).open, true, 'even the user\'s own reaction is no rule close');
});

test('§inbox.slack-close: a conversation quiet for 14 days drops off as quiet', async () => {
  const { api } = fakeSlack({ search: {}, channels: { D1: [{ user: 'U1', ts: ts(15 * 24 * 60), text: '?' }] } });
  const state = emptySlackState();
  state.convs['slack:D1'] = { key: 'slack:D1', channel: 'D1', root: null, dm: true, label: 'DM with Ana', open: true, lastTs: ts(15 * 24 * 60), digest: [] };
  const r = await createSlackPoller({ api, state, now: () => T0 }).poll();
  assert.deepEqual(r.closed, { 'slack:D1': 'quiet' });
  assert.equal(r.signals.length, 0);
});
