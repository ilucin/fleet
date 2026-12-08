// The inbox (lib/inbox.mjs): signals from each source, the config keys, the settings route's
// checks, a pass into the ledger (rules create and close), an item's session. No model, no network.
import test from 'node:test';
import assert from 'node:assert/strict';

import { normalizeConfig } from '../lib/config.mjs';
import { checkInboxSettings, createInbox, itemPrompt, prItems, sessionItems, taskItems } from '../lib/inbox.mjs';
import { DEFAULT_MAIL_RULES } from '../lib/inbox-steward.mjs';

const HOME = '/home/tester';
const pr = (over) => ({
  column: 'waitingOnMe', owner: 'acme', repo: 'app', number: 1, title: 'Fix it', url: 'https://github.com/acme/app/pull/1',
  author: 'someone', draft: false, updatedAt: 1000, additions: 20, deletions: 5, changedFiles: 2, size: 'XS',
  checks: 'success', reviewDecision: 'reviewRequired', ...over,
});

test('§inbox.pr-items: quick reviews, deep big ones, approved PRs, changes requested, mentions; others left out', () => {
  const items = prItems({
    prs: [
      pr({ number: 1, url: 'u1', additions: 40, deletions: 10, changedFiles: 3 }),
      pr({ number: 2, url: 'u2', additions: 900, deletions: 100, changedFiles: 20, size: 'XL' }),
      pr({ number: 3, url: 'u3', column: 'readyToMergeMine', checks: 'failure' }),
      pr({ number: 4, url: 'u4', column: 'reviewMine', reviewDecision: 'changesRequested' }),
      pr({ number: 5, url: 'u5', column: 'reviewMine' }),
      pr({ number: 6, url: 'u6', column: 'draftMine' }),
      pr({ number: 7, url: 'u7', column: 'unseenMentions', mention: { at: 5, author: 'ana', url: 'u7#c', excerpt: '@me?' } }),
    ],
  });
  const by = Object.fromEntries(items.map((i) => [i.meta.number, i]));
  assert.deepEqual(Object.keys(by).map(Number), [1, 2, 3, 4, 7]);
  assert.equal(by[1].ref, 'pr:u1');
  assert.equal(by[1].effort, 'quick');
  assert.equal(by[1].ask, 'Review · +40 −10 in 3 files');
  assert.equal(by[2].effort, 'deep');
  assert.equal(by[3].ask, 'Approved, but CI is failing');
  assert.equal(by[4].ask, 'Changes requested');
  assert.equal(by[7].kind, 'mention');
  assert.equal(by[7].effort, 'quick');
  assert.equal(by[7].url, 'u7#c');
  assert.ok(items.every((i) => !('section' in i)));
});

test('§inbox.task-items: due and overdue tasks, recent tasks in progress, effort null', () => {
  const now = new Date(2026, 9, 20, 10).getTime();
  const items = taskItems(
    {
      tasks: [
        { id: '1', title: 'A', url: 'x', column: 'due', dueDate: '2026-10-19', status: { name: 'Doing' }, project: { name: 'P' } },
        { id: '2', title: 'B', url: 'x', column: 'due', dueDate: '2026-10-20', status: { name: 'Doing' } },
        { id: '3', title: 'C', url: 'x', column: 'inProgress', lastActivityAt: now - 3600_000, status: { name: 'Doing' } },
        { id: '4', title: 'D', url: 'x', column: 'inProgress', lastActivityAt: now - 30 * 24 * 3600_000 },
        { id: '5', title: 'E', url: 'x', column: 'toDo' },
      ],
    },
    now,
  );
  assert.deepEqual(items.map((i) => i.ref), ['task:1', 'task:2', 'task:3']);
  assert.match(items[0].ask, /^Overdue 2026-10-19/);
  assert.match(items[1].ask, /^Due today/);
  assert.equal(items[0].meta.due, '2026-10-19');
  assert.ok(items.every((i) => i.effort === null));
});

test('§inbox.session-items: waiting sessions, never the operator, the steward, a shared host or a linked session', () => {
  const body = {
    hosts: [
      {
        name: 'workstation',
        ok: true,
        sessions: [
          { session_id: 'a', status: 'waiting', display_title: 'fix-login', waiting_for: 'Allow Bash?' },
          { session_id: 'b', status: 'busy' },
          { session_id: 'c', status: 'waiting', operator: true },
          { session_id: 'd', status: 'waiting', steward: true },
          { session_id: 'e', status: 'waiting' },
        ],
      },
      { name: 'teamshed', ok: true, shared: true, sessions: [{ session_id: 'f', status: 'waiting' }] },
      { name: 'laptop', ok: false, sessions: [{ session_id: 'g', status: 'waiting' }] },
    ],
  };
  const items = sessionItems(body, new Set(['workstation/e']));
  assert.deepEqual(items.map((i) => i.ref), ['session:workstation/a']);
  assert.equal(items[0].ask, 'Waiting: Allow Bash?');
  assert.equal(items[0].href, '#/s/workstation/a');
  assert.equal(items[0].effort, 'quick');
});

test('§inbox.config-defaults, §inbox.config-check: new keys, old ones ignored', () => {
  const c = normalizeConfig({ self: 'laptop', inbox: { host: 'laptop', model: 'sonnet', briefModel: 'haiku', briefMinutes: 3, slackModel: 'x' } }, { env: {}, home: HOME });
  assert.equal(c.inbox.enabled, true);
  assert.equal(c.inbox.stewardModel, 'opus');
  assert.equal(c.inbox.digestMinutes, 10);
  assert.equal(c.inbox.digestMinutesOff, 60);
  assert.equal(c.inbox.scanMinutes, 60);
  assert.equal(c.inbox.slackMinutes, 2);
  assert.equal(c.inbox.model, undefined);
  assert.throws(() => normalizeConfig({ self: 'l', inbox: { digestMinutesOff: 0 } }, { env: {}, home: HOME }), /config\.inbox\.digestMinutesOff must be a number >= 1: 0/);
  assert.throws(() => normalizeConfig({ self: 'l', inbox: { stewardModel: 'rm -rf' } }, { env: {}, home: HOME }), /config\.inbox\.stewardModel must be a model id/);
  assert.throws(() => normalizeConfig({ self: 'l', inbox: [] }, { env: {}, home: HOME }), /config\.inbox must be an object \{ host, workHours, workDays, stewardModel, … \}/);
  const other = normalizeConfig({ self: 'workstation', inbox: { host: 'laptop' } }, { env: {}, home: HOME });
  assert.equal(other.inbox.enabled, false);
  const off = normalizeConfig({ self: 'laptop', inbox: { host: 'laptop' } }, { env: { FLEET_WEB_INBOX: 'off' }, home: HOME });
  assert.equal(off.inbox.enabled, false);
});

test('§inbox.settings-route: the checks and the acceptance example', () => {
  assert.deepEqual(checkInboxSettings({ digestMinutes: 15, workDays: [5, 1, 1] }).ok, { digestMinutes: 15, workDays: [1, 5] });
  assert.equal(checkInboxSettings({ digestMinutesOff: 1 }).error, 'digestMinutesOff must be a whole number of minutes, 5–1440');
  assert.equal(checkInboxSettings({ scanMinutes: 10 }).error, 'scanMinutes must be a whole number of minutes, 15–1440');
  assert.equal(checkInboxSettings({ slackMinutes: 121 }).error, 'slackMinutes must be a whole number of minutes, 1–120');
  assert.match(checkInboxSettings({ stewardModel: 'rm -rf' }).error, /stewardModel must be a model id/);
  assert.deepEqual(checkInboxSettings({ stewardModel: 'sonnet', comms: false, language: ' Croatian ' }).ok, { stewardModel: 'sonnet', comms: false, language: 'Croatian' });
  assert.equal(checkInboxSettings({ scanRules: 'Only DMs.' }).ok.scanRules, 'Only DMs.');
  assert.equal(checkInboxSettings({ scanRules: '' }).ok.scanRules, null);
  assert.equal(checkInboxSettings({ scanRules: DEFAULT_MAIL_RULES }).ok.scanRules, null);
  assert.match(checkInboxSettings({ slackRules: 'x'.repeat(9000) }).error, /slackRules/);
  assert.match(checkInboxSettings({}).error, /^nothing to change \(/);
});

function setup({ prs = [], tasks = [], hosts = [], now = new Date(2026, 11, 8, 9).getTime() } = {}) {
  const clock = { t: now };
  const data = { prs, tasks, hosts };
  const told = [];
  const steward = {
    add: (kind, text) => told.push({ kind, text }),
    tick: async () => {},
    response: async () => ({ state: 'running' }),
    stamp: (h) => h,
    isSteward: () => false,
    state: () => ({}),
  };
  const settings = normalizeConfig({ self: 'laptop', inbox: { host: 'laptop', workHours: [9, 18] } }, { env: {}, home: HOME }).inbox;
  const inbox = createInbox({
    settings,
    cli: {
      prs: async () => ({ prs: data.prs }),
      tasks: async () => {
        if (data.tasks === 'fail') throw new Error('Productive is down');
        return { tasks: data.tasks };
      },
    },
    getFleet: async () => ({ hosts: data.hosts }),
    makeSteward: () => steward,
    now: () => clock.t,
  });
  return { inbox, data, clock, told };
}

test('§inbox.pass, §inbox.rule-items, §inbox.rule-close: a pass fills the ledger; the next closes what left', async () => {
  const { inbox, data, told } = setup({ prs: [pr({ number: 7, url: 'https://github.com/acme/app/pull/7', additions: 40, deletions: 10, changedFiles: 3 })] });
  await inbox.pass();
  let r = await inbox.response();
  assert.equal(r.items.length, 1);
  assert.equal(r.items[0].evidence[0].ref, 'pr:https://github.com/acme/app/pull/7');
  assert.equal(r.plan.blocks.length, 1);
  assert.ok(told.some((e) => e.kind === 'rule' && e.text.startsWith('Rule create #1')));
  data.prs = [];
  await inbox.pass();
  r = await inbox.response();
  assert.equal(r.items.length, 0);
  assert.equal(r.closed[0].closeNote, 'the pull request no longer waits on you');
  assert.equal(r.closed[0].closedBy, 'rule');
});

test('§inbox.pass: a failing source keeps its items and reports its error', async () => {
  const { inbox, data } = setup({ tasks: [{ id: '1', title: 'A', url: 'x', column: 'due', dueDate: '2026-12-08', status: { name: 'Doing' } }] });
  await inbox.pass();
  data.tasks = 'fail';
  await inbox.pass();
  const r = await inbox.response();
  assert.equal(r.items.length, 1, 'a failing source changes no live flag');
  assert.deepEqual([r.sources.productive.ok, r.sources.productive.error], [false, 'Productive is down']);
});

test('§inbox.dismiss, §inbox.undo: the user closes, the steward hears of undoing its close', async () => {
  const { inbox, told } = setup();
  const a = inbox.createItem({ title: 'Answer Luka' });
  assert.ok(told.some((e) => e.text === 'You added #1 “Answer Luka” (today)'));
  inbox.updateItem(a.id, { state: 'done', by: 'steward', note: 'you replied in the thread at 08:41' });
  const ch = inbox.changes({ item: a.id, limit: 1 })[0];
  const back = inbox.undo(ch.id);
  assert.equal(back.state, 'open');
  assert.ok(told.some((e) => e.text === 'You undid the steward\'s close of #1 “Answer Luka”'));
  inbox.dismiss(a.id);
  assert.equal((await inbox.response()).closed[0].closedBy, 'user');
  assert.throws(() => inbox.dismiss(42), /no inbox item #42/);
});

test('§inbox.item-spawn: the first prompt, the link, and only an open item', async () => {
  const { inbox } = setup();
  const it = inbox.createItem({ title: 'Apply 2 and 4 from brain dreams', why: 'follow-up of the brain-dream session' });
  assert.equal(
    itemPrompt(it, '  Start with 2. '),
    'Inbox item #1 “Apply 2 and 4 from brain dreams”: follow-up of the brain-dream session. When you are done, run fleet done --note "<what you did>". Start with 2.',
  );
  const withEv = inbox.createItem({ title: 'Review', evidence: [{ source: 'github', ref: 'pr:u', url: 'https://github.com/acme/app/pull/7' }] });
  assert.equal(itemPrompt(withEv), 'Inbox item #2 “Review”. Evidence: https://github.com/acme/app/pull/7. When you are done, run fleet done --note "<what you did>".');
  let sent = null;
  const r = await inbox.spawnItem(it.id, ' Start with 2. ', async (prompt) => {
    sent = prompt;
    return { ok: true, host: 'workstation', tmuxSession: 'brain-dreams' };
  });
  assert.match(sent, /Start with 2\.$/);
  assert.deepEqual([r.item.session.host, r.item.session.tmuxSession], ['workstation', 'brain-dreams']);
  inbox.dismiss(it.id);
  await assert.rejects(inbox.spawnItem(it.id, '', async () => ({})), /item #1 is done; only an open item gets a session/);
});
