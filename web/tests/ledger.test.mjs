import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLedger, dayPlan, dayStart, localDate, checkFields, LedgerError, horizonForDue, slackRefOfUrl } from '../lib/ledger.mjs';

const at = (date, hh, mm = 0) => dayStart(date) + (hh * 60 + mm) * 60000;
const D = '2026-12-08';
function ledgerAt(t0 = at(D, 9)) {
  let t = t0;
  const clock = () => t;
  const l = createLedger({ file: ':memory:', now: clock });
  return { l, set: (v) => (t = v), tick: (ms = 1000) => (t += ms) };
}
const pr = (n, extra = {}) => ({ ref: `pr:https://github.com/acme/app/pull/${n}`, source: 'github', kind: 'review', effort: 'quick', title: `PR ${n}`, ask: 'Review · +40 −10 in 3 files', url: `https://github.com/acme/app/pull/${n}`, at: at(D, 8), ...extra });

test('§inbox.plan: items laid into the gaps, one overflows', () => {
  const p = dayPlan({
    items: [
      { id: 1, title: 'A', minutes: 15 },
      { id: 2, title: 'B', minutes: 90 },
      { id: 3, title: 'C', minutes: 480 },
    ],
    events: [
      { start: at(D, 10), end: at(D, 10, 15), title: 'Standup' },
      { start: at(D, 11, 30), end: at(D, 12, 30), title: 'Lunch' },
    ],
    workHours: [9, 18],
    now: at(D, 9),
  });
  const items = p.blocks.filter((b) => b.kind === 'item');
  assert.deepEqual(items.map((b) => [b.id, b.start, b.end]), [
    [1, at(D, 9), at(D, 9, 15)],
    [2, at(D, 12, 30), at(D, 14)],
  ]);
  assert.deepEqual(p.overflow, [3]);
  assert.equal(p.workMinutes, 585);
  assert.equal(p.freeMinutes, 9 * 60 - 75);
  assert.equal(p.date, D);
});

test('§inbox.rule-items, §inbox.item-defaults: a review signal becomes an open today item', () => {
  const { l } = ledgerAt();
  const { events } = l.applySignals('github', [pr(7)]);
  const [it] = l.openItems();
  assert.equal(it.state, 'open');
  assert.equal(it.horizon, 'today');
  assert.equal(it.effort, 'quick');
  assert.equal(it.minutes, 10);
  assert.equal(it.why, 'Review · +40 −10 in 3 files');
  assert.equal(it.evidence[0].live, true);
  assert.match(events[0].text, /^Rule create #1 “PR 7”/);
  // reported again: no second item
  l.applySignals('github', [pr(7)]);
  assert.equal(l.openItems().length, 1);
});

test('§inbox.rule-items: a task due later goes to its horizon with its due date', () => {
  assert.equal(horizonForDue('2026-12-09', D), 'tomorrow');
  assert.equal(horizonForDue('2026-12-12', D), 'week');
  assert.equal(horizonForDue('2027-01-12', D), 'later');
  assert.equal(horizonForDue('2026-12-01', D), 'today');
  const { l } = ledgerAt();
  l.applySignals('productive', [{ ref: 'task:1001', source: 'productive', kind: 'task', effort: null, title: 'Fix login', ask: 'Due 2026-12-12 · Working', meta: { due: '2026-12-12' } }]);
  const [it] = l.openItems();
  assert.equal(it.horizon, 'week');
  assert.equal(it.due, '2026-12-12');
  assert.equal(it.effort, 'medium');
  assert.equal(it.minutes, 30);
});

test('§inbox.rule-close: the approved PR closes its item by rule', () => {
  const { l, tick } = ledgerAt();
  l.applySignals('github', [pr(7)]);
  tick();
  const { events } = l.applySignals('github', []);
  const it = l.get(1);
  assert.equal(it.state, 'done');
  assert.equal(it.closedBy, 'rule');
  assert.equal(it.closeNote, 'the pull request no longer waits on you');
  const ch = l.changes({ item: 1 });
  assert.equal(ch[0].op, 'close');
  assert.equal(ch[0].actor, 'rule');
  assert.match(events[0].text, /^Rule close #1/);
});

test('§inbox.rule-close: Slack notes; mixed evidence is not closed but told to the steward', () => {
  const { l } = ledgerAt();
  l.create({ title: 'Answer Ana', by: 'steward', evidence: [{ source: 'slack', ref: 'slack:D1' }] });
  l.create({ title: 'Send the offer', by: 'steward', evidence: [{ source: 'slack', ref: 'slack:C1:1.2' }, { source: 'meeting', title: 'said on the 1:1' }] });
  l.applySignals('slack', [{ ref: 'slack:D1', source: 'slack' }, { ref: 'slack:C1:1.2', source: 'slack' }]);
  const { events } = l.applySignals('slack', [], { slackNotes: { 'slack:D1': 'answered', 'slack:C1:1.2': 'answered' } });
  assert.equal(l.get(1).state, 'done');
  assert.equal(l.get(1).closeNote, 'you answered in the conversation');
  assert.equal(l.get(2).state, 'open');
  assert.ok(events.some((e) => e.kind === 'gone' && e.text === 'slack:C1:1.2 no longer reported on #2 “Send the offer”'));
});

test('§inbox.rule-reopen: new activity reopens a done item; a dropped one forgets the ref', () => {
  const { l, tick, set } = ledgerAt();
  l.applySignals('github', [pr(7), pr(8)]);
  l.update(1, { state: 'done' });
  l.update(2, { state: 'dropped' });
  tick();
  l.applySignals('github', [pr(7, { at: at(D, 8) }), pr(8)]);
  assert.equal(l.get(1).state, 'done', 'older activity does not reopen');
  set(at(D, 11));
  const { events } = l.applySignals('github', [pr(7, { at: at(D, 10), ask: 'Review again' }), pr(8, { at: at(D, 10) })]);
  assert.equal(l.get(1).state, 'open');
  assert.equal(l.changes({ item: 1 })[0].note, 'new activity: Review again');
  assert.equal(l.get(2).state, 'dropped');
  assert.ok(events.some((e) => e.text.startsWith('Rule reopen #1')));
  l.applySignals('github', [pr(7)]);
  assert.equal(l.get(2).evidence.length, 0, 'unreported for a pass: forgotten');
  l.applySignals('github', [pr(7), pr(8)]);
  assert.equal(l.openItems().length, 2, 'a new item for the next report');
});

test('§inbox.item-checks, §inbox.create-route: messages and the ref conflict', () => {
  const bad = (body, msg) => assert.throws(() => checkFields(body, { create: true }), (e) => e instanceof LedgerError && e.message === msg);
  bad({ title: ' ' }, 'title must be 1–200 characters');
  bad({ title: 'x', horizon: 'soon' }, 'horizon must be one of today, tomorrow, week, later');
  bad({ title: 'x', effort: 'big' }, 'effort must be quick, medium or deep');
  bad({ title: 'x', minutes: 481 }, 'minutes must be a whole number 1–480');
  bad({ title: 'x', due: '2026-13-01' }, 'due must be a date YYYY-MM-DD or null');
  bad({ title: 'x', confidence: 2 }, 'confidence must be a number 0–1');
  bad({ title: 'x', by: 'bot' }, 'by must be user or steward');
  bad({ title: 'x', why: 'y'.repeat(501) }, 'why must be at most 500 characters');
  const { l } = ledgerAt();
  const a = l.create({ title: 'One', evidence: [{ source: 'slack', ref: 'slack:D1' }] });
  assert.equal(a.state, 'open');
  // One DM, two asks: a Slack ref may be on several items; any other ref may not.
  assert.equal(l.create({ title: 'Two', evidence: [{ source: 'slack', ref: 'slack:D1' }] }).evidence[0].ref, 'slack:D1');
  l.create({ title: 'PR', evidence: [{ source: 'github', ref: 'pr:u1' }] });
  assert.throws(() => l.create({ title: 'PR again', evidence: [{ source: 'github', ref: 'pr:u1' }] }), /pr:u1 is already on item #3/);
  const b = l.create({ title: 'Promise', evidence: [{ source: 'user', title: 'told the steward' }] });
  assert.equal(b.evidence[0].ref, 'user:1');
  assert.throws(() => l.update(99, { title: 'x' }), /no inbox item #99/);
});

test('§inbox.states, §inbox.update-route: allowed steps only', () => {
  const { l } = ledgerAt();
  l.create({ title: 'P', state: 'proposed', confidence: 0.7, by: 'steward' });
  assert.equal(l.get(1).confidence, 0.7);
  assert.throws(() => l.update(1, { state: 'done' }), /item #1 is proposed; it cannot become done/);
  l.update(1, { state: 'open' });
  assert.equal(l.changes({ item: 1 })[0].op, 'accept');
  l.update(1, { state: 'done', by: 'steward', note: 'you replied at 08:41' });
  const it = l.get(1);
  assert.equal(it.closedBy, 'steward');
  assert.equal(it.closeNote, 'you replied at 08:41');
  assert.throws(() => l.update(1, { title: 'P' }), /nothing to change/);
  l.update(1, { state: 'open' });
  assert.equal(l.get(1).closedAt, null);
});

test('§inbox.move-route: before and last', () => {
  const { l } = ledgerAt();
  for (const t of ['A', 'B', 'C']) l.create({ title: t });
  l.move(3, { horizon: 'today', before: 1 });
  assert.deepEqual(l.openItems().map((i) => i.title), ['C', 'A', 'B']);
  l.move(3, { horizon: 'today', before: null });
  assert.deepEqual(l.openItems().map((i) => i.title), ['A', 'B', 'C']);
  assert.throws(() => l.move(1, { horizon: 'week', before: 2 }), /before must be an item in week/);
  l.move(1, { horizon: 'tomorrow', before: null });
  assert.equal(l.get(1).horizon, 'tomorrow');
});

test('§inbox.undo: the steward close undone; only the latest change', () => {
  const { l } = ledgerAt();
  l.create({ title: 'Answer Luka' });
  l.update(1, { state: 'done', by: 'steward', note: 'you replied in the thread at 08:41' });
  const close = l.changes({ item: 1 })[0];
  const { item } = l.undo(close.id);
  assert.equal(item.state, 'open');
  assert.equal(item.closedAt, null);
  const u = l.changes({ item: 1 })[0];
  assert.equal(u.op, 'undo');
  assert.equal(u.actor, 'user');
  assert.throws(() => l.undo(close.id), new RegExp(`item #1 changed since; undo #${u.id} first`));
  assert.throws(() => l.undo(999), /no inbox change #999/);
});

test('§inbox.merge-route, §inbox.undo: merge moves evidence and undo gives it back', () => {
  const { l } = ledgerAt();
  l.create({ title: 'Spec review', evidence: [{ source: 'github', ref: 'pr:x' }] });
  l.create({ title: 'Luka asks', state: 'proposed', evidence: [{ source: 'slack', ref: 'slack:D9' }] });
  const into = l.merge(2, { into: 1 });
  assert.deepEqual(into.evidence.map((e) => e.ref), ['pr:x', 'slack:D9']);
  assert.equal(l.get(2).state, 'merged');
  assert.equal(l.get(2).mergedInto, 1);
  assert.throws(() => l.merge(1, { into: 1 }), /into must be another open item/);
  const mc = l.changes({ item: 2 })[0];
  l.undo(mc.id);
  assert.equal(l.get(2).state, 'proposed');
  assert.deepEqual(l.get(2).evidence.map((e) => e.ref), ['slack:D9']);
  assert.deepEqual(l.get(1).evidence.map((e) => e.ref), ['pr:x']);
});

test('§inbox.undo: undoing a create drops the item', () => {
  const { l } = ledgerAt();
  l.create({ title: 'Oops' });
  l.undo(l.changes({ item: 1 })[0].id);
  assert.equal(l.get(1).state, 'dropped');
});

test('§inbox.new-day: tomorrow becomes today, due items come to today', () => {
  const { l, set } = ledgerAt();
  l.newDay();
  l.create({ title: 'T', horizon: 'tomorrow' });
  l.create({ title: 'W', horizon: 'week', due: '2026-12-09' });
  l.create({ title: 'L', horizon: 'later' });
  assert.equal(l.newDay(), false);
  set(at('2026-12-09', 7));
  assert.equal(l.newDay(), true);
  assert.deepEqual(l.openItems().filter((i) => i.horizon === 'today').map((i) => i.title), ['T', 'W']);
  assert.equal(l.changes({ item: 1 })[0].note, 'new day');
  assert.equal(l.get(3).horizon, 'later');
});

test('§inbox.item-session-state: id filled, waiting raises, done closes, gone clears', () => {
  const { l, set } = ledgerAt();
  l.create({ title: 'A' });
  l.create({ title: 'B' });
  l.create({ title: 'C' });
  l.linkSession(2, { host: 'workstation', tmuxSession: 'todo-2' });
  l.linkSession(3, { host: 'workstation', tmuxSession: 'todo-3' });
  const body = (rows) => ({ hosts: [{ name: 'workstation', ok: true, sessions: rows }] });
  let r = l.followSessions(body([{ tmux_session: 'todo-2', session_id: 'abc', status: 'waiting' }, { tmux_session: 'todo-3', session_id: 'def', status: 'busy' }]));
  assert.equal(l.get(2).session.id, 'abc');
  assert.ok(r.linked.has('workstation/abc'));
  assert.deepEqual(l.openItems().map((i) => i.title), ['B', 'A', 'C']);
  assert.equal(l.changes({ item: 2 })[0].note, 'the session waits on you');
  r = l.followSessions(body([{ tmux_session: 'todo-2', session_id: 'abc', status: 'idle', done: { at: 1, note: 'applied 2 and 4' } }, { tmux_session: 'todo-3', session_id: 'def', status: 'busy' }]));
  assert.equal(l.get(2).state, 'done');
  assert.equal(l.get(2).closedBy, 'session');
  assert.equal(l.get(2).closeNote, 'applied 2 and 4');
  set(at(D, 10));
  l.followSessions(body([]));
  assert.equal(l.get(3).session, null);
  assert.equal(l.changes({ item: 3 })[0].note, 'the session ended without done');
  assert.throws(() => l.linkSession(2, { host: 'w', tmuxSession: 'x' }), /item #2 is done; only an open item gets a session/);
});

test('§inbox.calendar-route: checks and storage', () => {
  const { l } = ledgerAt();
  assert.throws(() => l.setCalendar({ date: 'today', events: [] }), /date must be a date YYYY-MM-DD/);
  assert.throws(() => l.setCalendar({ date: D, events: [{ start: 2, end: 1, title: 'x' }] }), /events\[0\] must be \{ start, end, title \} with start before end/);
  assert.throws(() => l.setCalendar({ date: D, events: Array.from({ length: 51 }, () => ({ start: 1, end: 2, title: 'x' })) }), /at most 50 events a day/);
  l.setCalendar({ date: D, events: [{ start: at(D, 10), end: at(D, 11), title: 'Sync' }] });
  assert.equal(l.calendar().events.length, 1);
  l.create({ title: 'A', minutes: 60 });
  const p = l.plan([9, 18]);
  assert.equal(p.blocks.length, 2);
  assert.equal(localDate(p.from), D);
});

test('§inbox.changes-route: limit check', () => {
  const { l } = ledgerAt();
  assert.throws(() => l.changes({ limit: 0 }), /limit must be a whole number 1–500/);
  l.create({ title: 'A' });
  assert.equal(l.changes().length, 1);
});

test('§inbox.slack-conversation: Slack evidence with a link gets its conversation\'s ref', () => {
  assert.equal(slackRefOfUrl('https://x.slack.com/archives/D03U24X0NSH/p1796765000547429'), 'slack:D03U24X0NSH');
  assert.equal(slackRefOfUrl('https://x.slack.com/archives/C0CJXDHM000/p1796640304197039?thread_ts=1796400898.989919&cid=C0CJXDHM000'), 'slack:C0CJXDHM000:1796400898.989919');
  assert.equal(slackRefOfUrl('https://x.slack.com/archives/C0CJXDHM000/p1796640304197039'), 'slack:C0CJXDHM000:1796640304.197039');
  assert.equal(slackRefOfUrl('https://example.com/x'), null);
  const l = createLedger({ file: ':memory:' });
  const it = l.create({ title: 'Odgovori Ivanu', evidence: [{ source: 'slack', ref: 'slack:1', url: 'https://x.slack.com/archives/D03U24X0NSH/p1796765000547429' }] }, { actor: 'steward' });
  assert.equal(it.evidence[0].ref, 'slack:D03U24X0NSH');
  // The conversation is not reported open (it was answered): the rule closes the item.
  l.applySignals('slack', []);
  assert.equal(l.get(it.id).state, 'done');
});
