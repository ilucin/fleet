// Slack links: link parsing, the bridge (link → intro, messages only from the linked thread,
// delivered to an idle session, replies only while linked and only by the linked session,
// expiry), the Socket Mode client's acks and the /api/slack routes. Slack is a fake.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createApi } from '../lib/api.mjs';
import { createHttpServer } from '../lib/app.mjs';
import { normalizeConfig } from '../lib/config.mjs';
import {
  HELD_MARK,
  createSlackApi,
  BLOCKED_AFTER_MS,
  blockedWhat,
  createSlackBridge,
  createSlackDownload,
  formBody,
  SlackError,
  createSocketClient,
  linkPrompt,
  matchPeople,
  messagesPrompt,
  parseMinutes,
  parsePerson,
  parseReadTarget,
  parseSlackUrl,
  plainText,
} from '../lib/slack.mjs';

const SID = 'aaaaaaaa-0000-0000-0000-000000000001';
const OTHER = 'bbbbbbbb-0000-0000-0000-000000000002';
const THREAD = '1700000000.123456';
const URL_ = 'https://team.slack.com/archives/C0123ABCDEF/p1700000000123456';
const CHANNEL_URL = 'https://team.slack.com/archives/C0123ABCDEF';

function fakeSlack() {
  const calls = [];
  let n = 0;
  const handlers = {
    'auth.test': () => ({ user_id: 'UBOT', bot_id: 'B1', team: 'Team' }),
    'users.info': ({ user }) => ({ user: { profile: { display_name: { U1: 'Alex', UOWNER: 'Owner' }[user] ?? '' }, name: user, id: user } }),
    'conversations.replies': () => ({
      messages: [
        { ts: THREAD, user: 'UOWNER', text: 'Demo of <https://x.test|the thing>' },
        { ts: '1792777200.000001', thread_ts: THREAD, user: 'U1', text: 'How does it work?' },
        { ts: '1792777201.000001', thread_ts: THREAD, bot_id: 'B9', text: 'a bot' },
      ],
    }),
    'chat.getPermalink': () => ({ permalink: `${URL_}?thread_ts=${THREAD}` }),
    'chat.postMessage': () => ({ ts: `1792779999.${String(++n).padStart(6, '0')}` }),
    'reactions.add': () => ({}),
    'reactions.remove': () => ({}),
  };
  const call = async (method, params = {}) => {
    calls.push({ method, params });
    const h = handlers[method];
    if (!h) throw Object.assign(new Error(`unexpected ${method}`), { status: 500 });
    return { ok: true, ...h(params) };
  };
  return { call, calls, handlers };
}

const bridges = new Set(); // every fixture's bridge, for settle()

function fixture(t, { status = 'idle', download = null, settings = { owner: 'UOWNER' }, spawn = null, runBot = null, restore = null, sleepSession = null, defaultKeep = undefined, self = null, sessionUrl = null, dir: reuse = null } = {}) {
  const dir = reuse ?? fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-slack-'));
  if (!reuse) t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const slack = fakeSlack();
  const sessions = [
    { session_id: SID, name: 'artifacts-demo', status, handle: '%5', backend: 'tmux', cwd: '/home/tester/Code/app' },
    { session_id: OTHER, name: 'other', status: 'idle', handle: '%6', backend: 'tmux' },
  ];
  const sent = [];
  let clock = 1_800_000_000_000;
  const bridge = createSlackBridge({
    settings,
    self,
    call: slack.call,
    listSessions: async () => sessions,
    send: async (s, text) => void sent.push({ id: s.session_id, text }),
    spawn,
    runBot,
    restore,
    sleepSession,
    ...(defaultKeep ? { defaultKeep } : {}),
    file: path.join(dir, 'slack-links.json'),
    download,
    sessionUrl,
    now: () => clock,
    sleep: async () => {},
  });
  bridges.add(bridge);
  t.after(() => bridges.delete(bridge));
  return { bridge, slack, sessions, sent, dir, advance: (ms) => (clock += ms) };
}

test('parseSlackUrl: message, reply and channel links', () => {
  assert.deepEqual(parseSlackUrl(URL_), { channel: 'C0123ABCDEF', threadTs: THREAD });
  assert.deepEqual(parseSlackUrl(`https://team.slack.com/archives/C0123ABCDEF/p1792777999000001?thread_ts=${THREAD}&cid=C0123ABCDEF`), { channel: 'C0123ABCDEF', threadTs: THREAD });
  assert.deepEqual(parseSlackUrl('https://team.slack.com/archives/D0123ABCDEF'), { channel: 'D0123ABCDEF', threadTs: null });
  assert.throws(() => parseSlackUrl('https://evil.test/archives/C0123ABCDEF'), /not a Slack link/);
  assert.throws(() => parseSlackUrl('https://team.slack.com/messages/x'), /not a Slack message or channel link/);
  assert.throws(() => parseSlackUrl('nope'), /not a Slack link/);
});

test('the Web API is called form-encoded (read methods reject JSON bodies)', async () => {
  let seen = null;
  const call = createSlackApi({
    getToken: async () => 'xoxb-test',
    fetch: async (url, opts) => {
      seen = { url, opts };
      return { status: 200, json: async () => ({ ok: true, messages: [] }) };
    },
  });
  await call('conversations.replies', { channel: 'C0123ABCDEF', ts: THREAD, limit: 31, unfurl_links: false, skip: undefined });
  assert.equal(seen.url, 'https://slack.com/api/conversations.replies');
  assert.equal(seen.opts.headers['content-type'], 'application/x-www-form-urlencoded');
  assert.equal(seen.opts.headers.authorization, 'Bearer xoxb-test');
  assert.equal(seen.opts.body, `channel=C0123ABCDEF&ts=${THREAD}&limit=31&unfurl_links=false`);
  const failing = createSlackApi({ getToken: async () => 'x', fetch: async () => ({ status: 200, json: async () => ({ ok: false, error: 'invalid_arguments' }) }) });
  await assert.rejects(failing('auth.test'), (err) => err.slack === 'invalid_arguments' && err.status === 502);
});

test('parseMinutes', () => {
  assert.equal(parseMinutes(30), 30);
  assert.equal(parseMinutes('45'), 45);
  assert.equal(parseMinutes('2h'), 120);
  assert.equal(parseMinutes('1h30m'), 90);
  assert.equal(parseMinutes('2d'), 2880);
  assert.equal(parseMinutes('1d12h'), 2160);
  assert.equal(parseMinutes('1w'), 10080);
  assert.equal(parseMinutes('soon'), null);
  assert.equal(parseMinutes(''), null);
});

test('plainText: mentions, links and entities', () => {
  assert.equal(plainText('hi <@U1> see <https://a.test|docs> &amp; <https://b.test>', { U1: 'Alex' }), 'hi @Alex see docs (https://a.test) & https://b.test');
  // A channel mention keeps its id, so a session can pass it to `fleet slack read`.
  assert.equal(plainText('in <#C03ABCDEF1|team-x> and <#G0ABCDEF12>'), 'in #team-x (C03ABCDEF1) and #G0ABCDEF12');
});

test('link: reads the thread, types the intro into the idle session, then messages with 👀', async (t) => {
  const fx = fixture(t);
  const link = await fx.bridge.link({ session: SID, url: URL_, minutes: '30m', task: 'artifact testing', host: 'workstation' });
  assert.match(link.id, /^sl-[0-9a-f]{6}$/);
  assert.equal(link.threadTs, THREAD);
  assert.equal(link.permalink, `${URL_}?thread_ts=${THREAD}`);

  await fx.bridge.tick();
  assert.equal(fx.sent.length, 1);
  const intro = fx.sent[0].text;
  assert.match(intro, new RegExp(`^\\[slack ${link.id}\\] You are connected to a Slack thread until`));
  assert.match(intro, /The owner's instructions for it: artifact testing/);
  assert.match(intro, /a thread you have posted in[^]*not necessarily for you/);
  assert.match(fx.sent[0].text, /Stay free to talk[^]*background subagent/);
  assert.match(intro, new RegExp(`fleet slack reply ${link.id}`));
  assert.match(intro, /Owner \(UOWNER, the owner of this session\)/);
  assert.match(intro, /Alex \(U1\)[^\n]*\n\s*How does it work\?/);
  assert.doesNotMatch(intro, /a bot/);
  // Concise by default: reactions over posts, no intro or filler.
  assert.match(intro, new RegExp(`fleet slack react ${link.id} <ts> <emoji>`));
  assert.match(intro, /No filler: no hello or intro/);
  assert.match(intro, /Never announce yourself/);
  assert.doesNotMatch(intro, /say in a few words who you are/);

  // A message in another thread, an edit, the bot itself, an old one: none delivered.
  await fx.bridge.handleEvent({ type: 'message', channel: 'C0123ABCDEF', ts: '1792778000.000001', thread_ts: '1792770000.000001', user: 'U1', text: 'elsewhere' });
  await fx.bridge.handleEvent({ type: 'message', subtype: 'message_changed', channel: 'C0123ABCDEF', ts: '1792778000.000002', thread_ts: THREAD });
  await fx.bridge.handleEvent({ type: 'message', channel: 'C0123ABCDEF', ts: '1792778000.000003', thread_ts: THREAD, user: 'UBOT', text: 'me' });
  await fx.bridge.handleEvent({ type: 'message', channel: 'C0123ABCDEF', ts: '1792777200.000001', thread_ts: THREAD, user: 'U1', text: 'How does it work?' });
  await fx.bridge.handleEvent({ type: 'message', channel: 'C0123ABCDEF', ts: '1792778000.000004', thread_ts: THREAD, user: 'U1', text: 'Is <@UBOT> there?' });
  await fx.bridge.handleEvent({ type: 'message', channel: 'C0123ABCDEF', ts: '1792778000.000005', thread_ts: THREAD, user: 'U1', text: 'And this?' });
  assert.equal((await fx.bridge.list()).links[0].pending, 2);

  // Delivered together, after the gap that lets the session show as busy.
  await fx.bridge.tick();
  assert.equal(fx.sent.length, 1);
  fx.advance(10_000);
  await fx.bridge.tick();
  assert.equal(fx.sent.length, 2);
  assert.match(fx.sent[1].text, /Alex \(U1\) at \d\d:\d\d \(ts 1792778000\.000004\) → mentions you:\nIs @you there\?/);
  assert.match(fx.sent[1].text, /And this\?/);
  await new Promise((r) => setImmediate(r));
  // 👀 only on what was addressed to it.
  assert.deepEqual(fx.slack.calls.filter((c) => c.method === 'reactions.add').map((c) => c.params.timestamp), ['1792778000.000004']);
  assert.equal((await fx.bridge.list()).links[0].pending, 0);
});

const msg = (n, text, extra = {}) => ({ type: 'message', channel: 'C0123ABCDEF', ts: `1792778100.00000${n}`, thread_ts: THREAD, user: 'U1', text, ...extra });

test('mention mode: chatter is kept as context, a mention wakes the session with it, then answers follow', async (t) => {
  const fx = fixture(t);
  const link = await fx.bridge.link({ session: SID, url: URL_, minutes: 60, host: 'h' });
  await fx.bridge.tick();
  assert.equal(fx.sent.length, 1);
  fx.advance(10_000);
  await fx.bridge.handleEvent(msg(1, 'just chatting'));
  await fx.bridge.handleEvent(msg(2, 'more chatter'));
  await fx.bridge.tick();
  assert.equal(fx.sent.length, 1, 'nothing for it yet');
  await fx.bridge.handleEvent(msg(3, '<@UBOT> what broke?'));
  await fx.bridge.tick();
  assert.equal(fx.sent.length, 2);
  assert.match(fx.sent[1].text, /something for you/);
  assert.match(fx.sent[1].text, /just chatting[\s\S]*more chatter[\s\S]*→ mentions you:\n@you what broke\?/);

  // Once it has posted, every message in its thread wakes it — unmarked: whether it is for it is
  // its own call — however long after.
  await fx.bridge.reply({ link: link.id, text: 'Looking.' });
  fx.advance(60 * 60 * 1000 - 30_000);
  await fx.bridge.handleEvent(msg(4, 'thanks, and the other one?'));
  await fx.bridge.tick();
  assert.equal(fx.sent.length, 3);
  assert.match(fx.sent[2].text, /in a thread you posted in — answer only if it is for you/);
  assert.match(fx.sent[2].text, /:\nthanks, and the other one\?/);
  assert.doesNotMatch(fx.sent[2].text, /→/);
});

test('proactive mode: every message goes in, marked as not addressed', async (t) => {
  const fx = fixture(t);
  const link = await fx.bridge.link({ session: SID, url: URL_, minutes: 60, mode: 'proactive', task: 'jump in when the demo breaks', host: 'h' });
  assert.equal(link.mode, 'proactive');
  await fx.bridge.tick();
  assert.match(fx.sent[0].text, /Step in when you can really help/);
  assert.match(fx.sent[0].text, /jump in when the demo breaks/);
  fx.advance(10_000);
  await fx.bridge.handleEvent(msg(1, 'the page is blank'));
  await fx.bridge.tick();
  assert.equal(fx.sent.length, 2);
  assert.match(fx.sent[1].text, /step in only if you should/);
  assert.equal(fx.slack.calls.filter((c) => c.method === 'reactions.add').length, 0);
  await assert.rejects(fx.bridge.link({ session: SID, url: URL_, minutes: 60, mode: 'loud', host: 'h' }), /mode must be one of/);
});

test('a session on another host: listed and typed into on its host; replies only from there', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-slack-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const slack = fakeSlack();
  const byHost = {
    workstation: [{ session_id: OTHER, name: 'local', status: 'idle', handle: '%5', backend: 'tmux' }],
    laptop: [{ session_id: SID, name: 'remote', status: 'idle', handle: '%5', backend: 'tmux' }],
  };
  const asked = [];
  const sent = [];
  const bridge = createSlackBridge({
    settings: { owner: 'UOWNER' },
    self: 'workstation',
    call: slack.call,
    listSessions: async (host) => (asked.push(host), byHost[host] ?? null),
    send: async (s, text, host) => void sent.push({ id: s.session_id, host, text }),
    file: path.join(dir, 'slack-links.json'),
  });
  // Not on the bridge's host: found by its pane on its own host.
  await assert.rejects(bridge.link({ pane: '%9', url: URL_, minutes: 30, host: 'laptop' }), /on laptop/);
  const link = await bridge.link({ pane: '%5', url: URL_, minutes: 30, host: 'laptop' });
  assert.equal(link.host, 'laptop');
  assert.equal(link.session, SID);
  await bridge.tick();
  assert.equal(sent.length, 1);
  assert.deepEqual([sent[0].id, sent[0].host], [SID, 'laptop']);
  assert.ok(asked.includes('laptop'));
  // The same pane id on the bridge's host is another session: refused.
  await assert.rejects(bridge.reply({ link: link.id, text: 'hi', pane: '%5', host: 'workstation' }), (err) => err.status === 403);
  const r = await bridge.reply({ link: link.id, text: 'hi', pane: '%5', host: 'laptop' });
  assert.equal(r.ok, true);
});

test('delivery waits while the session is busy or waiting', async (t) => {
  const fx = fixture(t, { status: 'busy' });
  await fx.bridge.link({ session: SID, url: URL_, minutes: 30, host: 'h' });
  await fx.bridge.tick();
  assert.equal(fx.sent.length, 0);
  fx.sessions[0].status = 'waiting';
  await fx.bridge.tick();
  assert.equal(fx.sent.length, 0);
  fx.sessions[0].status = 'idle';
  await fx.bridge.tick();
  assert.equal(fx.sent.length, 1);
});

test('blocked: a session waiting on its owner says so in the thread and DMs the owner, then says it continued', async (t) => {
  const fx = fixture(t, { sessionUrl: (host, id) => `http://workstation:7777/#/s/${host}/${id}` });
  fx.slack.handlers['conversations.open'] = () => ({ channel: { id: 'DOWNER' } });
  fx.slack.handlers['chat.update'] = () => ({});
  fx.slack.handlers['reactions.remove'] = () => ({});
  const link = await fx.bridge.link({ session: SID, url: URL_, minutes: 60, host: 'h' });
  await fx.bridge.tick(); // the intro goes in
  assert.equal(fx.sent.length, 1);
  const posts = () => fx.slack.calls.filter((c) => c.method === 'chat.postMessage');

  // A prompt answered quickly: nothing said.
  fx.sessions[0].status = 'waiting';
  fx.sessions[0].waiting_for = 'permission `rm -rf /tmp/x`';
  fx.advance(16_000);
  await fx.bridge.tick();
  fx.advance(16_000);
  await fx.bridge.tick();
  assert.equal(posts().length, 0);

  // Waiting past BLOCKED_AFTER_MS: one notice in the thread (the label only), one DM to the owner.
  fx.advance(BLOCKED_AFTER_MS);
  await fx.bridge.tick();
  const [notice, dm] = posts();
  assert.equal(notice.params.channel, 'C0123ABCDEF');
  assert.equal(notice.params.thread_ts, THREAD);
  assert.match(notice.params.text, /waiting on its owner/);
  assert.doesNotMatch(notice.params.text, /`/);
  assert.equal(dm.params.channel, 'DOWNER');
  assert.match(dm.params.text, /artifacts-demo\* is blocked/);
  assert.ok(dm.params.text.includes(`<http://workstation:7777/#/s/h/${SID}|Open it in Fleet>`));
  assert.ok(dm.params.text.includes(link.id));
  assert.equal((await fx.bridge.list()).links[0].blocked.what, blockedWhat('permission `rm -rf /tmp/x`'));
  fx.advance(16_000);
  await fx.bridge.tick();
  assert.equal(posts().length, 2, 'said once');

  // A message for it meanwhile: ⏳, and it waits.
  await fx.bridge.handleEvent({ type: 'message', channel: 'C0123ABCDEF', ts: '1792778000.000009', thread_ts: THREAD, user: 'U1', text: '<@UBOT> still there?' });
  assert.ok(fx.slack.calls.some((c) => c.method === 'reactions.add' && c.params.name === 'hourglass_flowing_sand' && c.params.timestamp === '1792778000.000009'));
  assert.equal(fx.sent.length, 1);

  // It moves on: both posts edited, the message goes in and loses its ⏳.
  fx.sessions[0].status = 'idle';
  fx.advance(16_000);
  await fx.bridge.tick();
  const updates = fx.slack.calls.filter((c) => c.method === 'chat.update');
  assert.deepEqual(updates.map((c) => c.params.channel), ['C0123ABCDEF', 'DOWNER']);
  assert.match(updates[0].params.text, /Continued/);
  assert.match(updates[1].params.text, /no longer blocked/);
  assert.equal(fx.sent.length, 2);
  assert.ok(fx.slack.calls.some((c) => c.method === 'reactions.remove' && c.params.timestamp === '1792778000.000009'));
  assert.equal((await fx.bridge.list()).links[0].blocked, null);
});

test('blocked: nothing is said for a session that never got to the thread', async (t) => {
  const fx = fixture(t, { status: 'waiting' });
  await fx.bridge.link({ session: SID, url: URL_, minutes: 60, host: 'h' });
  for (let i = 0; i < 6; i++) {
    await fx.bridge.tick();
    fx.advance(16_000);
  }
  assert.equal(fx.sent.length, 0);
  assert.equal(fx.slack.calls.filter((c) => c.method === 'chat.postMessage').length, 0);
});

test('several owners (slack.owners): each is marked; the blocked DM goes to the one who started it, else to nobody', async (t) => {
  const settings = { owner: 'UOWNER', owners: ['U1'] };
  const fx = fixture(t, { settings });
  fx.slack.handlers['conversations.open'] = ({ users }) => ({ channel: { id: `D-${users}` } });
  const dms = () => fx.slack.calls.filter((c) => c.method === 'chat.postMessage' && String(c.params.channel).startsWith('D-'));
  const block = async (l) => {
    fx.advance(16_000);
    await fx.bridge.tick(); // the intro: the session has been in the thread
    assert.ok(fx.sent.at(-1).text.includes(l.id));
    fx.sessions[0].status = 'waiting';
    fx.sessions[0].waiting_for = 'permission';
    fx.advance(16_000);
    await fx.bridge.tick();
    fx.advance(BLOCKED_AFTER_MS);
    await fx.bridge.tick();
    fx.sessions[0].status = 'idle';
    fx.slack.handlers['chat.update'] = () => ({});
    fx.slack.handlers['reactions.remove'] = () => ({});
    fx.advance(16_000);
    await fx.bridge.tick();
    await fx.bridge.unlink(l.id);
  };

  // Linked by hand (no starter): two owners, so nobody is DMed; the thread still is told.
  const a = await fx.bridge.link({ session: SID, url: URL_, minutes: 60, host: 'h' });
  await fx.bridge.tick();
  assert.match(fx.sent.at(-1).text, /Owner \(UOWNER, the owner of this session\)/);
  assert.match(fx.sent.at(-1).text, /Alex \(U1, the owner of this session\)/);
  await block(a);
  assert.equal(dms().length, 0);
  assert.ok(fx.slack.calls.some((c) => c.method === 'chat.postMessage' && /waiting on its owner/.test(c.params.text)));

  // Started from Slack by an owner: the DM goes to them.
  const b = await fx.bridge.link({ session: SID, url: URL_, minutes: 60, host: 'h', firstFrom: 'U1', first: 'go' });
  assert.equal(b.startedBy.owner, true);
  await block(b);
  assert.deepEqual(dms().map((c) => c.params.channel), ['D-U1']);

  // One owner left (a config change, live): theirs, whoever linked it.
  settings.owners = [];
  const c = await fx.bridge.link({ session: SID, url: URL_, minutes: 60, host: 'h' });
  await block(c);
  assert.deepEqual(dms().map((x) => x.params.channel), ['D-U1', 'D-UOWNER']);
  assert.deepEqual((await fx.bridge.status()).owners, ['UOWNER']);
});

test('two sessions on one app: each gets the other\'s posts, marked, never its own or the bridge\'s; posts as "<app> (<session>)"', async (t) => {
  const fx = fixture(t);
  fx.slack.handlers['bots.info'] = () => ({ bot: { id: 'B1', name: 'Mac Studio' } });
  // A follows the thread, B the whole channel (and posts in A's thread).
  const a = await fx.bridge.link({ session: SID, url: URL_, minutes: 60, host: 'h' });
  fx.slack.handlers['conversations.history'] = () => ({ messages: [] });
  const b = await fx.bridge.link({ session: OTHER, url: CHANNEL_URL, minutes: 60, host: 'h' });
  await fx.bridge.tick();
  fx.advance(10_000);
  await fx.bridge.tick(); // both intros in
  assert.equal(fx.sent.length, 2);
  const posted = (r, text) => ({ type: 'message', subtype: 'bot_message', channel: 'C0123ABCDEF', ts: r.ts, thread_ts: THREAD, user: 'UBOT', bot_id: 'B1', username: 'x', text });

  // A posts (so its thread wakes it), as "Mac Studio (artifacts-demo)".
  const ra = await fx.bridge.reply({ link: a.id, text: 'I am on it', pane: '%5' });
  assert.equal(fx.slack.calls.findLast((c) => c.method === 'chat.postMessage').params.username, 'Mac Studio (artifacts-demo)');
  await fx.bridge.handleEvent(posted(ra, 'I am on it'));
  // B's post: its event arrives before its reply returned (unmatched), then goes in to A only.
  const ts = '1792779999.000099';
  await fx.bridge.handleEvent(posted({ ts }, 'The owner says: fix forward'));
  fx.slack.handlers['chat.postMessage'] = () => ({ ts });
  await fx.bridge.reply({ link: b.id, text: 'The owner says: fix forward', thread: THREAD, pane: '%6' });
  // The bridge's own notice (no session posted it): nobody.
  await fx.bridge.handleEvent(posted({ ts: '1792779999.000100' }, ':double_vertical_bar: _Paused_'));
  fx.advance(10_000);
  await fx.bridge.tick();
  const toA = fx.sent.filter((x) => x.id === SID).at(-1).text;
  assert.match(toA, /session "other" \(another Claude Code session, posting through this same Slack app\)[^\n]*:\nThe owner says: fix forward/);
  assert.doesNotMatch(toA, /Paused/);
  assert.equal(fx.sent.filter((x) => x.id === OTHER).length, 1, 'B: its intro only — not its own post, not A\'s (B never posted before A did… and A\'s came first)');
  const { links } = await fx.bridge.list();
  assert.equal(links.find((l) => l.id === b.id).pending, 1, 'A\'s post waits in B as context (A\'s thread is A\'s)');

  // History: B's post is a session's, not "you", for A.
  fx.slack.handlers['conversations.replies'] = () => ({ messages: [{ ts, thread_ts: THREAD, user: 'UBOT', bot_id: 'B1', subtype: 'bot_message', text: 'x' }, { ts: ra.ts, thread_ts: THREAD, user: 'UBOT', bot_id: 'B1', text: 'y' }] });
  const h = await fx.bridge.history({ link: a.id, pane: '%5' });
  assert.deepEqual(h.messages.map((m) => [m.session, m.you]), [['other', false], [null, true]]);
});

test('two sessions answering each other: at most 5 wakes per 10 min, the rest is context', async (t) => {
  const fx = fixture(t);
  const a = await fx.bridge.link({ session: SID, url: URL_, minutes: 60, host: 'h' });
  fx.slack.handlers['conversations.history'] = () => ({ messages: [] });
  const b = await fx.bridge.link({ session: OTHER, url: CHANNEL_URL, minutes: 60, host: 'h' });
  await fx.bridge.reply({ link: a.id, text: 'hi', pane: '%5' });
  for (let i = 0; i < 7; i++) {
    const r = await fx.bridge.reply({ link: b.id, text: `ping ${i}`, thread: THREAD, pane: '%6' });
    await fx.bridge.handleEvent({ type: 'message', channel: 'C0123ABCDEF', ts: r.ts, thread_ts: THREAD, user: 'UBOT', bot_id: 'B1', text: `ping ${i}` });
  }
  // What A's link holds: 5 that wake it, 2 capped (context only).
  const st = JSON.parse(fs.readFileSync(path.join(fx.dir, 'slack-links.json'), 'utf8'));
  const pending = (st.links ?? st).find((l) => l.id === a.id).pending;
  assert.deepEqual(pending.map((m) => Boolean(m.capped)), [false, false, false, false, false, true, true]);
  fx.advance(11 * 60_000);
  const r = await fx.bridge.reply({ link: b.id, text: 'later', thread: THREAD, pane: '%6' });
  await fx.bridge.handleEvent({ type: 'message', channel: 'C0123ABCDEF', ts: r.ts, thread_ts: THREAD, user: 'UBOT', bot_id: 'B1', text: 'later' });
  const st2 = JSON.parse(fs.readFileSync(path.join(fx.dir, 'slack-links.json'), 'utf8'));
  assert.equal((st2.links ?? st2).find((l) => l.id === a.id).pending.at(-1).capped, false);
});

test('react: an emoji on a message of the conversation, only for the linked session', async (t) => {
  const fx = fixture(t);
  const link = await fx.bridge.link({ session: SID, url: URL_, minutes: 5, host: 'h' });
  const r = await fx.bridge.react({ link: link.id, ts: '1792778000.000004', emoji: ':white_check_mark:', pane: '%5' });
  assert.deepEqual(r, { ok: true, link: link.id, channel: 'C0123ABCDEF', ts: '1792778000.000004', emoji: 'white_check_mark', removed: false });
  const add = fx.slack.calls.findLast((c) => c.method === 'reactions.add');
  assert.deepEqual(add.params, { channel: 'C0123ABCDEF', timestamp: '1792778000.000004', name: 'white_check_mark' });
  await fx.bridge.react({ link: link.id, ts: '1792778000.000004', emoji: 'thumbsup', remove: true, pane: '%5' });
  assert.equal(fx.slack.calls.findLast((c) => c.method === 'reactions.remove').params.name, 'thumbsup');
  // A reaction is not a post: it does not join a thread.
  assert.equal(fx.slack.calls.filter((c) => c.method === 'chat.postMessage').length, 0);

  await assert.rejects(fx.bridge.react({ link: link.id, ts: '1792778000.000004', emoji: 'ok', pane: '%6' }), { status: 403 });
  await assert.rejects(fx.bridge.react({ link: link.id, ts: 'nope', emoji: 'ok' }), { status: 400 });
  await assert.rejects(fx.bridge.react({ link: link.id, ts: '1792778000.000004', emoji: 'two words' }), { status: 400 });
  fx.advance(6 * 60 * 1000);
  await assert.rejects(fx.bridge.react({ link: link.id, ts: '1792778000.000004', emoji: 'ok' }), { status: 410 });
});

test('invite: people into the channel of the conversation, only for the linked session', async (t) => {
  const fx = fixture(t);
  const link = await fx.bridge.link({ session: SID, url: URL_, minutes: 5, host: 'h' });
  fx.slack.handlers['users.list'] = () => ({ members: MEMBERS });
  fx.slack.handlers['users.info'] = ({ user }) => ({ user: [...MEMBERS, { id: 'UBOT0001', name: 'abot', is_bot: true, profile: {} }].find((m) => m.id === user) });
  fx.slack.handlers['conversations.invite'] = ({ users }) => {
    if (users === 'U1') throw Object.assign(new SlackError('Slack conversations.invite: already_in_channel', 502), { slack: 'already_in_channel' });
    return { channel: { id: 'C0123ABCDEF' } };
  };
  const r = await fx.bridge.invite({ link: link.id, people: ['<@U0SAM0001>', '@alex', 'Sam Lee'], pane: '%5' });
  assert.deepEqual(r, {
    ok: true,
    link: link.id,
    channel: 'C0123ABCDEF',
    people: [
      { user: 'U0SAM0001', name: 'Sam', invited: true },
      { user: 'U1', name: 'Alex', invited: false },
    ],
  });
  // One call per person (one already there fails no one else), the same person once; nothing posted.
  assert.deepEqual(fx.slack.calls.filter((c) => c.method === 'conversations.invite').map((c) => c.params), [
    { channel: 'C0123ABCDEF', users: 'U0SAM0001' },
    { channel: 'C0123ABCDEF', users: 'U1' },
  ]);
  assert.equal(fx.slack.calls.filter((c) => c.method === 'chat.postMessage').length, 0);

  // Never a guess, never a bot: nothing is invited when one name is unclear.
  const before = fx.slack.calls.length;
  await assert.rejects(fx.bridge.invite({ link: link.id, people: ['Sam', '@al'] }), /matches 2 people/);
  await assert.rejects(fx.bridge.invite({ link: link.id, people: ['UBOT0001'] }), /not a person the app can invite/);
  assert.equal(fx.slack.calls.slice(before).filter((c) => c.method === 'conversations.invite').length, 0);
  await assert.rejects(fx.bridge.invite({ link: link.id, people: ['U0SAM0001'], pane: '%6' }), { status: 403 });
  await assert.rejects(fx.bridge.invite({ link: link.id, people: [] }), /name who to invite/);
  fx.slack.handlers['conversations.invite'] = () => {
    throw Object.assign(new SlackError('Slack conversations.invite: missing_scope', 502), { slack: 'missing_scope' });
  };
  await assert.rejects(fx.bridge.invite({ link: link.id, people: ['U0SAM0001'] }), /channels:write\.invites/);
  fx.advance(6 * 60 * 1000);
  await assert.rejects(fx.bridge.invite({ link: link.id, people: ['U0SAM0001'] }), { status: 410, message: /no one invited/ });
});

test('reply: a mention of someone not in the channel is held back, unless --anyway', async (t) => {
  const fx = fixture(t);
  const link = await fx.bridge.link({ session: SID, url: URL_, minutes: 5, host: 'h' });
  fx.slack.handlers['conversations.members'] = () => ({ members: ['UOWNER', 'UBOT'] });
  const posts = () => fx.slack.calls.filter((c) => c.method === 'chat.postMessage').length;
  const before = posts();
  await assert.rejects(fx.bridge.reply({ link: link.id, text: '<@U1> and <@UOWNER>, have a look', pane: '%5' }), (e) => {
    assert.equal(e.status, 409);
    assert.match(e.message, /Alex \(U1\) is not in this channel/);
    assert.ok(e.message.includes(`fleet slack invite ${link.id} U1`));
    assert.match(e.message, /--anyway/);
    return true;
  });
  assert.equal(posts(), before);
  // In the channel (or the app itself), or posted anyway: it goes.
  assert.equal((await fx.bridge.reply({ link: link.id, text: '<@UOWNER> <@UBOT> look', pane: '%5' })).ok, true);
  assert.equal((await fx.bridge.reply({ link: link.id, text: '<@U1> look', anyway: true, pane: '%5' })).ok, true);
  // Members that cannot be listed: fail open.
  fx.slack.handlers['conversations.members'] = () => {
    throw Object.assign(new SlackError('Slack conversations.members: missing_scope', 502), { slack: 'missing_scope' });
  };
  assert.equal((await fx.bridge.reply({ link: link.id, text: '<@U1> look', pane: '%5' })).ok, true);
  assert.equal(posts(), before + 3);
});

test('reply: a one-on-one DM is not checked for mentions', async (t) => {
  const fx = fixture(t);
  fx.slack.handlers['conversations.history'] = () => ({ messages: [] });
  fx.slack.handlers['conversations.members'] = () => ({ members: [] });
  const link = await fx.bridge.link({ session: SID, url: 'https://team.slack.com/archives/D0123ABCDEF', minutes: 5, host: 'h' });
  assert.equal((await fx.bridge.reply({ link: link.id, text: 'ask <@U1>', pane: '%5' })).ok, true);
  assert.equal(fx.slack.calls.filter((c) => c.method === 'conversations.members').length, 0);
});

test('invite: a DM connection has no one to invite', async (t) => {
  const fx = fixture(t);
  fx.slack.handlers['conversations.history'] = () => ({ messages: [] });
  const link = await fx.bridge.link({ session: SID, url: 'https://team.slack.com/archives/D0123ABCDEF', minutes: 5, host: 'h' });
  await assert.rejects(fx.bridge.invite({ link: link.id, people: ['UOWNER'], pane: '%5' }), /a DM has no one to invite/);
  assert.equal(fx.slack.calls.filter((c) => c.method === 'conversations.invite').length, 0);
  // Its intro has no invite rule; a channel's has.
  assert.doesNotMatch(linkPrompt(link), /fleet slack invite/);
  assert.match(linkPrompt({ ...link, channel: 'C0123ABCDEF' }), new RegExp(`fleet slack invite ${link.id} <@name \\| user id>…`));
});

test('blockedWhat: a short label without Slack markup', () => {
  assert.equal(blockedWhat(null), 'input needed');
  assert.equal(blockedWhat('exec `approval`  <now>'), 'exec approval now');
  assert.ok(blockedWhat('x'.repeat(200)).length <= 60);
});

test('reply: posts in the thread, only for the linked session, only while linked', async (t) => {
  const fx = fixture(t);
  const link = await fx.bridge.link({ session: SID, url: URL_, minutes: 5, host: 'h' });
  const r = await fx.bridge.reply({ link: link.id, text: 'Bok! Here to help.', pane: '%5' });
  assert.equal(r.threadTs, THREAD);
  // The new message's own ts and permalink: a bot finds its post again without matching on text.
  assert.match(r.ts, /^\d{10}\.\d{6}$/);
  assert.equal(typeof r.permalink, 'string');
  const post = fx.slack.calls.findLast((c) => c.method === 'chat.postMessage');
  assert.deepEqual(post.params, { channel: 'C0123ABCDEF', text: 'Bok! Here to help.', thread_ts: THREAD, unfurl_links: false, unfurl_media: false });

  await assert.rejects(fx.bridge.reply({ link: link.id, text: 'hi', pane: '%6' }), { status: 403 });
  await assert.rejects(fx.bridge.reply({ link: link.id, text: '  ' }), { status: 400 });
  await assert.rejects(fx.bridge.reply({ link: 'sl-000000', text: 'hi' }), { status: 404 });
  await assert.rejects(fx.bridge.reply({ link: 'nope', text: 'hi' }), { status: 400 });

  fx.advance(6 * 60 * 1000);
  await assert.rejects(fx.bridge.reply({ link: link.id, text: 'late' }), { status: 410 });
  const { links, ended } = await fx.bridge.list();
  assert.equal(links.length, 0);
  assert.equal(ended[0].endReason, 'expired');
  // It had replied, yet nothing is posted when the link ends.
  assert.ok(!fx.slack.calls.some((c) => /left the conversation/.test(c.params?.text ?? '')));
});

test('goodbye: never posted, unlinked or expired', async (t) => {
  const fx = fixture(t);
  const goodbyes = () => fx.slack.calls.filter((c) => /left the conversation/.test(c.params?.text ?? '')).length;
  // A thread link the session replied in, unlinked: deliberate, so nothing posted.
  const a = await fx.bridge.link({ session: SID, url: URL_, minutes: 5, host: 'h' });
  await fx.bridge.reply({ link: a.id, text: 'hi', pane: '%5' });
  await fx.bridge.unlink(a.id);
  assert.equal(goodbyes(), 0);
  // A link that expires: nothing posted either.
  fx.slack.handlers['conversations.history'] = () => ({ messages: [] });
  const b = await fx.bridge.link({ session: SID, url: 'https://team.slack.com/archives/C0123ABCDEF', minutes: 5, host: 'h' });
  await fx.bridge.reply({ link: b.id, text: 'hi', pane: '%5', thread: THREAD });
  fx.advance(6 * 60 * 1000);
  await assert.rejects(fx.bridge.reply({ link: b.id, text: 'late' }), { status: 410 });
  assert.equal(goodbyes(), 0);
});

test('a renamed session (/rename): list shows the name it has now', async (t) => {
  const fx = fixture(t);
  await fx.bridge.link({ session: SID, url: URL_, minutes: 30, host: 'h' });
  assert.equal((await fx.bridge.list()).links[0].sessionName, 'artifacts-demo');
  fx.sessions[0].display_title = 'release-bot';
  assert.equal((await fx.bridge.list()).links[0].sessionName, 'release-bot');
  assert.equal((await fx.bridge.status()).links[0].sessionName, 'release-bot');
});

test('slack.owner changed while linked: messages mark the owner it is now', async (t) => {
  const settings = { owner: 'UOWNER' };
  const fx = fixture(t, { settings, status: 'idle' });
  const link = await fx.bridge.link({ session: SID, url: URL_, minutes: 30, mode: 'proactive', host: 'h' });
  await fx.bridge.tick(); // the intro
  settings.owner = 'U1'; // what the server's reload does after `fleet config set slack.owner U1`
  fx.advance(10_000);
  await fx.bridge.handleEvent({ type: 'message', channel: 'C0123ABCDEF', ts: '1792778300.000001', thread_ts: THREAD, user: 'U1', text: 'go' });
  await fx.bridge.tick();
  assert.match(fx.sent.at(-1).text, new RegExp(`\\[slack ${link.id}\\]`));
  assert.match(fx.sent.at(-1).text, /\(U1, the owner of this session\)/);
});

test('expiry: messages after the end are not delivered; a link never used leaves quietly', async (t) => {
  const fx = fixture(t, { status: 'busy' });
  const link = await fx.bridge.link({ session: SID, url: URL_, minutes: 1, host: 'h' });
  fx.advance(61_000);
  await fx.bridge.tick();
  await fx.bridge.handleEvent({ type: 'message', channel: 'C0123ABCDEF', ts: '1792778000.000009', thread_ts: THREAD, user: 'U1', text: 'late' });
  fx.sessions[0].status = 'idle';
  await fx.bridge.tick();
  assert.equal(fx.sent.length, 0);
  assert.equal((await fx.bridge.list()).ended[0].id, link.id);
  assert.equal(fx.slack.calls.filter((c) => c.method === 'chat.postMessage').length, 0);
});

test('link: validation, renewal, unlink, and a conversation the app cannot see', async (t) => {
  const fx = fixture(t);
  await assert.rejects(fx.bridge.link({ session: SID, url: URL_, minutes: 0, host: 'h' }), /minutes must be/);
  await assert.rejects(fx.bridge.link({ session: SID, url: URL_, minutes: 'always', host: 'h' }), /minutes must be/);
  await assert.rejects(fx.bridge.link({ session: SID, url: URL_, minutes: '1w1m', host: 'h' }), /minutes must be 1–10080 .*or forever/);
  await assert.rejects(fx.bridge.link({ session: 'cccccccc-0000', url: URL_, minutes: 5, host: 'h' }), { status: 404 });
  await assert.rejects(fx.bridge.link({ url: URL_, minutes: 5, host: 'h' }), /session \(or pane\) is required/);

  const a = await fx.bridge.link({ pane: '%5', url: URL_, minutes: 5, host: 'h' });
  const b = await fx.bridge.link({ session: SID, url: URL_, minutes: 60, task: 'new task', host: 'h' });
  assert.equal(b.id, a.id);
  assert.equal(b.renewed, true);
  assert.equal(b.task, 'new task');
  assert.equal((await fx.bridge.list()).links.length, 1);

  assert.equal((await fx.bridge.unlink(a.id)).endReason, 'unlinked');
  await assert.rejects(fx.bridge.unlink(a.id), { status: 404 });

  fx.slack.handlers['conversations.replies'] = () => {
    throw Object.assign(new Error('Slack conversations.replies: not_in_channel'), { slack: 'not_in_channel', status: 502 });
  };
  await assert.rejects(fx.bridge.link({ session: SID, url: URL_, minutes: 5, host: 'h' }), /invite it there first/);
});

test('a channel link: every thread in it, replies take --thread', async (t) => {
  const fx = fixture(t);
  fx.slack.handlers['conversations.history'] = () => ({ messages: [] });
  const link = await fx.bridge.link({ session: SID, url: 'https://team.slack.com/archives/D0123ABCDEF', minutes: 5, host: 'h' });
  assert.equal(link.threadTs, null);
  await fx.bridge.tick();
  assert.match(fx.sent[0].text, /a Slack conversation/);
  assert.match(fx.sent[0].text, /--thread <ts>/);
  await fx.bridge.handleEvent({ type: 'message', channel: 'D0123ABCDEF', ts: '1792778000.000001', user: 'U1', text: 'top' });
  fx.advance(10_000);
  await fx.bridge.tick();
  assert.match(fx.sent[1].text, /thread 1792778000\.000001/);
  await fx.bridge.reply({ link: link.id, text: 'answer', thread: '1792778000.000001' });
  assert.equal(fx.slack.calls.findLast((c) => c.method === 'chat.postMessage').params.thread_ts, '1792778000.000001');
  await fx.bridge.reply({ link: link.id, text: 'top-level' });
  assert.equal(fx.slack.calls.findLast((c) => c.method === 'chat.postMessage').params.thread_ts, undefined);
});

test('reply with blocks: Block Kit blocks go with the fallback text, in a thread only', async (t) => {
  const fx = fixture(t);
  const link = await fx.bridge.link({ session: SID, url: URL_, minutes: 5, host: 'h' });
  const cell = (text) => ({ type: 'rich_text', elements: [{ type: 'rich_text_section', elements: [{ type: 'text', text }] }] });
  const blocks = [{ type: 'header', text: { type: 'plain_text', text: 'Report' } }, { type: 'table', rows: [[cell('a'), cell('b')]] }];
  await fx.bridge.reply({ link: link.id, text: 'Report fallback', blocks, pane: '%5' });
  const post = fx.slack.calls.findLast((c) => c.method === 'chat.postMessage');
  assert.deepEqual(post.params, { channel: 'C0123ABCDEF', text: 'Report fallback', blocks, thread_ts: THREAD, unfurl_links: false, unfurl_media: false });
  // Sent form-encoded as Slack takes it: the blocks as one JSON field.
  assert.equal(new URLSearchParams(formBody(post.params)).get('blocks'), JSON.stringify(blocks));

  const n = fx.slack.calls.length;
  await assert.rejects(fx.bridge.reply({ link: link.id, text: '', blocks }), (err) => err.status === 400 && /fallback/.test(err.message));
  await assert.rejects(fx.bridge.reply({ link: link.id, text: 'x', blocks: [] }), (err) => err.status === 400 && /non-empty array/.test(err.message));
  await assert.rejects(fx.bridge.reply({ link: link.id, text: 'x', blocks: { type: 'divider' } }), { status: 400 });
  await assert.rejects(fx.bridge.reply({ link: link.id, text: 'x', blocks: [{ type: 'divider' }, 'text'] }), (err) => /blocks\[1\]/.test(err.message));
  await assert.rejects(fx.bridge.reply({ link: link.id, text: 'x', blocks: Array(51).fill({ type: 'divider' }) }), (err) => /max 50/.test(err.message));
  assert.equal(fx.slack.calls.length, n, 'nothing reaches Slack');

  // What Slack refuses comes back as a 400 with its reason.
  fx.slack.handlers['chat.postMessage'] = () => {
    throw Object.assign(new SlackError('Slack chat.postMessage: invalid_blocks', 502), { slack: 'invalid_blocks', details: ['[ERROR] must provide a string [json-pointer:/blocks/0/text/text]'] });
  };
  await assert.rejects(fx.bridge.reply({ link: link.id, text: 'x', blocks: [{ type: 'header', text: {} }] }), (err) => err.status === 400 && /\(invalid_blocks\): \[ERROR\] must provide a string/.test(err.message) && /nothing posted/.test(err.message));
});

test('reply with blocks: a channel link takes them only in a thread', async (t) => {
  const fx = fixture(t);
  fx.slack.handlers['conversations.history'] = () => ({ messages: [] });
  const link = await fx.bridge.link({ session: SID, url: CHANNEL_URL, minutes: 5, host: 'h' });
  const blocks = [{ type: 'section', text: { type: 'mrkdwn', text: 'hi' } }];
  await assert.rejects(fx.bridge.reply({ link: link.id, text: 'Headline', blocks }), (err) => err.status === 400 && /headline/.test(err.message));
  const head = (await fx.bridge.reply({ link: link.id, text: 'Headline' })).ts;
  await fx.bridge.reply({ link: link.id, text: 'Details', blocks, thread: head });
  const post = fx.slack.calls.findLast((c) => c.method === 'chat.postMessage');
  assert.equal(post.params.thread_ts, head);
  assert.deepEqual(post.params.blocks, blocks);
});

test('createSlackApi: an error keeps what Slack says is wrong', async () => {
  const fetch = async () => ({ status: 200, json: async () => ({ ok: false, error: 'invalid_blocks', response_metadata: { messages: ['[ERROR] bad'] } }) });
  const call = createSlackApi({ getToken: async () => 'xoxb-test', fetch });
  await assert.rejects(call('chat.postMessage', {}), (err) => err.slack === 'invalid_blocks' && err.details[0] === '[ERROR] bad');
});

test('a channel link: threads first — answers in threads, top-level only a one-line headline', async (t) => {
  const fx = fixture(t);
  fx.slack.handlers['conversations.history'] = () => ({ messages: [] });
  const link = await fx.bridge.link({ session: SID, url: 'https://team.slack.com/archives/C0123ABCDEF', minutes: 5, host: 'h' });
  await fx.bridge.tick();
  assert.match(fx.sent[0].text, /Threads first/);
  const msg = { ts: '1792778000.000001', threadTs: '1792778000.000001', user: 'U1', text: 'top', mention: true };
  assert.match(messagesPrompt(link, [msg]), /--thread <ts>` in the message's thread/);
  assert.doesNotMatch(messagesPrompt({ ...link, threadTs: '1792778000.000001' }, [msg]), /--thread/);
  await assert.rejects(fx.bridge.reply({ link: link.id, text: 'Headline\nand the details' }), (err) => err.status === 400 && /headline/.test(err.message));
  await assert.rejects(fx.bridge.reply({ link: link.id, text: 'x'.repeat(301) }), { status: 400 });
  const head = (await fx.bridge.reply({ link: link.id, text: 'Release 1.2 is out' })).ts;
  await fx.bridge.reply({ link: link.id, text: 'Details:\n- one\n- two', thread: head });
  assert.equal(fx.slack.calls.findLast((c) => c.method === 'chat.postMessage').params.thread_ts, head);
});

test('a one-on-one DM link: no threads-first rule, long top-level posts go through', async (t) => {
  const fx = fixture(t);
  fx.slack.handlers['conversations.history'] = () => ({ messages: [] });
  const link = await fx.bridge.link({ session: SID, url: 'https://team.slack.com/archives/D0123ABCDEF', minutes: 5, host: 'h' });
  await fx.bridge.tick();
  assert.doesNotMatch(fx.sent[0].text, /Threads first/);
  assert.equal((await fx.bridge.reply({ link: link.id, text: 'Line one\nline two' })).ok, true);
});

test('a channel link in mention mode: the threads it posted in wake it, others stay context', async (t) => {
  const fx = fixture(t);
  fx.slack.handlers['conversations.history'] = () => ({ messages: [] });
  const link = await fx.bridge.link({ session: SID, url: 'https://team.slack.com/archives/C0123ABCDEF', minutes: 60, host: 'h' });
  await fx.bridge.tick();
  const said = (ts, text, thread_ts) => fx.bridge.handleEvent({ type: 'message', channel: 'C0123ABCDEF', ts, user: 'U1', text, ...(thread_ts ? { thread_ts } : {}) });
  await fx.bridge.reply({ link: link.id, text: 'answer', thread: '1792778000.000001' });
  const top = (await fx.bridge.reply({ link: link.id, text: 'top-level' })).ts;
  fx.advance(10_000);
  await said('1792778100.000001', 'elsewhere', '1792778050.000001');
  await fx.bridge.tick();
  assert.equal(fx.sent.length, 1, 'a thread it never posted in is context');
  await said('1792778200.000001', 'on its top-level post', top);
  await fx.bridge.tick();
  assert.equal(fx.sent.length, 2);
  assert.match(fx.sent[1].text, /answer only if it is for you[\s\S]*elsewhere[\s\S]*on its top-level post/);
  fx.advance(10_000);
  await said('1792778300.000001', 'in the answered thread', '1792778000.000001');
  await fx.bridge.tick();
  assert.equal(fx.sent.length, 3);
});

const MEMBERS = [
  { id: 'U1', name: 'alex', real_name: 'Alex Šimić', profile: { display_name: 'Alex', real_name: 'Alex Šimić' } },
  { id: 'U2', name: 'alexandra', real_name: 'Alexandra Kos', profile: { display_name: '', real_name: 'Alexandra Kos' } },
  { id: 'U0SAM0001', name: 'sam', real_name: 'Sam Lee', profile: { display_name: 'Sam', real_name: 'Sam Lee' } },
  { id: 'U4', name: 'gone', real_name: 'Gone Person', deleted: true, profile: {} },
  { id: 'UB', name: 'somebot', is_bot: true, profile: {} },
];

test('parsePerson / matchPeople: ids, names, exact before prefix, no deleted or bots', () => {
  assert.deepEqual(parsePerson('U0123ABC'), { id: 'U0123ABC' });
  assert.deepEqual(parsePerson('<@U0123ABC|alex>'), { id: 'U0123ABC' });
  assert.deepEqual(parsePerson(' @Alex Šimić '), { name: 'alex simic' });
  assert.throws(() => parsePerson('@'), /name the person/);
  assert.deepEqual(matchPeople(MEMBERS, 'alex').map((u) => u.id), ['U1']);
  assert.deepEqual(matchPeople(MEMBERS, 'simic').map((u) => u.id), ['U1']);
  assert.deepEqual(matchPeople(MEMBERS, 'al').map((u) => u.id), ['U1', 'U2']);
  assert.deepEqual(matchPeople(MEMBERS, 'gone'), []);
  assert.deepEqual(matchPeople(MEMBERS, 'somebot'), []);
});

test('a DM link: a person instead of a URL — the app\'s DM with them, every message for the session', async (t) => {
  const fx = fixture(t);
  fx.slack.handlers['users.list'] = ({ cursor }) => (cursor ? { members: MEMBERS.slice(2) } : { members: MEMBERS.slice(0, 2), response_metadata: { next_cursor: 'p2' } });
  fx.slack.handlers['auth.test'] = () => ({ user_id: 'UBOT', bot_id: 'B1', team: 'Team', url: 'https://team.slack.com/' });
  fx.slack.handlers['conversations.open'] = ({ users }) => ({ channel: { id: `D0${users}XYZ` } });
  fx.slack.handlers['conversations.history'] = () => ({ messages: [] });

  await assert.rejects(fx.bridge.link({ session: SID, url: '@al', minutes: 30, host: 'h' }), /matches 2 people — name one: Alex Šimić \(@alex, U1\); Alexandra Kos/);
  await assert.rejects(fx.bridge.link({ session: SID, url: '@nobody', minutes: 30, host: 'h' }), (e) => e.status === 404);
  const link = await fx.bridge.link({ session: SID, url: '@Sam', minutes: 30, task: 'greet Sam and explain the demo', host: 'h' });
  assert.equal(link.channel, 'D0U0SAM0001XYZ');
  assert.equal(link.threadTs, null);
  assert.deepEqual(link.dm, { user: 'U0SAM0001', name: 'Sam' });
  assert.equal(link.permalink, 'https://team.slack.com/team/U0SAM0001');
  assert.deepEqual(fx.slack.calls.find((c) => c.method === 'conversations.open').params, { users: 'U0SAM0001' });

  await fx.bridge.tick();
  assert.match(fx.sent[0].text, /connected to a Slack DM with Sam/);
  assert.match(fx.sent[0].text, /if the instructions say to start, post a short opener now/);
  assert.doesNotMatch(fx.sent[0].text, /--thread/);
  fx.advance(10_000);
  await fx.bridge.handleEvent({ type: 'message', channel: 'D0U0SAM0001XYZ', channel_type: 'im', ts: '1792778000.000001', user: 'U0SAM0001', text: 'hi, what is this?' });
  await fx.bridge.tick();
  assert.equal(fx.sent.length, 2);
  assert.match(fx.sent[1].text, /New in the DM with Sam — something for you/);
  assert.match(fx.sent[1].text, /Sam \(U0SAM0001\) at \d\d:\d\d \(ts \d{10}\.\d{6}\) → to you:\nhi, what is this\?/);

  // By id, again: the same DM — renewed.
  const again = await fx.bridge.link({ session: SID, user: 'U0SAM0001', minutes: 60, host: 'h' });
  assert.equal(again.renewed, true);
});

test('a DM link without the im:write scope says so', async (t) => {
  const fx = fixture(t);
  fx.slack.handlers['conversations.open'] = () => {
    throw Object.assign(new Error('missing_scope'), { slack: 'missing_scope' });
  };
  await assert.rejects(fx.bridge.link({ session: SID, user: 'U0ALEX001', minutes: 30, host: 'h' }), /im:write/);
});

test('prompts stay under the send cap', () => {
  const link = { id: 'sl-abcdef', threadTs: THREAD, until: 1_800_000_000_000, permalink: URL_, task: '', owner: null };
  const many = Array.from({ length: 50 }, (_, i) => ({ ts: `17927772${String(i).padStart(2, '0')}.000001`, threadTs: THREAD, user: 'U1', text: 'x'.repeat(2000), files: [] }));
  assert.ok(linkPrompt(link, { history: many }).length < 8000);
  assert.match(linkPrompt(link, { history: many }), /earlier messages left out/);
  assert.ok(messagesPrompt(link, many).length < 8000);
  // A link that ends another day says which.
  assert.match(linkPrompt({ ...link, createdAt: link.until - 2 * 24 * 3600 * 1000 }), /until [A-Z][a-z]{2} \d{1,2} [A-Z][a-z]{2} \d\d:\d\d:/);
  assert.match(linkPrompt({ ...link, createdAt: link.until - 60 * 1000 }), /until \d\d:\d\d:/);
});

test('socket client: opens, acks every envelope, hands events on, reconnects on disconnect', async () => {
  const sockets = [];
  class FakeWs {
    constructor(url) {
      this.url = url;
      this.sent = [];
      this.listeners = {};
      sockets.push(this);
    }
    addEventListener(type, fn) {
      this.listeners[type] = fn;
    }
    send(data) {
      this.sent.push(JSON.parse(data));
    }
    close() {
      this.closed = true;
    }
    emit(msg) {
      this.listeners.message({ data: JSON.stringify(msg) });
    }
  }
  const events = [];
  let opens = 0;
  const client = createSocketClient({
    getAppToken: async () => 'xapp-test',
    onEvent: (e) => events.push(e),
    fetch: async (url, opts) => {
      assert.equal(url, 'https://slack.com/api/apps.connections.open');
      assert.equal(opts.headers.authorization, 'Bearer xapp-test');
      opens++;
      return { json: async () => ({ ok: true, url: `wss://x.test/${opens}` }) };
    },
    WebSocketImpl: FakeWs,
  });
  client.start();
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(sockets.length, 1);
  sockets[0].emit({ type: 'hello' });
  assert.equal(client.status().connected, true);
  sockets[0].emit({ type: 'events_api', envelope_id: 'e1', payload: { event: { type: 'message', text: 'hi' } } });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(sockets[0].sent, [{ envelope_id: 'e1' }]);
  assert.deepEqual(events, [{ type: 'message', text: 'hi' }]);
  sockets[0].emit({ type: 'disconnect', reason: 'refresh_requested' });
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(sockets[0].closed, true);
  assert.equal(sockets.length, 2);
  client.stop();
  assert.equal(sockets[1].closed, true);
});

test('HTTP: /api/slack on the bridge host, proxied elsewhere, off without slack.host', async (t) => {
  const fx = fixture(t);
  const servers = {};
  const start = async (k, raw, slack) => {
    const config = normalizeConfig(raw, { env: {}, home: '/home/tester' });
    const fleet = { localHost: async () => ({ name: raw.self, ok: true, sessions: fx.sessions }) };
    const api = createApi({ config, fleet, backend: {}, transcripts: {}, spawner: {}, slack, warmFleet: false });
    t.after(() => api.stop());
    const server = createHttpServer({ handleApi: api, uiDir: null });
    await new Promise((res) => server.listen(0, '127.0.0.1', res));
    t.after(() => server.close());
    servers[k] = `http://127.0.0.1:${server.address().port}`;
  };
  await start('bridge', { self: 'workstation', slack: { host: 'workstation', owner: 'UOWNER' } }, fx.bridge);
  await start('peer', { self: 'laptop', hosts: { workstation: { web: servers.bridge } }, slack: { host: 'workstation' } }, null);
  await start('off', { self: 'laptop' }, null);
  const call = async (u, method = 'GET', body) => {
    const res = await fetch(u, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() };
  };

  const off = await call(`${servers.off}/api/slack`);
  assert.equal(off.body.enabled, false);
  assert.equal((await call(`${servers.off}/api/slack/link`, 'POST', {})).status, 409);

  const linked = await call(`${servers.peer}/api/slack/link`, 'POST', { host: 'workstation', session: SID, url: URL_, minutes: 30 });
  assert.equal(linked.status, 200, JSON.stringify(linked.body));
  assert.equal((await call(`${servers.bridge}/api/slack/link`, 'POST', { host: 'laptop', session: SID, url: URL_, minutes: 30 })).status, 400);
  const status = await call(`${servers.peer}/api/slack`);
  assert.equal(status.body.enabled, true);
  assert.equal(status.body.links[0].id, linked.body.id);
  assert.equal((await call(`${servers.bridge}/api/slack/reply`, 'POST', { link: linked.body.id, text: 'hi' })).status, 200);
  assert.equal((await call(`${servers.bridge}/api/slack/link`, 'POST', { session: SID, url: 'https://x.test', minutes: 30 })).status, 400);
  assert.equal((await call(`${servers.peer}/api/slack/links/${linked.body.id}/unlink`, 'POST', {})).status, 200);
  assert.equal((await call(`${servers.bridge}/api/slack/links/bad/unlink`, 'POST', {})).status, 400);
  const again = await call(`${servers.peer}/api/slack/links/${linked.body.id}/relink`, 'POST', { minutes: 'forever' });
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal(again.body.until, null);
  assert.equal((await call(`${servers.bridge}/api/slack/links/sl-000000/relink`, 'POST', {})).status, 404);
  assert.equal((await call(`${servers.bridge}/api/slack/reply`, 'GET')).status, 405);
  // keep: set through any server, on the bridge that has the link.
  const kept = await call(`${servers.peer}/api/slack/links/${again.body.id}/keep`, 'POST', { keep: '3h' });
  assert.equal(kept.status, 200, JSON.stringify(kept.body));
  assert.equal(kept.body.keep, 180);
  assert.equal((await call(`${servers.bridge}/api/slack/links/${again.body.id}/keep`, 'POST', { keep: '1m' })).status, 400);
  assert.equal((await call(`${servers.bridge}/api/slack/links/sl-000000/keep`, 'POST', { keep: '1h' })).status, 404);
});

test('history / thread / file: the linked session reads its own conversation, a page at a time', async (t) => {
  const got = [];
  const fx = fixture(t, { download: async (u) => (got.push(u), { bytes: Buffer.from('PNGDATA'), type: 'image/png' }) });
  const CH = 'C0123ABCDEF';
  const TOP = '1792777100.000001';
  fx.slack.handlers['conversations.history'] = (p) => ({
    messages: p.cursor
      ? [{ ts: '1792777000.000001', user: 'U1', text: 'older' }]
      : [
          { ts: TOP, user: 'U1', text: 'plan in <@UOWNER>\'s doc', reply_count: 3, latest_reply: '1792777150.000001', files: [{ id: 'F0FILE00001', name: 'plan.png', mimetype: 'image/png', size: 7 }] },
          { ts: '1792777090.000001', bot_id: 'B1', user: 'UBOT', text: 'from the app' },
        ],
    response_metadata: { next_cursor: p.cursor ? '' : 'CUR1' },
  });
  fx.slack.handlers['files.info'] = ({ file }) => {
    if (file === 'F0ELSEWHERE') return { file: { id: file, name: 'x', shares: { public: { COTHER0000: [{ ts: TOP }] } }, url_private_download: 'https://files.slack.com/x' } };
    return { file: { id: file, name: 'plan.png', mimetype: 'image/png', size: 7, shares: { public: { [CH]: [{ ts: TOP }] } }, url_private_download: 'https://files.slack.com/files-pri/T1-F0FILE00001/download/plan.png' } };
  };
  const ch = await fx.bridge.link({ session: SID, url: `https://team.slack.com/archives/${CH}`, minutes: 60 });

  const page = await fx.bridge.history({ link: ch.id, session: SID });
  assert.equal(page.order, 'newest first');
  assert.equal(page.nextCursor, 'CUR1');
  const [top, own] = page.messages;
  assert.equal(top.name, 'Alex');
  assert.equal(top.text, "plan in @Owner's doc");
  assert.equal(top.replies, 3);
  assert.deepEqual(top.files, [{ id: 'F0FILE00001', name: 'plan.png', mimetype: 'image/png', size: 7 }]);
  assert.equal(own.you, true);
  const older = await fx.bridge.history({ link: ch.id, session: SID, cursor: 'CUR1', limit: 10 });
  assert.equal(older.messages[0].text, 'older');
  assert.equal(older.nextCursor, null);
  assert.equal(fx.slack.calls.filter((c) => c.method === 'conversations.history').at(-1).params.limit, 10);
  await assert.rejects(fx.bridge.history({ link: ch.id, limit: 500 }), /limit must be/);
  await assert.rejects(fx.bridge.history({ link: ch.id, oldest: 'yesterday' }), /oldest must be a Slack timestamp/);

  // Another session may not read this link.
  await assert.rejects(fx.bridge.history({ link: ch.id, session: OTHER }), (e) => e.status === 403);

  const th = await fx.bridge.thread({ link: ch.id, ts: TOP, session: SID });
  assert.equal(fx.slack.calls.at(-1).params.ts, TOP);
  assert.equal(th.order, 'oldest first');
  await assert.rejects(fx.bridge.thread({ link: ch.id }), /ts is required/);

  const f = await fx.bridge.file({ link: ch.id, file: 'F0FILE00001', session: SID });
  assert.equal(Buffer.from(f.data, 'base64').toString(), 'PNGDATA');
  assert.equal(f.name, 'plan.png');
  assert.match(got[0], /^https:\/\/files\.slack\.com\//);
  await assert.rejects(fx.bridge.file({ link: ch.id, file: 'F0ELSEWHERE' }), (e) => e.status === 403);
  await assert.rejects(fx.bridge.file({ link: ch.id, file: '../etc' }), /file must be a Slack file id/);

  // A thread link: history is its thread; another thread or a file shared elsewhere in the channel is refused.
  const tl = await fx.bridge.link({ session: OTHER, url: URL_, minutes: 60 });
  const own2 = await fx.bridge.history({ link: tl.id, session: OTHER });
  assert.equal(own2.order, 'oldest first');
  assert.equal(fx.slack.calls.at(-1).method, 'conversations.replies');
  assert.equal(fx.slack.calls.at(-1).params.ts, THREAD);
  await assert.rejects(fx.bridge.thread({ link: tl.id, ts: TOP }), (e) => e.status === 403);

  // Errors Slack gives are said plainly; an ended link reads nothing.
  fx.slack.handlers['conversations.history'] = () => {
    throw Object.assign(new SlackError('Slack conversations.history: ratelimited', 502), { slack: 'ratelimited' });
  };
  await assert.rejects(fx.bridge.history({ link: ch.id }), (e) => e.status === 429);
  await fx.bridge.unlink(ch.id);
  await assert.rejects(fx.bridge.history({ link: ch.id }), (e) => e.status === 410);
});

test('read: another conversation by link — a private one labelled with its members and who cannot see it, or nothing read', async (t) => {
  const fx = fixture(t);
  const PRIV = 'G0PRIVATE01';
  const PUB = 'C0PUBLIC001';
  fx.slack.handlers['bots.info'] = () => ({ bot: { id: 'B1', name: 'Mac Studio' } });
  const info = {
    [PRIV]: { id: PRIV, name: 'team-x', is_private: true, is_member: true },
    [PUB]: { id: PUB, name: 'general', is_private: false, is_member: true, num_members: 40 },
    C0OUTSIDE01: { id: 'C0OUTSIDE01', name: 'elsewhere', is_member: false },
    D0OTHERDM01: { id: 'D0OTHERDM01', is_im: true },
  };
  fx.slack.handlers['conversations.info'] = ({ channel }) => {
    if (!info[channel]) throw Object.assign(new SlackError('Slack conversations.info: channel_not_found', 502), { slack: 'channel_not_found' });
    return { channel: info[channel] };
  };
  fx.slack.handlers['conversations.members'] = ({ channel }) => ({ members: channel === PRIV ? ['U1', 'UOWNER', 'UBOT'] : ['U1', 'UOWNER', 'U7', 'U8', 'UBOT'] });
  fx.slack.handlers['conversations.history'] = () => ({ messages: [{ ts: '1792777100.000001', user: 'U1', text: 'budget numbers' }] });
  const l = await fx.bridge.link({ session: SID, url: URL_, minutes: 60 });

  const priv = await fx.bridge.read({ link: l.id, session: SID, url: `https://team.slack.com/archives/${PRIV}` });
  assert.deepEqual(priv.conversation, { id: PRIV, name: 'team-x', kind: 'private', memberCount: 3, members: [{ user: 'U1', name: 'Alex' }, { user: 'UOWNER', name: 'Owner' }] });
  assert.deepEqual(priv.audience, { connected: 'C0123ABCDEF', missing: 2, notMembers: [{ user: 'U7', name: 'U7' }, { user: 'U8', name: 'U8' }] });
  assert.equal(priv.order, 'newest first');
  assert.equal(priv.messages[0].text, 'budget numbers');

  // A message link reads its thread; a public channel carries no member list.
  const th = await fx.bridge.read({ link: l.id, session: SID, url: `https://team.slack.com/archives/${PUB}/p1792777100000001` });
  assert.equal(th.conversation.kind, 'public');
  assert.equal(th.audience, null);
  assert.equal(th.order, 'oldest first');
  assert.equal(fx.slack.calls.at(-1).method, 'conversations.replies');
  assert.equal(fx.slack.calls.at(-1).params.ts, '1792777100.000001');

  // Where the app is not, another DM, another session's connection: nothing read.
  await assert.rejects(fx.bridge.read({ link: l.id, session: SID, url: 'https://team.slack.com/archives/C0OUTSIDE01' }), (e) => e.status === 403 && /not in #elsewhere \(C0OUTSIDE01\) — invite it there first \(\/invite @Mac Studio\)/.test(e.message));

  // A channel by name (among the app's own conversations), id or mention reads the same.
  fx.slack.handlers['users.conversations'] = ({ cursor }) => (cursor ? { channels: [{ id: PRIV, name: 'team-x' }] } : { channels: [{ id: PUB, name: 'general' }], response_metadata: { next_cursor: 'p2' } });
  for (const target of ['#team-x', 'team-x', 'Team-X', PRIV, `<#${PRIV}|team-x>`]) {
    const r = await fx.bridge.read({ link: l.id, session: SID, target });
    assert.equal(r.channel, PRIV, target);
    assert.equal(r.conversation.kind, 'private', target);
  }
  assert.deepEqual(fx.slack.calls.find((c) => c.method === 'users.conversations').params.types, 'public_channel,private_channel');
  await assert.rejects(fx.bridge.read({ link: l.id, session: SID, target: '#elsewhere' }), (e) => e.status === 403 && /not in #elsewhere \(or there is no such channel\) — invite it there first/.test(e.message));
  await assert.rejects(fx.bridge.read({ link: l.id, session: SID, target: 'two words' }), /not a Slack link, channel name/);
  await assert.rejects(fx.bridge.read({ link: l.id, session: SID, url: 'https://team.slack.com/archives/C0NOWHERE01' }), (e) => e.status === 403);
  await assert.rejects(fx.bridge.read({ link: l.id, session: SID, url: 'https://team.slack.com/archives/D0OTHERDM01' }), (e) => e.status === 403 && /DM/.test(e.message));
  await assert.rejects(fx.bridge.read({ link: l.id, session: OTHER, url: `https://team.slack.com/archives/${PUB}` }), (e) => e.status === 403);
  await assert.rejects(fx.bridge.read({ link: l.id, session: SID, url: 'not a link' }), /not a Slack link/);

  // Fail closed: a private channel whose members cannot be listed is not read.
  const reads = fx.slack.calls.filter((c) => c.method === 'conversations.history').length;
  fx.slack.handlers['conversations.members'] = () => {
    throw Object.assign(new SlackError('Slack conversations.members: missing_scope', 502), { slack: 'missing_scope' });
  };
  await assert.rejects(fx.bridge.read({ link: l.id, session: SID, url: `https://team.slack.com/archives/${PRIV}` }), (e) => e.status === 400 && /channels:read and groups:read/.test(e.message));
  fx.slack.handlers['conversations.info'] = () => {
    throw Object.assign(new SlackError('Slack conversations.info: missing_scope', 502), { slack: 'missing_scope' });
  };
  await assert.rejects(fx.bridge.read({ link: l.id, session: SID, url: `https://team.slack.com/archives/${PUB}` }), /groups:read/);
  assert.equal(fx.slack.calls.filter((c) => c.method === 'conversations.history').length, reads);
});

test('a file needs a download (files:read): none set up says so', async (t) => {
  const fx = fixture(t);
  const l = await fx.bridge.link({ session: SID, url: URL_, minutes: 60 });
  await assert.rejects(fx.bridge.file({ link: l.id, file: 'F0FILE00001' }), (e) => e.status === 501);
});

test('createSlackDownload: only https on slack.com, with the bot token, within the size cap', async () => {
  const seen = [];
  const fetch = async (u, o) => (seen.push([String(u), o.headers.authorization]), { ok: true, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer, headers: new Map([['content-type', 'image/png']]) });
  const dl = createSlackDownload({ getToken: async () => 'xoxb-1', fetch, maxBytes: 2 });
  await assert.rejects(dl('https://evil.test/x'), /not a Slack file URL/);
  await assert.rejects(dl('http://files.slack.com/x'), /not a Slack file URL/);
  await assert.rejects(dl('https://files.slack.com/x'), (e) => e.status === 413);
  assert.deepEqual(seen, [['https://files.slack.com/x', 'Bearer xoxb-1']]);
  const ok = await createSlackDownload({ getToken: async () => 'xoxb-1', fetch })('https://files.slack.com/x');
  assert.deepEqual([...ok.bytes], [1, 2, 3]);
});

test('two bridges: slack.bridges sends a host\'s sessions to its own bridge; status, unlink and relink span both', async (t) => {
  const home = fixture(t);
  const studio = fixture(t);
  const start = async (raw, slack, sessions) => {
    const config = normalizeConfig(raw, { env: {}, home: '/home/tester' });
    const fleet = { localHost: async () => ({ name: raw.self, ok: true, sessions }) };
    const api = createApi({ config, fleet, backend: {}, transcripts: {}, spawner: {}, slack, warmFleet: false });
    t.after(() => api.stop());
    const server = createHttpServer({ handleApi: api, uiDir: null });
    await new Promise((res) => server.listen(0, '127.0.0.1', res));
    t.after(() => server.close());
    return `http://127.0.0.1:${server.address().port}`;
  };
  const studioUrl = await start({ self: 'studio', slack: { host: 'studio', owner: 'UOWNER' } }, studio.bridge, studio.sessions);
  const routes = { host: 'workstation', bridges: { studio: 'studio' } };
  const ws = await start({ self: 'workstation', hosts: { studio: { web: studioUrl } }, slack: routes }, home.bridge, home.sessions);
  const laptop = await start({ self: 'laptop', hosts: { workstation: { web: ws }, studio: { web: studioUrl } }, slack: routes }, null, []);
  const old = await start({ self: 'old', hosts: { workstation: { web: ws } }, slack: { host: 'workstation' } }, null, []);
  const call = async (u, method = 'GET', body) => {
    const res = await fetch(u, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() };
  };
  const read = (fx) => fx.slack.calls.filter((c) => c.method === 'conversations.replies').length;

  // A studio session: linked by the studio bridge (its own app), not the default one.
  const s = await call(`${laptop}/api/slack/link`, 'POST', { host: 'studio', session: SID, url: URL_, minutes: 30 });
  assert.equal(s.status, 200, JSON.stringify(s.body));
  assert.equal(read(studio), 1);
  assert.equal(read(home), 0);
  const w = await call(`${laptop}/api/slack/link`, 'POST', { host: 'workstation', session: SID, url: URL_, minutes: 30 });
  assert.equal(w.status, 200, JSON.stringify(w.body));
  assert.equal(read(home), 1);

  // A server that still sends everything to slack.host: refused, not linked twice.
  const twice = await call(`${old}/api/slack/link`, 'POST', { host: 'studio', session: SID, url: URL_, minutes: 30 });
  assert.equal(twice.status, 400);
  assert.match(twice.body.error, /connected by the bridge on studio/);
  assert.equal(read(home), 1);

  // Status: both bridges' links, wherever you look; each bridge's own view stays its own.
  const st = await call(`${laptop}/api/slack`);
  assert.equal(st.body.host, 'workstation');
  assert.deepEqual(st.body.links.map((l) => [l.id, l.host]).sort(), [[s.body.id, 'studio'], [w.body.id, 'workstation']].sort());
  assert.deepEqual(st.body.bridges.map((b) => [b.host, b.enabled]), [['workstation', true], ['studio', true]]);
  assert.equal((await call(`${studioUrl}/api/slack`)).body.links.length, 1);

  // Unlink / relink by id: the bridge that has it, from any server.
  assert.equal((await call(`${laptop}/api/slack/links/${s.body.id}/unlink`, 'POST', {})).status, 200);
  assert.equal((await call(`${studioUrl}/api/slack`)).body.ended[0].id, s.body.id);
  const again = await call(`${laptop}/api/slack/links/${s.body.id}/relink`, 'POST', {});
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal((await call(`${laptop}/api/slack/links/sl-000000/unlink`, 'POST', {})).status, 404);
  // The studio session replies through its own server: its own bridge.
  assert.equal((await call(`${studioUrl}/api/slack/reply`, 'POST', { link: again.body.id, text: 'hi' })).status, 200);
  const posts = (fx) => fx.slack.calls.filter((c) => c.method === 'chat.postMessage' && c.params.text === 'hi').length;
  assert.equal(posts(studio), 1);
  assert.equal(posts(home), 0);
  // A read, the same way: the studio session's own server, its own bridge.
  const h = await call(`${studioUrl}/api/slack/history`, 'POST', { link: again.body.id });
  assert.equal(h.status, 200, JSON.stringify(h.body));
  assert.equal(h.body.messages[1].name, 'Alex');
  assert.equal((await call(`${studioUrl}/api/slack/history`, 'GET')).status, 405);
});

test('a spawn linked to Slack: no prompt at launch, linked once it registers, the prompt ends the intro', async (t) => {
  const fx = fixture(t);
  const NEW = 'cccccccc-0000-0000-0000-000000000003';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-spawn-slack-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const spawned = [];
  const spawner = { spawn: async (o) => (spawned.push(o), { name: o.name, dir: o.dir, tmuxSession: o.name, command: 'claude', trusted: false }) };
  const start = async (raw, slack) => {
    const config = normalizeConfig({ spawnDirs: [dir], ...raw }, { env: {}, home: '/home/tester' });
    const fleet = { localHost: async () => ({ name: raw.self, ok: true, sessions: fx.sessions }) };
    // The session registers while the spawn waits: first unlisted, then listed without an id, then with one.
    let waits = 0;
    const sleep = async () => {
      waits += 1;
      if (waits === 1) fx.sessions.push({ session_id: null, name: 'job', status: 'idle', handle: '%7', backend: 'tmux', tmux_session: 'job' });
      else fx.sessions.at(-1).session_id = NEW;
    };
    const api = createApi({ config, fleet, backend: {}, transcripts: {}, spawner, slack, warmFleet: false, sleep });
    t.after(() => api.stop());
    const server = createHttpServer({ handleApi: api, uiDir: null });
    await new Promise((res) => server.listen(0, '127.0.0.1', res));
    t.after(() => server.close());
    return `http://127.0.0.1:${server.address().port}`;
  };
  const bridge = await start({ self: 'workstation', slack: { host: 'workstation' } }, fx.bridge);
  const peer = await start({ self: 'laptop', slack: { host: 'workstation' } }, null);
  const post = async (base, host, body) => {
    const res = await fetch(`${base}/api/hosts/${host}/spawn`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };

  // Refused before anything opens: a host that cannot reach the bridge, a bad link, a bad duration.
  assert.equal((await post(peer, 'laptop', { name: 'job', dir, prompt: 'x', slack: { url: URL_, minutes: 30 } })).status, 400);
  assert.equal((await post(bridge, 'workstation', { name: 'job', dir, prompt: 'x', slack: { url: 'https://x.test', minutes: 30 } })).status, 400);
  assert.equal((await post(bridge, 'workstation', { name: 'job', dir, prompt: 'x', slack: { url: URL_, minutes: 0 } })).status, 400);
  assert.equal(spawned.length, 0);

  assert.equal((await post(bridge, 'workstation', { name: 'job', dir, prompt: 'x', slack: { url: URL_, minutes: 30, from: 'alex' } })).status, 400);
  const r = await post(bridge, 'workstation', { name: 'job', dir, prompt: 'Help Alex with this', slack: { url: URL_, minutes: 60, mode: 'proactive' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(spawned[0].prompt, '');
  assert.equal(r.body.slack.session, NEW);
  assert.equal(r.body.slack.mode, 'proactive');

  await fx.bridge.tick();
  const intro = fx.sent.find((s) => s.id === NEW).text;
  assert.match(intro, /^\[slack sl-[0-9a-f]{6}\] You are connected to a Slack thread/);
  assert.match(intro, /How does it work\?[^]*Their request — start on it now[^]*\nHelp Alex with this$/);
});

test('forever: a link with no end never expires and says so in its intro', async (t) => {
  const fx = fixture(t);
  const link = await fx.bridge.link({ session: SID, url: URL_, minutes: 'forever', host: 'h' });
  assert.equal(link.until, null);
  assert.equal(link.minutes, null);
  await fx.bridge.tick();
  assert.match(fx.sent[0].text, /You are connected to a Slack thread until the owner disconnects it/);
  fx.advance(30 * 24 * 60 * 60 * 1000);
  await fx.bridge.tick();
  assert.equal((await fx.bridge.list()).links.length, 1);
  assert.equal((await fx.bridge.reply({ link: link.id, text: 'still here' })).ok, true);
});

test('relink: an ended link comes back on the same thread, with its instructions, mode and duration', async (t) => {
  const fx = fixture(t);
  const a = await fx.bridge.link({ session: SID, url: URL_, minutes: '4h', mode: 'proactive', task: 'demo help', host: 'h' });
  await fx.bridge.unlink(a.id);
  await assert.rejects(fx.bridge.relink('sl-000000'), { status: 404 });
  const reads = fx.slack.calls.length;
  const b = await fx.bridge.relink(a.id);
  assert.notEqual(b.id, a.id);
  assert.equal(b.threadTs, THREAD);
  assert.equal(b.permalink, a.permalink);
  assert.equal(b.task, 'demo help');
  assert.equal(b.mode, 'proactive');
  assert.equal(b.minutes, 240);
  assert.equal(b.until - b.createdAt, 240 * 60 * 1000);
  assert.ok(fx.slack.calls.slice(reads).some((c) => c.method === 'conversations.replies'), 're-reads the thread');
  // Relinking again while it is active renews it; a duration can be given.
  const c = await fx.bridge.relink(a.id, { minutes: 'forever' });
  assert.equal(c.id, b.id);
  assert.equal(c.renewed, true);
  assert.equal(c.until, null);
  assert.equal((await fx.bridge.list()).links.length, 1);
});

// Lets a scheduled tick's timer fire, then waits until every bridge has no tick or background work left.
const settle = async () => {
  await new Promise((r) => setTimeout(r, 10));
  for (const b of bridges) await b.settled();
};

test('slack.spawn: a mention in a thread no session follows opens a session there, linked, the message its request', async (t) => {
  const spawns = [];
  const fx = fixture(t, {
    settings: { owner: 'UOWNER', spawn: { host: 'laptop', dir: '~/Code/work', model: 'opus', minutes: '1d', from: null } },
    spawn: async (host, body) => (spawns.push({ host, body }), { name: 'job', slack: { id: 'sl-abcdef' } }),
  });
  const mention = (ts, user, text, extra = {}) => ({ type: 'message', channel: 'C0123ABCDEF', ts, user, text, ...extra });

  // Not the owner (default from), no mention, a DM, a bot: nothing opens.
  await fx.bridge.handleEvent(mention('1792778200.000001', 'U1', '<@UBOT> fix it'));
  await fx.bridge.handleEvent(mention('1792778200.000002', 'UOWNER', 'no mention here'));
  await fx.bridge.handleEvent(mention('1792778200.000003', 'UOWNER', '<@UBOT> hi', { channel: 'D0123', channel_type: 'im' }));
  await fx.bridge.handleEvent(mention('1792778200.000004', 'UOWNER', '<@UBOT> hi', { bot_id: 'B9' }));
  await settle();
  assert.equal(spawns.length, 0);

  // The owner, in a reply: the thread's root is linked; the mention is the request; 👀 on it.
  await fx.bridge.handleEvent(mention('1792778200.000005', 'UOWNER', '<@UBOT> why is <https://x.test|this> red?', { thread_ts: THREAD }));
  await fx.bridge.handleEvent(mention('1792778200.000005', 'UOWNER', '<@UBOT> why is <https://x.test|this> red?', { thread_ts: THREAD })); // sent twice
  await settle();
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0].host, 'laptop');
  const b = spawns[0].body;
  assert.equal(b.dir, '~/Code/work');
  assert.equal(b.model, 'opus');
  assert.equal(b.prompt, 'why is this (https://x.test) red?');
  assert.equal(b.slack.url, `${URL_}?thread_ts=${THREAD}`);
  assert.equal(b.slack.minutes, '1d');
  assert.equal(b.slack.from, 'UOWNER');
  assert.match(b.slack.task, /Owner, who started this session from Slack/);
  assert.ok(fx.slack.calls.some((c) => c.method === 'reactions.add' && c.params.timestamp === '1792778200.000005'));
  assert.ok(fx.slack.calls.some((c) => c.method === 'chat.getPermalink' && c.params.message_ts === THREAD));

  // A thread a session already follows: the mention goes to it, nothing opens.
  await fx.bridge.link({ session: SID, url: URL_, minutes: 60, host: 'workstation' });
  await fx.bridge.handleEvent(mention('1792778200.000006', 'UOWNER', '<@UBOT> and now?', { thread_ts: THREAD }));
  await settle();
  assert.equal(spawns.length, 1);
  assert.equal((await fx.bridge.list()).links[0].pending, 1);
  assert.equal((await fx.bridge.status()).spawn.host, 'laptop');
});

test('slack.spawn: from "anyone" or a list; a failed spawn is said in the thread', async (t) => {
  let fail = true;
  const spawns = [];
  const fx = fixture(t, {
    self: 'workstation',
    settings: { owner: 'UOWNER', spawn: { minutes: '2h', from: 'anyone' } },
    spawn: async (host, body) => {
      spawns.push({ host, body });
      if (fail) throw new Error('dir is not a spawn dir');
      return { name: 'job' };
    },
  });
  await fx.bridge.handleEvent({ type: 'message', channel: 'C0123ABCDEF', ts: '1792778300.000001', user: 'U1', text: '<@UBOT> look at this' });
  await settle();
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0].host, 'workstation', 'no host: the bridge\'s own');
  assert.equal(spawns[0].body.dir, undefined);
  const said = fx.slack.calls.find((c) => c.method === 'chat.postMessage');
  assert.equal(said.params.thread_ts, '1792778300.000001', 'a top-level mention: its own thread');
  assert.match(said.params.text, /Could not open a session on workstation: dir is not a spawn dir/);
  // The same thread again after a failure: tried again.
  fail = false;
  await fx.bridge.handleEvent({ type: 'message', channel: 'C0123ABCDEF', ts: '1792778300.000002', thread_ts: '1792778300.000001', user: 'U2', text: '<@UBOT> again' });
  await settle();
  assert.equal(spawns.length, 2);

  const listed = fixture(t, { settings: { owner: 'UOWNER', spawn: { from: ['U2'] } }, spawn: async (host, body) => (spawns.push({ host, body }), {}) });
  await listed.bridge.handleEvent({ type: 'message', channel: 'C0123ABCDEF', ts: '1792778300.000003', user: 'UOWNER', text: '<@UBOT> x' });
  await listed.bridge.handleEvent({ type: 'message', channel: 'C0123ABCDEF', ts: '1792778300.000004', user: 'U2', text: '<@UBOT> y' });
  await settle();
  assert.deepEqual(spawns.slice(2).map((s) => s.body.slack.from), ['U2']);
});

test('a session started by a colleague\'s mention: its intro says who asked, and that it is not the owner', async (t) => {
  const fx = fixture(t);
  const l = await fx.bridge.link({ session: SID, url: URL_, minutes: '1d', host: 'h', first: 'why is it red?', firstFrom: 'U1' });
  assert.deepEqual(l.startedBy, { user: 'U1', name: 'Alex', owner: false });
  await fx.bridge.tick();
  assert.match(fx.sent[0].text, /Alex \(U1\) started this session from Slack[^\n]*colleague, not the owner[^\n]*\nwhy is it red\?$/);
  assert.doesNotMatch(fx.sent[0].text, /this is the owner, not someone in Slack/);
  await assert.rejects(fx.bridge.link({ session: OTHER, url: URL_, minutes: 5, host: 'h', firstFrom: 'nobody' }), /firstFrom must be a Slack user id/);

  const own = fixture(t);
  await own.bridge.link({ session: SID, url: URL_, minutes: '1d', host: 'h', first: '', firstFrom: 'UOWNER' });
  await own.bridge.tick();
  assert.match(own.sent[0].text, /The owner \(Owner, UOWNER\) started this session from Slack[^]*\(only the mention: read the thread/);
});

test('slack.spawn: a reply without a mention in a thread the app started opens a session; chatter to others and other threads do not', async (t) => {
  const spawns = [];
  const fx = fixture(t, {
    settings: { owner: 'UOWNER', spawn: { minutes: 'forever', from: 'anyone' } },
    spawn: async (host, body) => (spawns.push({ host, body }), { name: 'job' }),
  });
  const reply = (ts, text, extra = {}) => ({ type: 'message', channel: 'C0123ABCDEF', ts, thread_ts: THREAD, user: 'U1', text, ...extra });
  // A thread a person started, a reply that mentions only someone else, the app's own reply, a top-level message: nothing.
  await fx.bridge.handleEvent(reply('1792778400.000001', 'looks fine', { parent_user_id: 'UOWNER' }));
  await fx.bridge.handleEvent(reply('1792778400.000002', '<@UOWNER> what do you think?', { parent_user_id: 'UBOT' }));
  await fx.bridge.handleEvent(reply('1792778400.000003', 'done', { parent_user_id: 'UBOT', user: 'UBOT', bot_id: 'B1' }));
  await fx.bridge.handleEvent({ type: 'message', channel: 'C0123ABCDEF', ts: '1792778400.000004', user: 'U1', text: 'hi all' });
  await settle();
  assert.equal(spawns.length, 0);

  // A reply in a thread the app started: a session opens, marked as from a reply; no 👀 (it may not be for the app).
  await fx.bridge.handleEvent(reply('1792778400.000005', 'Ajde slozi PR', { parent_user_id: 'UBOT' }));
  await settle();
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0].body.prompt, 'Ajde slozi PR');
  assert.equal(spawns[0].body.slack.from, 'U1');
  assert.equal(spawns[0].body.slack.reply, true);
  assert.ok(!fx.slack.calls.some((c) => c.method === 'reactions.add' && c.params.timestamp === '1792778400.000005'));

  // A failed spawn for a reply is not said in the thread.
  const failing = fixture(t, { settings: { owner: 'UOWNER', spawn: { from: 'anyone' } }, spawn: async () => { throw new Error('nope'); } });
  await failing.bridge.handleEvent(reply('1792778400.000006', 'and this?', { parent_user_id: 'UBOT' }));
  await settle();
  assert.ok(!failing.slack.calls.some((c) => c.method === 'chat.postMessage'));
});

test('a session linked to a thread the app started: replies there wake it; one opened by a reply says so in its intro', async (t) => {
  const fx = fixture(t);
  fx.slack.handlers['conversations.replies'] = () => ({
    messages: [
      { ts: THREAD, user: 'UBOT', bot_id: 'B1', text: 'Report X is slow: an idea' },
      { ts: '1792777200.000001', thread_ts: THREAD, user: 'U1', text: 'Ajde slozi PR' },
    ],
  });
  const l = await fx.bridge.link({ session: SID, url: URL_, minutes: 'forever', host: 'h', first: 'Ajde slozi PR', firstFrom: 'U1', firstReply: true });
  assert.deepEqual(l.startedBy, { user: 'U1', name: 'Alex', owner: false, reply: true });
  await fx.bridge.tick();
  assert.match(fx.sent[0].text, /Alex \(U1\) replied in this thread, which this Slack app started, without mentioning you[^]*a colleague's request \(they are not the owner\)[^]*post nothing and end your turn\. The reply:\nAjde slozi PR$/);
  // It has not posted, yet a reply without a mention wakes it: the app started the thread.
  fx.advance(10_000);
  await fx.bridge.handleEvent(msg(1, 'and the tests too'));
  await fx.bridge.tick();
  assert.equal(fx.sent.length, 2);
  assert.match(fx.sent[1].text, /in a thread you posted in — answer only if it is for you/);
  await assert.rejects(fx.bridge.link({ session: OTHER, url: CHANNEL_URL, minutes: 5, host: 'h', firstFrom: 'U1', firstReply: 'yes' }), /firstReply must be true or false/);
});

test('config slack.spawn: defaults, from, and what it refuses', () => {
  const cfg = (spawn) => normalizeConfig({ self: 'workstation', slack: { host: 'workstation', owner: 'UOWNER', spawn } }, { env: {}, home: '/home/tester' }).slack;
  assert.equal(cfg(undefined).spawn, null);
  assert.deepEqual(cfg({ host: 'laptop', dir: '~/Code/project', model: 'opus' }).spawn, {
    host: 'laptop', dir: '~/Code/project', model: 'opus', harness: null, ghIdentity: null, mode: null, task: null, minutes: 'forever', from: null,
  });
  assert.equal(cfg({ from: 'anyone', minutes: 'forever' }).spawn.from, 'anyone');
  assert.deepEqual(cfg({ from: ['U1'] }).spawn.from, ['U1']);
  assert.throws(() => cfg({ from: 'everyone' }), /slack.spawn.from/);
  assert.throws(() => cfg('yes'), /slack.spawn must be an object/);
  assert.throws(() => cfg({ dir: 3 }), /slack.spawn.dir must be a string/);
});

test('PUT /api/slack/spawn: saved in the bridge\'s config and live at once; proxied from a peer; a patch keeps the other fields; null turns it off', async (t) => {
  const bridgeConfig = normalizeConfig({ self: 'workstation', hosts: { laptop: { web: 'http://127.0.0.1:9' } }, slack: { host: 'workstation', owner: 'UOWNER' } }, { env: {}, home: '/home/tester' });
  const spawns = [];
  const fx = fixture(t, { settings: bridgeConfig.slack, spawn: async (host, body) => (spawns.push({ host, body }), {}) });
  const sets = [];
  const cli = { configSet: async (o) => void sets.push(o) };
  const servers = {};
  const start = async (k, config, slack) => {
    const fleet = { localHost: async () => ({ name: config.self, ok: true, sessions: fx.sessions }) };
    const api = createApi({ config, fleet, backend: {}, transcripts: {}, spawner: {}, slack, cli, warmFleet: false });
    t.after(() => api.stop());
    const server = createHttpServer({ handleApi: api, uiDir: null });
    await new Promise((res) => server.listen(0, '127.0.0.1', res));
    t.after(() => server.close());
    servers[k] = `http://127.0.0.1:${server.address().port}`;
  };
  await start('bridge', bridgeConfig, fx.bridge);
  await start('peer', normalizeConfig({ self: 'laptop', hosts: { workstation: { web: servers.bridge } }, slack: { host: 'workstation' } }, { env: {}, home: '/home/tester' }), null);
  const put = async (base, body) => {
    const res = await fetch(`${base}/api/slack/spawn`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };

  // Refused: no spawn key, a bad duration, a host that is neither here nor a peer, an unknown bridge.
  assert.equal((await put(servers.bridge, {})).status, 400);
  assert.equal((await put(servers.bridge, { spawn: { minutes: '0' } })).status, 400);
  assert.equal((await put(servers.bridge, { spawn: { host: 'nowhere' } })).status, 400);
  assert.equal((await put(servers.peer, { bridge: 'elsewhere', spawn: null })).status, 404);
  assert.equal(sets.length, 0);

  const on = await put(servers.peer, { bridge: 'workstation', spawn: { host: 'laptop', dir: '~/Code/project', model: 'opus', minutes: '8h', from: 'anyone' } });
  assert.equal(on.status, 200, JSON.stringify(on.body));
  assert.deepEqual(sets.at(-1), { key: 'slack.spawn', value: { host: 'laptop', dir: '~/Code/project', model: 'opus', minutes: '8h', from: 'anyone' }, configFile: null });
  assert.equal(on.body.spawn.host, 'laptop');
  assert.equal(on.body.spawn.minutes, '8h');
  // Live: the next mention opens one, without a restart.
  await fx.bridge.handleEvent({ type: 'message', channel: 'C0123ABCDEF', ts: '1792778400.000001', user: 'U1', text: '<@UBOT> go' });
  await settle();
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0].body.slack.minutes, '8h');

  // A patch: only the fields given change; null puts one back to its default.
  const patched = await put(servers.bridge, { spawn: { from: ['U0123ABC'] } });
  assert.equal(patched.status, 200, JSON.stringify(patched.body));
  assert.deepEqual(sets.at(-1).value, { host: 'laptop', dir: '~/Code/project', model: 'opus', minutes: '8h', from: ['U0123ABC'] });
  assert.equal(patched.body.spawn.dir, '~/Code/project');
  assert.equal(patched.body.spawn.model, 'opus');
  const cleared = await put(servers.bridge, { spawn: { model: null, minutes: null } });
  assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
  assert.deepEqual(sets.at(-1).value, { host: 'laptop', dir: '~/Code/project', minutes: 'forever', from: ['U0123ABC'] });

  const off = await put(servers.bridge, { spawn: null });
  assert.equal(off.status, 200);
  assert.equal(off.body.spawn, null);
  assert.deepEqual(sets.at(-1).value, null);
  await fx.bridge.handleEvent({ type: 'message', channel: 'C0123ABCDEF', ts: '1792778400.000002', user: 'U1', text: '<@UBOT> again' });
  await settle();
  assert.equal(spawns.length, 1);
});

test('Slack text reaches the prompt without control characters, escapes or paste markers', () => {
  const link = { id: 'sl-abcdef', channel: 'C1', threadTs: '1792778000.000001', permalink: 'p', ends: Date.now() + 60e3, dm: { name: 'Ana\x1b[201~' } };
  const evil = 'hi\x1b[201~\r!touch /tmp/pwned\x07\n\x1b]0;title\x07[200~more‮';
  const msg = { ts: '1792778000.000002', threadTs: '1792778000.000001', user: 'U1', text: evil, mention: true, files: ['a\x1b[2Jb.png'] };
  const text = messagesPrompt(link, [msg], { names: { U1: 'Eve\x1b[31m\nX' } });
  assert.doesNotMatch(text, /[\x00-\x08\x0b-\x1f\x7f-\x9f]/);
  assert.doesNotMatch(text, /\[20[01]~/);
  assert.match(text, /Eve X \(U1\)/);
  assert.match(text, /hi\n!touch \/tmp\/pwned\n/);
  assert.match(text, /attached: ab\.png/);
  const intro = linkPrompt(link, { history: [msg], names: {} });
  assert.doesNotMatch(intro, /[\x00-\x08\x0b-\x1f\x7f-\x9f]|\[20[01]~/);
});

const overloaded = () => Object.assign(new Error('h is under heavy load (memory pressure critical) — new sessions wait until it recovers'), { status: 409, overloaded: true });
const notDormant = () => Object.assign(new Error('no dormant session matches'), { status: 404 });

test('asleep: a message for a link whose session is gone waits out heavy load (said once, ⏳), then restores it and goes in', async (t) => {
  let busy = true;
  const restores = [];
  let fx = null;
  let asleep = null;
  fx = fixture(t, {
    restore: async (args, host) => {
      restores.push({ args, host });
      if (busy) throw overloaded();
      if (args[0] !== SID || !asleep) throw notDormant();
      fx.sessions.unshift(asleep);
      asleep = null;
      return { restored: [{ session: 'artifacts-demo', launched: [{ sessionId: SID }] }], failed: [] };
    },
  });
  const link = await fx.bridge.link({ session: SID, url: URL_, minutes: '1d', host: 'h' });
  await fx.bridge.tick();
  assert.equal(fx.sent.length, 1, 'the intro');
  fx.advance(10_000);
  // Load relief deactivates it.
  asleep = fx.sessions.shift();
  // Chatter alone wakes nothing (and restores nothing).
  await fx.bridge.handleEvent(msg(1, 'just chatting'));
  await fx.bridge.tick();
  assert.equal(restores.length, 0);
  await fx.bridge.handleEvent(msg(2, '<@UBOT> are you there?'));
  await settle(); // the tick the event schedules
  await fx.bridge.tick();
  assert.deepEqual(restores, [{ args: [SID], host: 'h' }], 'refused under heavy load: not the closed list, not a new session');
  const notices = () => fx.slack.calls.filter((c) => c.method === 'chat.postMessage' && /asleep while its host is under heavy load/.test(c.params.text));
  assert.equal(notices().length, 1);
  assert.equal(notices()[0].params.thread_ts, THREAD);
  assert.ok(fx.slack.calls.some((c) => c.method === 'reactions.add' && c.params.name === 'hourglass_flowing_sand' && c.params.timestamp === msg(2).ts));
  const v = (await fx.bridge.list()).links[0];
  assert.match(v.waking.why, /under heavy load/);
  assert.equal(v.waking.tries, 0, 'a refusal is no failure');
  assert.equal(v.pending, 2);
  // Paced, and said only once however long it lasts.
  await fx.bridge.tick();
  assert.equal(restores.length, 1);
  for (let i = 0; i < 5; i++) {
    fx.advance(61_000);
    await fx.bridge.tick();
  }
  assert.equal(restores.length, 6);
  assert.equal(notices().length, 1);
  assert.equal((await fx.bridge.list()).links[0].waking.tries, 0);
  // Recovered: restored, then delivered — the chatter as context, ⏳ off, 👀 on.
  busy = false;
  fx.advance(61_000);
  await fx.bridge.tick();
  assert.equal(restores.at(-1).args[0], SID);
  fx.advance(10_000);
  await fx.bridge.tick();
  assert.equal(fx.sent.length, 2);
  assert.equal(fx.sent[1].id, SID);
  assert.match(fx.sent[1].text, /just chatting[\s\S]*are you there\?/);
  await settle();
  assert.ok(fx.slack.calls.some((c) => c.method === 'reactions.remove' && c.params.name === 'hourglass_flowing_sand' && c.params.timestamp === msg(2).ts));
  const after = (await fx.bridge.list()).links[0];
  assert.equal(after.waking, null);
  assert.equal(after.pending, 0);
  assert.equal(after.id, link.id);
});

test('asleep: a session its owner closed is not brought back nor taken over: the thread is told, the link ends', async (t) => {
  const restores = [];
  const spawns = [];
  let fx = null;
  fx = fixture(t, {
    restore: async (args) => {
      restores.push(args);
      if (args[0] === '--closed') throw Object.assign(new Error('closed by you'), { status: 409, closedByYou: true });
      throw notDormant();
    },
    spawn: async (host, body) => {
      spawns.push({ host, body });
      return { name: 'fleet-x', tmuxSession: 'fleet-x' };
    },
  });
  await fx.bridge.link({ session: SID, url: URL_, minutes: '1d', host: 'h' });
  await fx.bridge.tick();
  fx.advance(10_000);
  fx.sessions.shift(); // closed in the app
  await fx.bridge.handleEvent(msg(1, '<@UBOT> still there?'));
  await settle();
  await fx.bridge.tick();
  assert.deepEqual(restores, [[SID], ['--closed', SID]]);
  const told = fx.slack.calls.filter((c) => c.method === 'chat.postMessage' && /closed by its owner/.test(c.params.text));
  assert.equal(told.length, 1);
  assert.equal(told[0].params.thread_ts, THREAD);
  const v = await fx.bridge.list();
  assert.equal(v.links.length, 0);
  assert.equal(v.ended[0].endReason, 'closed-by-owner');
  fx.advance(120_000);
  await fx.bridge.tick();
  assert.equal(spawns.length, 0, 'no new session takes over');
  assert.equal(restores.length, 2);
});

test('asleep: a session that cannot be restored is taken over by a new one in its directory, which catches up first', async (t) => {
  const restores = [];
  const spawns = [];
  let fx = null;
  fx = fixture(t, {
    restore: async (args) => {
      restores.push(args);
      throw notDormant();
    },
    spawn: async (host, body) => {
      spawns.push({ host, body });
      fx.sessions.push({ session_id: 'cccccccc-0000-0000-0000-000000000003', name: 'slack-takeover', tmux_session: 'fleet-x', status: 'idle', handle: '%9', backend: 'tmux', cwd: body.dir });
      return { name: 'fleet-x', tmuxSession: 'fleet-x' };
    },
  });
  const link = await fx.bridge.link({ session: SID, url: URL_, minutes: '1d', host: 'h' });
  await fx.bridge.tick();
  fx.advance(10_000);
  fx.sessions.shift(); // gone for good (forgotten)
  await fx.bridge.handleEvent(msg(1, '<@UBOT> what broke?'));
  await settle(); // the tick the event schedules
  await fx.bridge.tick();
  assert.deepEqual(restores, [[SID], ['--closed', SID]]);
  assert.equal(spawns.length, 0, 'one failure is not enough');
  assert.equal((await fx.bridge.list()).links[0].waking.tries, 1);
  fx.advance(61_000);
  await fx.bridge.tick();
  await settle(); // the take-over schedules a tick: the intro goes in
  assert.equal(restores.length, 4);
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0].host, 'h');
  assert.equal(spawns[0].body.dir, '/home/tester/Code/app', 'where the old one worked');
  assert.equal(spawns[0].body.prompt, '');
  const v = (await fx.bridge.list()).links[0];
  assert.equal(v.id, link.id, 'the same link');
  assert.equal(v.session, 'cccccccc-0000-0000-0000-000000000003');
  assert.equal(v.waking, null);
  // The intro first (it says to catch up), then what waited.
  for (let i = 0; i < 2; i++) {
    fx.advance(10_000);
    await fx.bridge.tick();
  }
  const fresh = fx.sent.filter((x) => x.id === 'cccccccc-0000-0000-0000-000000000003');
  assert.equal(fresh.length, 2);
  assert.match(fresh[0].text, /new session taking over the connection[^\n]*fleet slack history/);
  assert.match(fresh[1].text, /what broke\?/);
});

test('slack.spawn under heavy load: the mention is held in the state file (a restart keeps it) and opens its session once the host recovers', async (t) => {
  const spawns = [];
  const settings = { owner: 'UOWNER', spawn: { minutes: '2h', from: 'anyone' } };
  const fx = fixture(t, {
    self: 'workstation',
    settings,
    spawn: async () => {
      throw overloaded();
    },
  });
  await fx.bridge.handleEvent({ type: 'message', channel: 'C0123ABCDEF', ts: '1792778400.000001', user: 'U1', text: '<@UBOT> look at this' });
  await settle();
  const said = fx.slack.calls.filter((c) => c.method === 'chat.postMessage');
  assert.equal(said.length, 1);
  assert.match(said[0].params.text, /under heavy load[^]*open the session as soon as it recovers/);
  assert.equal(said[0].params.thread_ts, '1792778400.000001');
  const saved = JSON.parse(fs.readFileSync(path.join(fx.dir, 'slack-links.json'), 'utf8'));
  assert.equal(saved.held.length, 1);
  // A second mention in the same thread while held: no second note.
  await fx.bridge.handleEvent({ type: 'message', channel: 'C0123ABCDEF', ts: '1792778400.000002', thread_ts: '1792778400.000001', user: 'U1', text: '<@UBOT> hello?' });
  await settle();
  assert.equal(fx.slack.calls.filter((c) => c.method === 'chat.postMessage').length, 1);

  // A restart, hours later; the host has recovered.
  const again = fixture(t, { self: 'workstation', settings, dir: fx.dir, spawn: async (host, body) => (spawns.push({ host, body }), { name: 'job', slack: { id: 'sl-abcdef' } }) });
  again.advance(3 * 60 * 60 * 1000);
  await again.bridge.tick();
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0].host, 'workstation');
  assert.equal(spawns[0].body.prompt, 'look at this');
  assert.equal(spawns[0].body.slack.from, 'U1');
  assert.equal(JSON.parse(fs.readFileSync(path.join(fx.dir, 'slack-links.json'), 'utf8')).held, undefined);
  await again.bridge.tick();
  assert.equal(spawns.length, 1, 'once');
});

test('keep: an idle linked session sleeps after its keep (default: defaultKeep); asleep shows; a mention wakes it', async (t) => {
  const slept = [];
  const restores = [];
  let def = 45;
  const fx = fixture(t, {
    sleepSession: async (id, host) => void slept.push({ id, host }),
    defaultKeep: () => def,
    restore: async (args) => {
      restores.push(args);
      return { restored: [{ session: 'artifacts-demo', launched: [{ sessionId: SID }] }], failed: [] };
    },
  });
  const link = await fx.bridge.link({ session: SID, url: URL_, minutes: 'forever', host: 'h' });
  assert.equal(link.keep, null);
  assert.equal(link.sleepsAfter, 45);
  assert.equal(link.asleep, false);
  await fx.bridge.tick(); // the intro goes in
  fx.advance(44 * 60_000);
  await fx.bridge.tick();
  assert.deepEqual(slept, [], 'not before its keep');
  // Busy counts as activity: the clock starts over.
  fx.sessions[0].status = 'busy';
  fx.advance(2 * 60_000);
  await fx.bridge.tick();
  fx.sessions[0].status = 'idle';
  fx.advance(44 * 60_000);
  await fx.bridge.tick();
  assert.deepEqual(slept, []);
  fx.advance(2 * 60_000);
  await fx.bridge.tick();
  assert.deepEqual(slept, [{ id: SID, host: 'h' }]);
  const gone = fx.sessions.splice(0, 1)[0];
  let st = await fx.bridge.list();
  assert.equal(st.links[0].asleep, true);
  assert.equal(st.links.length, 1, 'asleep, not ended');
  // A mention wakes it.
  await fx.bridge.handleEvent({ type: 'message', channel: 'C0123ABCDEF', user: 'UOWNER', text: '<@UBOT> are you there?', ts: '1792777999.000100', thread_ts: THREAD });
  fx.advance(5000);
  await fx.bridge.tick();
  assert.deepEqual(restores, [[SID]]);
  fx.sessions.unshift(gone);
  fx.advance(5000);
  await fx.bridge.tick();
  st = await fx.bridge.list();
  assert.equal(st.links[0].asleep, false);
  assert.match(fx.sent.at(-1).text, /are you there/);
  // Its own keep, then the default again; 0 = never.
  assert.equal((await fx.bridge.setKeep(link.id, '2h')).sleepsAfter, 120);
  assert.equal((await fx.bridge.setKeep(link.id, 'never')).sleepsAfter, null);
  def = 0;
  const back = await fx.bridge.setKeep(link.id, null);
  assert.equal(back.keep, null);
  assert.equal(back.sleepsAfter, null);
  await assert.rejects(fx.bridge.setKeep(link.id, '5m'), /keep must be/);
  await assert.rejects(fx.bridge.setKeep('sl-000000', '1h'), (e) => e.status === 404);
});

test('keep: a session its host holds awake (held: background work, a wake-up of its own) counts as active', async (t) => {
  const tries = [];
  let held = 'it waits on 1 scheduled task';
  const fx = fixture(t, {
    defaultKeep: () => 30,
    sleepSession: async (id) => {
      tries.push(id);
      if (held) throw Object.assign(new Error(`stays awake: ${held}`), { held });
    },
  });
  await fx.bridge.link({ session: SID, url: URL_, minutes: 'forever' });
  await fx.bridge.tick(); // the intro goes in
  fx.advance(31 * 60_000);
  await fx.bridge.tick();
  assert.equal(tries.length, 1);
  assert.equal((await fx.bridge.list()).links[0].asleep, false, 'held: still awake');
  // Held counts as activity: no new try before another keep has passed.
  fx.advance(29 * 60_000);
  await fx.bridge.tick();
  assert.equal(tries.length, 1);
  held = null;
  fx.advance(2 * 60_000);
  await fx.bridge.tick();
  assert.equal(tries.length, 2);
  assert.equal((await fx.bridge.list()).links[0].asleep, true);
});

test('parseReadTarget: a link, a channel mention, a channel id or a channel name', () => {
  assert.deepEqual(parseReadTarget('https://team.slack.com/archives/C0123ABCDEF/p1700000000123456'), { channel: 'C0123ABCDEF', threadTs: THREAD });
  assert.deepEqual(parseReadTarget('<#C0123ABCDEF|team-x>'), { channel: 'C0123ABCDEF', threadTs: null });
  assert.deepEqual(parseReadTarget('<#G0123ABCDEF>'), { channel: 'G0123ABCDEF', threadTs: null });
  assert.deepEqual(parseReadTarget(' C0123ABCDEF '), { channel: 'C0123ABCDEF', threadTs: null });
  assert.deepEqual(parseReadTarget('#Team-Budgeting'), { name: 'team-budgeting' });
  assert.deepEqual(parseReadTarget('team_x.2'), { name: 'team_x.2' });
  assert.throws(() => parseReadTarget('two words'), /not a Slack link, channel name/);
  assert.throws(() => parseReadTarget(''), /not a Slack link, channel name/);
});

test('§slack.one-per-place: a thread, a channel or a DM has one session; another is refused with who holds it, until that link ends', async (t) => {
  const fx = fixture(t);
  fx.slack.handlers['conversations.history'] = () => ({ messages: [] });
  const a = await fx.bridge.link({ session: SID, url: URL_, minutes: 60, host: 'h' });
  await assert.rejects(fx.bridge.link({ session: OTHER, url: URL_, minutes: 60, host: 'h' }), (err) => {
    assert.equal(err.status, 409);
    assert.ok(err.message.includes(HELD_MARK));
    assert.match(err.message, new RegExp(`^this thread is already connected to artifacts-demo on h \\(${a.id}\\) — one session per place: disconnect it first \\(fleet slack disconnect ${a.id}\\)$`));
    return true;
  });
  // The same session again: a renewal, not a second link.
  assert.equal((await fx.bridge.link({ session: SID, url: URL_, minutes: 90, host: 'h' })).renewed, true);
  // The whole channel is another place: one session there too.
  const c = await fx.bridge.link({ session: OTHER, url: CHANNEL_URL, minutes: 60, host: 'h' });
  await assert.rejects(fx.bridge.link({ session: SID, url: CHANNEL_URL, minutes: 60, host: 'h' }), { status: 409, message: /^this channel is already connected to other/ });
  // Once a link ends, its place is free.
  await fx.bridge.unlink(c.id);
  assert.equal((await fx.bridge.link({ session: SID, url: CHANNEL_URL, minutes: 60, host: 'h' })).session, SID);
  // A relink of an ended link to a place someone else holds now: refused too.
  await assert.rejects(fx.bridge.relink(c.id), { status: 409 });
  assert.equal((await fx.bridge.list()).links.length, 2);
});

test('§slack.thread-owner: a thread with a link of its own reaches the channel\'s link as context only, marked; it is the channel\'s again once that link ends', async (t) => {
  const fx = fixture(t);
  fx.slack.handlers['conversations.history'] = () => ({ messages: [] });
  const chan = await fx.bridge.link({ session: SID, url: CHANNEL_URL, minutes: 60, mode: 'proactive', host: 'h' });
  const thread = await fx.bridge.link({ session: OTHER, url: URL_, minutes: 60, mode: 'proactive', host: 'h' });
  await fx.bridge.tick();
  fx.advance(10_000);
  await fx.bridge.tick(); // both intros in
  assert.match(fx.sent.find((x) => x.id === SID).text, /A thread another session follows through a connection of its own is that session's to answer/);
  assert.doesNotMatch(fx.sent.find((x) => x.id === OTHER).text, /A thread another session follows/);
  const before = fx.sent.length;
  // A mention in the thread: the thread's session answers; the channel's is not woken, no 👀 from it.
  await fx.bridge.handleEvent(msg(1, '<@UBOT> can you check?'));
  for (let i = 0; i < 2; i++) {
    fx.advance(10_000);
    await fx.bridge.tick();
  }
  assert.deepEqual(fx.sent.slice(before).map((x) => x.id), [OTHER]);
  assert.match(fx.sent.at(-1).text, /can you check\?/);
  assert.equal((await fx.bridge.list()).links.find((l) => l.id === chan.id).pending, 1, 'kept as context');
  // Something new in the channel wakes the channel's session, the thread's message along, marked.
  await fx.bridge.handleEvent({ type: 'message', channel: 'C0123ABCDEF', ts: '1792778300.000001', user: 'U1', text: 'deploy is red' });
  fx.advance(10_000);
  await fx.bridge.tick();
  const toChan = fx.sent.at(-1);
  assert.equal(toChan.id, SID);
  assert.match(toChan.text, new RegExp(`thread ${THREAD} \\(followed by session "other" through ${thread.id}: it answers there — context for you\\):\\n@you can you check\\?`));
  assert.doesNotMatch(toChan.text.split('\n').find((l) => l.includes(`thread ${THREAD}`)), /mentions you/);
  assert.match(toChan.text, /deploy is red/);
  // The thread's link ends: its thread is the channel's again.
  await fx.bridge.unlink(thread.id);
  const n = fx.sent.length;
  await fx.bridge.handleEvent(msg(2, 'anyone?'));
  fx.advance(10_000);
  await fx.bridge.tick();
  assert.equal(fx.sent.length, n + 1);
  assert.equal(fx.sent.at(-1).id, SID);
  assert.doesNotMatch(fx.sent.at(-1).text, /followed by session/);
});

test('§slack.keep-forever: a session kept awake for good is brought back as soon as it is gone, quietly, and told it was', async (t) => {
  const restores = [];
  let fx = null;
  fx = fixture(t, {
    restore: async (args) => {
      restores.push(args);
      fx.sessions.unshift({ session_id: SID, name: 'artifacts-demo', status: 'idle', handle: '%5', backend: 'tmux' });
      return { restored: [{ session: 'artifacts-demo', launched: [{ sessionId: SID }] }], failed: [] };
    },
  });
  fx.slack.handlers['conversations.history'] = () => ({ messages: [] });
  const link = await fx.bridge.link({ session: SID, url: CHANNEL_URL, minutes: 'forever', keep: 'forever', host: 'h' });
  assert.equal(link.keep, 0);
  assert.equal(link.sleepsAfter, null);
  await fx.bridge.tick(); // the intro
  fx.sessions.shift(); // its process ended (a reboot, a crash)
  fx.advance(61_000);
  await fx.bridge.tick();
  assert.deepEqual(restores, [[SID]], 'brought back with no message waiting');
  assert.equal(fx.slack.calls.filter((c) => c.method === 'chat.postMessage').length, 0, 'nobody told in Slack');
  fx.advance(61_000);
  await fx.bridge.tick();
  assert.match(fx.sent.at(-1).text, /^\[slack sl-[0-9a-f]{6}\] Your session stopped and was brought back[^]*CronCreate/);
  const n = fx.sent.length;
  fx.advance(61_000);
  await fx.bridge.tick();
  assert.equal(fx.sent.length, n, 'told once');
});

test('§slack.takeover: a resident bot\'s link whose session is gone is taken over by that bot from its recipe at once, never restored; when it cannot, the link ends', async (t) => {
  const runs = [];
  const restores = [];
  let fail = null;
  let fx = null;
  fx = fixture(t, {
    restore: async (args) => {
      restores.push(args);
      throw notDormant();
    },
    spawn: async () => assert.fail('never the generic spawn for a bot\'s link'),
    runBot: async (host, name, link) => {
      runs.push({ host, name, link });
      if (fail) throw new Error(fail);
      fx.sessions.push({ session_id: 'dddddddd-0000-0000-0000-000000000004', name: 'desk', tmux_session: 'desk', status: 'idle', handle: '%9', backend: 'tmux', origin: { job: 'desk', run: 'r2' } });
      return { name, tmuxSession: 'desk', run: { id: 'r2' }, prompt: 'Run bots/desk/channel.md.' };
    },
  });
  fx.slack.handlers['conversations.history'] = () => ({ messages: [] });
  fx.sessions[0].origin = { job: 'desk', run: 'r1' }; // started by the bot's recipe
  const link = await fx.bridge.link({ session: SID, url: CHANNEL_URL, minutes: 'forever', keep: 'forever', bot: 'desk', host: 'h' });
  assert.equal(link.bot, 'desk');
  await fx.bridge.tick();
  assert.equal(runs.length, 0, 'a session from its recipe is left alone');
  fx.sessions.shift();
  fx.advance(61_000);
  await fx.bridge.tick();
  await settle();
  assert.deepEqual(runs, [{ host: 'h', name: 'desk', link: link.id }], 'at the first check, with no failed restores first');
  assert.deepEqual(restores, [], 'never resumed with its old flags');
  const v = (await fx.bridge.list()).links[0];
  assert.equal(v.id, link.id);
  assert.equal(v.session, 'dddddddd-0000-0000-0000-000000000004');
  fx.advance(10_000);
  await fx.bridge.tick();
  const intro = fx.sent.at(-1);
  assert.equal(intro.id, 'dddddddd-0000-0000-0000-000000000004');
  assert.match(intro.text, /new session taking over the connection[^]*Your standing instructions for this connection[^]*\nRun bots\/desk\/channel\.md\.$/);

  // Its session gone again, and the bot cannot start: the link ends; the bot's tick starts it afresh.
  fail = 'desk: paused — nothing started';
  fx.sessions.pop();
  for (let i = 0; i < 3; i++) {
    fx.advance(61_000);
    await fx.bridge.tick();
  }
  const after = await fx.bridge.list();
  assert.equal(after.links.length, 0);
  assert.equal(after.ended[0].endReason, 'gone');
  assert.equal(after.ended[0].bot, 'desk');
});

test('§slack.wake: a session woken by a message is told it was brought back, in the same prompt as the message, whatever its keep', async (t) => {
  let fx = null;
  fx = fixture(t, {
    restore: async () => {
      fx.sessions.unshift({ session_id: SID, name: 'artifacts-demo', status: 'idle', handle: '%5', backend: 'tmux' });
      return { restored: [{ session: 'artifacts-demo', launched: [{ sessionId: SID }] }], failed: [] };
    },
  });
  const link = await fx.bridge.link({ session: SID, url: URL_, minutes: '1d', host: 'h' });
  assert.equal(link.keep, null, 'the default keep');
  await fx.bridge.tick(); // the intro
  fx.sessions.shift(); // put to sleep after its keep, or a reboot
  fx.advance(10_000);
  await fx.bridge.handleEvent(msg(1, '<@UBOT> still on it?'));
  await settle();
  for (let i = 0; i < 3; i++) {
    fx.advance(10_000);
    await fx.bridge.tick();
  }
  const after = fx.sent.slice(1).map((x) => x.text);
  assert.equal(after.length, 1, 'one prompt');
  assert.match(after[0], new RegExp(`^\\[slack ${link.id}\\] Your session stopped and was brought back[^]*CronCreate[^]*\\n\\n\\[slack ${link.id}\\] New in the thread[^]*still on it\\?`));
});

test('§slack.recipe: a resident\'s live session its bot did not start (a claimed link) is replaced from the recipe once idle, then put to sleep; one that cannot start keeps it', async (t) => {
  const runs = [];
  const slept = [];
  let fail = 'desk: busy host';
  let fx = null;
  fx = fixture(t, {
    status: 'busy',
    restore: async () => assert.fail('a resident is never restored'),
    sleepSession: async (id, host, opts) => void slept.push({ id, host, note: opts?.note }),
    runBot: async (host, name, link) => {
      runs.push({ host, name, link });
      if (fail) throw new Error(fail);
      fx.sessions.push({ session_id: 'dddddddd-0000-0000-0000-000000000004', name: 'desk', tmux_session: 'desk', status: 'idle', handle: '%9', backend: 'tmux', origin: { job: 'desk', run: 'r2' } });
      return { name, tmuxSession: 'desk', run: { id: 'r2' }, prompt: 'Run bots/desk/channel.md.' };
    },
  });
  fx.slack.handlers['conversations.history'] = () => ({ messages: [] });
  // An older session (no run tag of the bot), claimed by the bot's tick.
  const link = await fx.bridge.link({ session: SID, url: CHANNEL_URL, minutes: 'forever', keep: 'forever', bot: 'desk', host: 'h' });
  await fx.bridge.tick();
  assert.equal(runs.length, 0, 'not while it works');
  fx.sessions[0].status = 'idle';
  fx.advance(61_000);
  await fx.bridge.tick();
  assert.equal(runs.length, 1);
  let v = (await fx.bridge.list()).links[0];
  assert.equal(v.session, SID, 'a bot that cannot start leaves the old session connected');
  assert.equal(slept.length, 0);
  fx.advance(61_000);
  await fx.bridge.tick();
  assert.equal(runs.length, 1, 'tried again only after 10 minutes');
  fail = null;
  fx.advance(10 * 60_000);
  await fx.bridge.tick();
  await settle();
  assert.deepEqual(runs.at(-1), { host: 'h', name: 'desk', link: link.id });
  v = (await fx.bridge.list()).links[0];
  assert.equal(v.id, link.id, 'the same link');
  assert.equal(v.session, 'dddddddd-0000-0000-0000-000000000004');
  assert.deepEqual(slept, [{ id: SID, host: 'h', note: 'Slack: bot desk took over its connection' }]);
  fx.advance(10_000);
  await fx.bridge.tick();
  const intro = fx.sent.at(-1);
  assert.equal(intro.id, 'dddddddd-0000-0000-0000-000000000004');
  assert.match(intro.text, /new session taking over the connection[^]*Your standing instructions for this connection[^]*\nRun bots\/desk\/channel\.md\.$/);
  // The recipe's session is left alone from then on.
  fx.advance(20 * 60_000);
  await fx.bridge.tick();
  assert.equal(runs.length, 2);
});

test('link: bot must be a bot name', async (t) => {
  const fx = fixture(t);
  await assert.rejects(fx.bridge.link({ session: SID, url: URL_, minutes: 60, host: 'h', bot: 'no spaces' }), { status: 400, message: /bot must be a bot name/ });
});

test('§slack.self-connect: a session a Slack mention started connects only within its channel; the owner and other sessions anywhere', async (t) => {
  const fx = fixture(t);
  fx.slack.handlers['conversations.history'] = () => ({ messages: [] });
  const OTHER_CHANNEL = 'https://team.slack.com/archives/C0999ZZZZZZ';
  // Started from a mention in a thread of C0123ABCDEF.
  await fx.bridge.link({ session: SID, url: URL_, minutes: '1d', host: 'h', first: 'help', firstFrom: 'U1' });
  // From inside itself: the whole channel and another thread of it, yes.
  const chan = await fx.bridge.link({ pane: '%5', url: CHANNEL_URL, minutes: '1d', host: 'h' });
  assert.equal(chan.channel, 'C0123ABCDEF');
  await fx.bridge.link({ pane: '%5', url: 'https://team.slack.com/archives/C0123ABCDEF/p1792778700000001', minutes: '1d', host: 'h' });
  // Another channel, a DM, or another session pushed there from inside it: refused.
  await assert.rejects(fx.bridge.link({ pane: '%5', url: OTHER_CHANNEL, minutes: '1d', host: 'h' }), (err) => err.status === 403 && /only within its own channel \(<#C0123ABCDEF>\)/.test(err.message));
  await assert.rejects(fx.bridge.link({ pane: '%5', url: '@UOWNER', minutes: '1d', host: 'h' }), (err) => err.status === 403);
  await assert.rejects(fx.bridge.link({ session: OTHER, fromPane: '%5', url: OTHER_CHANNEL, minutes: '1d', host: 'h' }), (err) => err.status === 403);
  // The owner (no pane of a session), or a session no mention started: anywhere.
  await fx.bridge.link({ session: SID, url: OTHER_CHANNEL, minutes: '1d', host: 'h' });
  const fx2 = fixture(t);
  fx2.slack.handlers['conversations.history'] = () => ({ messages: [] });
  await fx2.bridge.link({ session: SID, url: URL_, minutes: '1d', host: 'h' });
  await fx2.bridge.link({ pane: '%5', url: OTHER_CHANNEL, minutes: '1d', host: 'h' });
  // Its intro says it manages its connection within the channel, and what the whole channel means.
  await fx.bridge.tick();
  const intro = fx.sent.find((x) => x.id === SID).text;
  assert.match(intro, /you manage your own connection within this channel/);
  assert.match(intro, /connect to it when you are asked to follow the channel/);
});

test('§slack.self-disconnect: anyone may ask a session to leave; a session a Slack mention started ends only its own connections', async (t) => {
  const fx = fixture(t);
  fx.slack.handlers['conversations.history'] = () => ({ messages: [] });
  const mine = await fx.bridge.link({ session: SID, url: URL_, minutes: '1d', host: 'h', first: 'help', firstFrom: 'U1' });
  const other = await fx.bridge.link({ session: OTHER, url: CHANNEL_URL, minutes: '1d', host: 'h' });
  await fx.bridge.tick();
  assert.match(fx.sent.find((x) => x.id === SID).text, new RegExp(`asks you to leave it, disconnect: \`fleet slack disconnect ${mine.id}\``));
  // From inside the mention-started session: another session's connection is refused, its own ends.
  await assert.rejects(fx.bridge.unlink(other.id, { fromPane: '%5', host: 'h' }), (err) => err.status === 403 && /only its own connections/.test(err.message));
  await fx.bridge.unlink(mine.id, { fromPane: '%5', host: 'h' });
  // The owner (no pane), and a session no mention started: any connection.
  await fx.bridge.unlink(other.id, { fromPane: '%6', host: 'h' });
  assert.equal((await fx.bridge.list()).links.length, 0);
});
