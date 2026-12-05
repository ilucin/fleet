// Talking with an agent about an architecture map (plain/internal/core/architecture-maps.plain).
//
// The map's side of a conversation: tools that read the model (the viewer's canvas data) and drive
// the person's map, the instructions that make the agent point while it talks, the context line
// each message carries, and the conversations themselves (an event log the UI long-polls, map
// commands it runs in the viewer frame and acknowledges). The agent connection is agent-talk/.
// Nothing here knows Fleet: a desktop app can serve the same conversations over its own IPC.
import crypto from 'node:crypto';

import { AGENTS, agentsAvailable, createTalk as defaultCreateTalk } from './agent-talk/index.mjs';

export const PERSPECTIVES = ['structure', 'data', 'entities', 'flows', 'deploy'];
const COMMAND_TIMEOUT_MS = 6000;
const MAX_EVENTS = 4000;
const MAX_TEXT = 4000;

// ---- the model, as the viewer draws it ------------------------------------------------------

/** Lookups over canvasData(model): describe, search, flows, the diff. */
export function mapIndex(data) {
  const byId = new Map(data.nodes.map((n) => [n.id, n]));
  const rels = data.edges.filter((e) => e.layer === 'rel');
  const flows = data.flows ?? [];
  const ancestors = (n) => {
    const out = [];
    for (let p = byId.get(n.parent); p && p.id !== '__root'; p = byId.get(p.parent)) out.unshift(p);
    return out;
  };
  const inSubtree = (rootId, id) => {
    for (let n = byId.get(id); n; n = byId.get(n.parent)) if (n.id === rootId) return true;
    return false;
  };
  const label = (id) => {
    const n = byId.get(id);
    return n ? `${n.title} [${id}]` : id;
  };
  const where = (x) => (x?.file ? `${x.file}${x.line ? `:${x.line}` : ''}` : null);
  const brief = (n) => ({
    id: n.id,
    kind: n.kind,
    title: n.title,
    ...(n.repo ? { repo: n.repo } : {}),
    ...(n.tech ? { tech: n.tech } : {}),
    path: ancestors(n).map((a) => a.title).join(' › ') || null,
    ...(n.description ? { description: n.description } : {}),
    children: n.children.length,
    ...(n.diff ? { diff: n.diff } : {}),
  });
  /** The relations that cross a box's border (in or out of its subtree). */
  const crossing = (id) => rels.filter((e) => inSubtree(id, e.source) !== inSubtree(id, e.target));
  const relLine = (id, e) => {
    const out = inSubtree(id, e.source);
    const other = out ? e.target : e.source;
    return { dir: out ? 'out' : 'in', other: label(other), kind: e.deploy ? `deploy ${e.deploy}` : e.kind, ...(e.title ? { title: e.title } : {}), ...(e.diff ? { diff: e.diff } : {}) };
  };
  /** The box a relation's far end belongs to, as a person names it: its repo's container, else the outermost box (not a group). */
  const counterpart = (id) => {
    let top = null;
    for (let n = byId.get(id); n && n.id !== '__root'; n = byId.get(n.parent)) {
      if (n.container) return n;
      if (n.kind !== 'group') top = n;
    }
    return top ?? byId.get(id);
  };
  /** Who a box talks to, one line per counterpart (most relations first): { id, title, kind, out, in, kinds, titles }. */
  function talksTo(id, limit = 20) {
    const by = new Map();
    for (const e of crossing(id)) {
      const out = inSubtree(id, e.source);
      const c = counterpart(out ? e.target : e.source);
      if (!c) continue;
      const x = by.get(c.id) ?? { id: c.id, title: c.title, kind: c.kind, out: 0, in: 0, kinds: new Set(), titles: [] };
      x[out ? 'out' : 'in'] += 1;
      x.kinds.add(e.deploy ? `deploy ${e.deploy}` : e.kind);
      if (e.title && x.titles.length < 3) x.titles.push(e.title);
      by.set(c.id, x);
    }
    return [...by.values()]
      .sort((a, b) => b.out + b.in - (a.out + a.in))
      .slice(0, limit)
      .map((x) => ({ ...x, kinds: [...x.kinds] }));
  }
  function describe(id, { limit = 40 } = {}) {
    const n = byId.get(id);
    if (!n || id === '__root') return null;
    const cross = crossing(id);
    return {
      ...brief(n),
      ...(n.code ? { code: n.code } : {}),
      ...(n.owner ? { owner: n.owner } : {}),
      ...(where(n) ? { stated: where(n) } : {}),
      ...(n.dfields?.length ? { changedFields: n.dfields } : {}),
      childList: n.children.slice(0, 60).map((c) => `${byId.get(c)?.title} [${c}] (${byId.get(c)?.kind})`),
      talksTo: talksTo(id),
      relations: cross.slice(0, limit).map((e) => relLine(id, e)),
      relationsTotal: cross.length,
      flows: flows.filter((f) => f.steps.some((s) => inSubtree(id, s.source) || inSubtree(id, s.target))).map((f) => ({ id: f.id, title: f.title })),
    };
  }
  function search(q, limit = 12) {
    const t = String(q ?? '').toLowerCase().trim();
    if (!t) return [];
    const score = (n) => {
      const title = String(n.title ?? '').toLowerCase();
      const id = n.id.toLowerCase();
      if (id === t || title === t) return 0;
      if (title.startsWith(t) || id.endsWith(`.${t}`)) return 1;
      if (title.includes(t) || id.includes(t)) return 2;
      if (String(n.description ?? '').toLowerCase().includes(t)) return 3;
      return 9;
    };
    const boxes = data.nodes
      .filter((n) => n.id !== '__root')
      .map((n) => [score(n), n])
      .filter(([s]) => s < 9)
      .sort((a, b) => a[0] - b[0] || a[1].id.length - b[1].id.length)
      .slice(0, limit)
      .map(([, n]) => brief(n));
    const fl = flows.filter((f) => `${f.id} ${f.title} ${f.description ?? ''}`.toLowerCase().includes(t)).slice(0, 6).map((f) => ({ flow: f.id, title: f.title, steps: f.steps.length }));
    return { boxes, flows: fl };
  }
  function flowOf(id) {
    const f = flows.find((x) => x.id === id);
    return (
      f && {
        id: f.id,
        title: f.title,
        ...(f.description ? { description: f.description } : {}),
        steps: f.steps.map((s) => ({ n: s.n, from: label(s.source), to: label(s.target), label: s.label, ...(s.reply ? { reply: true } : {}), ...(s.diff ? { diff: s.diff } : {}) })),
      }
    );
  }
  function listFlows(query) {
    const t = String(query ?? '').toLowerCase().trim();
    return flows.filter((f) => !t || `${f.id} ${f.title} ${f.description ?? ''}`.toLowerCase().includes(t)).map((f) => ({ id: f.id, title: f.title, steps: f.steps.length, ...(f.diff ? { diff: f.diff } : {}) }));
  }
  return { byId, label, brief, describe, search, flowOf, listFlows, flows, diff: data.diff ?? null, name: data.name ?? null, relLine, crossing, talksTo };
}

/**
 * What the person sees, from the state the page reports (`view`): perspective, selection (with its
 * relations), the flow step, what is on screen.
 */
export function viewSummary(index, view) {
  if (!view) return { connected: false, note: 'the map has not reported its state yet' };
  const sel = view.sel;
  const selected =
    sel?.type === 'node' && index.byId.has(sel.id)
      ? index.describe(sel.id, { limit: 15 })
      : sel?.type === 'bundle'
        ? { relations: (sel.edgeIds ?? []).slice(0, 15).map((id) => id) }
        : null;
  const f = view.persp === 'flows' && index.flows.find((x) => x.id === view.flowId);
  const step = f ? f.steps[view.step ?? 0] : null;
  return {
    perspective: view.persp ?? 'structure',
    zoom: view.k ?? null,
    drilledInto: view.drill ? index.label(view.drill) : null,
    selected,
    flow: f ? { id: f.id, title: f.title, step: (view.step ?? 0) + 1, of: f.steps.length, current: step && `${index.label(step.source)} → ${index.label(step.target)}: ${step.label}` } : null,
    onScreen: (view.onScreen ?? []).filter((id) => index.byId.has(id)).slice(0, 20).map(index.label),
    ...(index.diff ? { diff: { title: index.diff.title, counts: index.diff.counts } } : {}),
  };
}

/** The line ahead of each message: what is selected (with what it talks to) and what is on screen. */
export function contextLine(index, view) {
  if (!view) return '[map: the person has the map open]';
  const parts = [`perspective ${view.persp ?? 'structure'}`];
  const sel = view.sel;
  if (sel?.type === 'node' && index.byId.has(sel.id)) {
    const n = index.byId.get(sel.id);
    const b = index.brief(n);
    const peers = index.talksTo(sel.id, 15);
    const total = index.crossing(sel.id).length;
    parts.push(`selected ${b.kind} "${b.title}", id ${b.id}${b.path ? `, in ${b.path}` : ''}${b.description ? ` — ${b.description.slice(0, 200)}` : ''}`);
    if (peers.length) {
      const line = peers.map((x) => `${x.title} (id ${x.id}; ${[x.out ? `${x.out} out` : '', x.in ? `${x.in} in` : ''].filter(Boolean).join(', ')}; ${x.kinds.join('/')}${x.titles.length ? `: ${x.titles.join('; ')}` : ''})`);
      parts.push(`it talks to (${total} relations): ${line.join(' | ')}`);
    }
  } else if (sel?.type === 'bundle') parts.push(`selected ${sel.edgeIds?.length ?? 0} relation(s)`);
  else parts.push('nothing selected');
  const f = view.persp === 'flows' && index.flows.find((x) => x.id === view.flowId);
  if (f) {
    const st = f.steps[view.step ?? 0];
    parts.push(`use case "${f.title}" (id ${f.id}) at step ${(view.step ?? 0) + 1} of ${f.steps.length}${st ? ` (${index.label(st.source)} → ${index.label(st.target)}: ${st.label})` : ''}`);
  }
  if (view.drill && index.byId.has(view.drill)) parts.push(`zoomed into ${index.label(view.drill)}`);
  const seen = (view.onScreen ?? []).filter((id) => index.byId.has(id)).slice(0, 8);
  if (seen.length) parts.push(`on screen: ${seen.map((id) => index.byId.get(id).title).join(', ')}`);
  return `[map: ${parts.join(' · ')}]`;
}

/** What the agent is told about the map (after agent-talk's conversational preamble). */
export function mapInstructions({ name, diff = null }) {
  return `You are talking with the person about the architecture map of ${name || 'their system'}, open beside this panel. The map is a model of the system: boxes (services, components, stores, queues, external systems) inside repos and domains, the relations between them, and use cases (flows) told step by step.${diff ? ` It shows a diff: what ${diff.title ? `"${diff.title}"` : 'a set of PRs'} changes (added, changed, removed items).` : ''}

Point while you talk, so the map follows the conversation:
- Start speaking at once: your first sentence comes before any map move. Then move the map to what you named. After a move, never repeat or rephrase what you already said: end the turn, or add only something new.
- When you name a box, call show with its id (the most important one; at most two per answer). Pass a short note (a few words) to caption it.
- "Walk me through <a use case>": find it (list_flows with a word from it), call play_flow at step 1, and tell that step in one sentence. On "next" (or "go on", "and then"), play_flow the next step and tell it. Say when it is the last step.
- "Show me the data", "where does it run": set_perspective (data, entities, deploy); "the big picture": structure.
- The [map: …] line already has the selected box and who it talks to (with ids): answer from it, and call describe only for more. Find other ids with search; never invent one.
- Name the three or four main counterparts by name (not ids, not relation counts); offer the rest.
- Answer about the system as the model states it; when the model doesn't say, say so. You can't change the map's model or any code.`;
}

/**
 * The tools. `page.command(name, args)` runs a command in the person's viewer and resolves with
 * { ok, error?, view } (its new state); `page.view()` is the last state it reported.
 */
export function mapTools(index, page) {
  // The reminder rides on every move: a small model that spoke before the move tends to say it all again after it.
  const moved = (r) => ({
    ok: r.ok,
    ...(r.error ? { error: r.error } : {}),
    reminder: r.ok ? 'The map moved. If you already said your answer, end the turn now: no more text, and do not describe the move.' : undefined,
    nowShowing: r.view ? viewSummary(index, r.view) : null,
  });
  const noBox = (id) => {
    throw new Error(`no box with id ${id}; use search`);
  };
  return [
    {
      name: 'viewer_state',
      description: 'What the person sees on the map now: perspective, zoom, the selected box (with its relations and use cases), the use case and step on screen, the boxes on screen.',
      inputSchema: { type: 'object', properties: {} },
      run: async () => viewSummary(index, page.view()),
    },
    {
      name: 'describe',
      description: 'One box of the model by id: what it is, where it is stated, its children, its relations to the rest of the system, the use cases it takes part in.',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      run: async ({ id }) => index.describe(String(id ?? '')) ?? noBox(id),
    },
    {
      name: 'search',
      description: 'Find boxes (by name, id or description) and use cases (by title) in the model.',
      inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
      run: async ({ query }) => index.search(query),
    },
    {
      name: 'list_flows',
      description: 'The use cases (flows) in the model, filtered by a word when query is given; with id, one use case step by step.',
      inputSchema: { type: 'object', properties: { id: { type: 'string' }, query: { type: 'string' } } },
      run: async ({ id, query }) => (id ? (index.flowOf(String(id)) ?? `no use case ${id}; list_flows without id lists them`) : index.listFlows(query)),
    },
    {
      name: 'show',
      pointer: true,
      description: "Fly the person's map to a box: select it, open what hides it, zoom to it. note: a short caption shown on the map.",
      inputSchema: { type: 'object', properties: { id: { type: 'string' }, note: { type: 'string' } }, required: ['id'] },
      run: async ({ id, note }) => {
        if (!index.byId.has(String(id ?? ''))) noBox(id);
        return moved(await page.command('show', { id: String(id), note: note ? String(note).slice(0, 200) : null }));
      },
    },
    {
      name: 'play_flow',
      pointer: true,
      description: "Open a use case on the person's map at a step (1-based, default 1): the map flies to that step's two boxes. note: a short caption.",
      inputSchema: { type: 'object', properties: { id: { type: 'string' }, step: { type: 'number' }, note: { type: 'string' } }, required: ['id'] },
      run: async ({ id, step, note }) => {
        const f = index.flows.find((x) => x.id === id);
        if (!f) throw new Error(`no use case ${id}; use list_flows`);
        const i = Math.max(0, Math.min(f.steps.length - 1, Math.round(Number(step) || 1) - 1));
        const r = await page.command('flow', { id: f.id, step: i, note: note ? String(note).slice(0, 200) : null });
        const st = f.steps[i];
        return { ...moved(r), step: i + 1, of: f.steps.length, current: `${index.label(st.source)} → ${index.label(st.target)}: ${st.label}` };
      },
    },
    {
      name: 'set_perspective',
      pointer: true,
      description: "Switch the map's perspective: structure (how the system talks), data (stores and queues), entities (records and their links), flows (use cases), deploy (what runs each service).",
      inputSchema: { type: 'object', properties: { perspective: { type: 'string', enum: PERSPECTIVES } }, required: ['perspective'] },
      run: async ({ perspective }) => {
        if (!PERSPECTIVES.includes(perspective)) throw new Error(`perspective is one of ${PERSPECTIVES.join(', ')}`);
        return moved(await page.command('persp', { p: perspective }));
      },
    },
    {
      name: 'diff_changes',
      description: 'When the map shows a diff (what PRs change in the architecture): every change, with the PRs behind it.',
      inputSchema: { type: 'object', properties: {} },
      run: async () => (index.diff ? { title: index.diff.title, prs: index.diff.prs, counts: index.diff.counts, changes: (index.diff.changes ?? []).slice(0, 200) } : 'this map is not a diff'),
    },
  ];
}

// ---- conversations -------------------------------------------------------------------------------

export class TalkError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

/**
 * The conversations of this process.
 * @param o.load        async ({ archId, kind, prs }) → { name, data } (the map's canvas data)
 * @param o.bins        { claude, codex, pi } binary paths
 * @param o.createTalk  agent-talk's createTalk (tests pass a fake)
 */
export function createArchTalks({ load, bins = {}, createTalk = defaultCreateTalk, available = () => agentsAvailable({ bins }), maxSessions = 4, idleMs = 3 * 60 * 1000, now = () => Date.now(), log = () => {}, commandTimeoutMs = COMMAND_TIMEOUT_MS }) {
  const sessions = new Map();

  function agents() {
    const have = available();
    return Object.entries(AGENTS).map(([id, a]) => ({ id, label: a.label, available: !!have[id], model: a.model }));
  }

  const info = (s) => ({
    id: s.id,
    archId: s.archId,
    kind: s.kind,
    prs: s.prs,
    agent: s.agent,
    label: AGENTS[s.agent].label,
    model: s.talk.model,
    status: s.status,
    error: s.error,
    startedAt: s.startedAt,
    warmMs: s.warmMs,
    turns: s.turns,
    last: s.seq,
  });

  function push(s, ev) {
    s.seq += 1;
    s.events.push({ seq: s.seq, at: now(), ...ev });
    if (s.events.length > MAX_EVENTS) s.events.splice(0, s.events.length - MAX_EVENTS);
    const w = s.waiters.splice(0);
    for (const r of w) r();
  }

  function find(id) {
    const s = sessions.get(id);
    if (!s) throw new TalkError('no such conversation (it ended or the server restarted)', 404);
    return s;
  }

  function close(s, why = 'closed') {
    if (s.closed) return;
    s.closed = true;
    for (const p of s.commands.values()) p({ ok: false, error: 'the conversation ended' });
    s.commands.clear();
    s.talk.close();
    sessions.delete(s.id);
    s.status = 'closed';
    push(s, { type: 'status', status: 'closed', why });
    log(`[arch-talk] ${s.id} ${s.agent} closed (${why})`);
  }

  async function start({ archId, kind = 'map', prs = [], agent, model = null }) {
    if (!AGENTS[agent]) throw new TalkError('agent is claude, codex or pi');
    const have = available();
    if (!have[agent]) throw new TalkError(`${AGENTS[agent].label} is not installed on this host`, 409);
    if (model != null && !(typeof model === 'string' && /^[A-Za-z0-9._/:-]{1,80}$/.test(model))) throw new TalkError('bad model name');
    if (sessions.size >= maxSessions) throw new TalkError(`${maxSessions} conversations are open on this host: close one first`, 429);
    const { name, data } = await load({ archId, kind, prs });
    const index = mapIndex({ ...data, name: data.name ?? name });
    const id = `t-${crypto.randomBytes(6).toString('hex')}`;
    const s = { id, archId, kind, prs, agent, status: 'starting', error: null, startedAt: now(), warmMs: null, turns: [], seq: 0, events: [], waiters: [], commands: new Map(), cmdSeq: 0, view: null, lastSeen: now(), closed: false, talk: null };
    const page = {
      view: () => s.view,
      command: (cmd, args) =>
        new Promise((resolve) => {
          if (s.closed) return resolve({ ok: false, error: 'the conversation ended' });
          const cid = ++s.cmdSeq;
          const timer = setTimeout(() => {
            s.commands.delete(cid);
            resolve({ ok: false, error: 'the map did not answer (is it still open?)', view: s.view });
          }, commandTimeoutMs);
          s.commands.set(cid, (r) => {
            clearTimeout(timer);
            resolve(r);
          });
          push(s, { type: 'map', cmd: cid, name: cmd, args });
        }),
    };
    s.talk = createTalk({
      agent,
      model: model ?? undefined,
      bins,
      instructions: mapInstructions({ name: index.name ?? name, diff: index.diff }),
      tools: mapTools(index, page),
      onEvent: (ev) => {
        if (ev.type === 'status') {
          if (s.closed && ev.status !== 'closed') return;
          s.status = ev.status;
          s.error = ev.error ?? null;
          if (ev.status === 'error') log(`[arch-talk] ${id} ${agent}: ${ev.error}`);
        }
        if (ev.type === 'warm') {
          s.warmMs = ev.ms;
          log(`[arch-talk] ${id} ${agent} (${s.talk?.model ?? 'default model'}) warm in ${ev.ms} ms`);
        }
        if (ev.type === 'turn' && ev.phase === 'end') {
          s.turns.push(ev.ms);
          log(`[arch-talk] ${id} ${agent} turn ${ev.turn}: first word ${ev.ms.ttft ?? '-'} ms, first map move ${ev.ms.firstTool ?? '-'} ms, done ${ev.ms.total} ms${ev.error ? ` — ${ev.error}` : ''}`);
        }
        push(s, ev);
      },
    });
    s.index = index;
    s.contextOf = (view) => contextLine(index, view);
    sessions.set(id, s);
    log(`[arch-talk] ${id} ${agent} started on ${archId} (${kind})`);
    return info(s);
  }

  function send(id, { text, view }) {
    const s = find(id);
    const t = String(text ?? '').trim();
    if (!t) throw new TalkError('nothing to send');
    if (t.length > MAX_TEXT) throw new TalkError(`at most ${MAX_TEXT} characters`);
    if (view && typeof view === 'object') s.view = view;
    s.lastSeen = now();
    const message = `${s.contextOf(s.view)}\n${t}`;
    s.talk.send(message).catch(() => {});
    return { ok: true, context: s.contextOf(s.view) };
  }

  function setView(id, view) {
    const s = find(id);
    if (view && typeof view === 'object') s.view = view;
    s.lastSeen = now();
    return { ok: true };
  }

  function ack(id, { cmd, error = null, view = null }) {
    const s = find(id);
    if (view && typeof view === 'object') s.view = view;
    const r = s.commands.get(Number(cmd));
    s.commands.delete(Number(cmd));
    r?.({ ok: !error, ...(error ? { error: String(error).slice(0, 300) } : {}), view: s.view });
    return { ok: true };
  }

  /** Events after `after`; waits up to `waitMs` for one when there is none yet (long poll). */
  async function events(id, { after = 0, waitMs = 0 } = {}) {
    const s = find(id);
    s.lastSeen = now();
    const pick = () => s.events.filter((e) => e.seq > after);
    let out = pick();
    if (!out.length && waitMs > 0 && !s.closed) {
      await new Promise((resolve) => {
        const t = setTimeout(resolve, waitMs);
        s.waiters.push(() => {
          clearTimeout(t);
          // a short pause gathers the deltas that follow, so a fast stream is not one request per word
          setTimeout(resolve, 25);
        });
      });
      out = pick();
    }
    s.lastSeen = now();
    return { events: out, session: info(s) };
  }

  function interrupt(id) {
    find(id).talk.interrupt();
    return { ok: true };
  }

  const list = () => [...sessions.values()].map(info);

  // A conversation nobody polls (the tab closed) ends.
  const reaper = setInterval(() => {
    for (const s of sessions.values()) if (now() - s.lastSeen > idleMs) close(s, 'idle');
  }, 30 * 1000);
  reaper.unref?.();

  return {
    agents,
    start,
    send,
    view: setView,
    ack,
    events,
    interrupt,
    close: (id) => (close(find(id), 'closed by the person'), { ok: true }),
    list,
    closeAll: () => {
      for (const s of [...sessions.values()]) close(s, 'server stopping');
      clearInterval(reaper);
    },
  };
}
