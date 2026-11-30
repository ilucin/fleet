// The spec map's agent layer: what an agent adds to a session's spec map that the specs do not
// say — groups (bounded contexts), extra nodes (tables, services, external systems), labelled
// edges, notes on existing nodes and edges. Kept per reviewed session in Fleet's state, never in
// the reviewed repos, and merged over the deterministic graph (lib/spec-map.mjs) in the
// …/spec-map answer, every item with `source: "agent"` so a view draws it apart.
//
// Storage: `<state>/fleet/spec-maps/<session_id>.json` on the session's host (dir 0700, files
// 0600, atomic temp + rename, one write chain per session). `rev` counts the writes: it is part
// of the map's fingerprint, so a poller sees an annotation as a change.
//
// Writes are patches (`patch`): upsert items by their `id` (a slug the agent picks, unique per
// kind) and remove ids, as one `author` (a session id). An item belongs to its author: another
// author's upsert or remove is refused unless `force`. Items that point at nodes no longer in
// the map stay stored; the merge lists them under `annotations.dangling` instead of drawing them.
import { promises as fsp } from 'node:fs';
import path from 'node:path';

export const ANNOTATIONS_VERSION = 1;
/** A patch body at most (the route's read limit). */
// A patch can carry the whole layer (every limit below at its longest is ~3 MB), so the body
// limit sits above that: what limits a layer is LIMITS and the per-field lengths, not this.
export const MAX_PATCH_BYTES = 4 * 1024 * 1024;
/** Items per kind a session's layer holds at most. */
export const LIMITS = { groups: 100, nodes: 300, edges: 600, notes: 600 };
export const NODE_KINDS = ['service', 'table', 'external', 'queue', 'actor', 'ui', 'job', 'concept', 'other'];
const STATUSES = ['added', 'changed', 'removed', 'same'];
const KINDS = ['groups', 'nodes', 'edges', 'notes'];
/** How each kind's ids read in the merged map. */
export const PREFIX = { groups: 'g:', nodes: 'a:', edges: 'ae:', notes: 'n:' };
const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const AUTHOR_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const SESSION_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const HOST_RE = /^[A-Za-z0-9._-]{1,64}$/;
const TMUX_RE = /^[A-Za-z0-9._:-]{1,80}$/;
const REF_RE = /^(?:[mca]|ae|defines|refers|uses|imports|requires):[^\n]{1,400}$/;
const NODE_REF_RE = /^[mca]:[^\n]{1,300}$/;
const MAX = { name: 80, label: 60, text: 600, why: 400, kind: 40, repo: 200, members: 200 };

const FIELDS = {
  groups: ['id', 'label', 'kind', 'members', 'status', 'why'],
  nodes: ['id', 'kind', 'name', 'repo', 'text', 'status', 'why'],
  edges: ['id', 'from', 'to', 'label', 'status', 'why'],
  notes: ['id', 'on', 'text', 'why'],
};

export class AnnotationError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);

/** An empty layer. */
export const emptyLayer = (session) => ({ version: ANNOTATIONS_VERSION, session, rev: 0, updatedAt: null, enrich: null, groups: [], nodes: [], edges: [], notes: [] });

function text(where, v, max, { required = false } = {}) {
  if (v == null || v === '') {
    if (required) throw new AnnotationError(`${where} is required`);
    return null;
  }
  if (typeof v !== 'string') throw new AnnotationError(`${where} must be a string`);
  const t = v.replace(/\s+/g, ' ').trim();
  if (!t && required) throw new AnnotationError(`${where} is required`);
  if (t.length > max) throw new AnnotationError(`${where} is longer than ${max} characters`);
  return t || null;
}

function ref(where, v, re = REF_RE) {
  if (typeof v !== 'string' || !re.test(v)) throw new AnnotationError(`${where} must be an id from the map (${re === NODE_REF_RE ? 'm:…, c:… or a:<your node>' : 'a node id, a:…, ae:… or a spec edge id like uses:m:…>c:…'}), got ${JSON.stringify(v)?.slice(0, 80)}`);
  return v;
}

/** One item of a patch's `upsert` → its stored shape (without author / times), or an AnnotationError. */
export function validateItem(kind, raw, i) {
  const where = `upsert.${kind}[${i}]`;
  if (!isObj(raw)) throw new AnnotationError(`${where} must be an object`);
  const unknown = Object.keys(raw).filter((k) => !FIELDS[kind].includes(k));
  if (unknown.length) throw new AnnotationError(`${where}: unknown field ${unknown.map((k) => `"${k}"`).join(', ')} (allowed: ${FIELDS[kind].join(', ')})`);
  if (typeof raw.id !== 'string' || !SLUG_RE.test(raw.id)) throw new AnnotationError(`${where}.id must be a slug: 1-64 letters, digits, . _ - (starting with a letter or digit)`);
  const out = { id: raw.id };
  const status = raw.status == null ? null : raw.status;
  if (status != null && !STATUSES.includes(status)) throw new AnnotationError(`${where}.status must be one of ${STATUSES.join(', ')}`);
  if (kind === 'groups') {
    out.label = text(`${where}.label`, raw.label, MAX.label, { required: true });
    out.kind = text(`${where}.kind`, raw.kind, MAX.kind);
    if (!Array.isArray(raw.members) || !raw.members.length) throw new AnnotationError(`${where}.members must be a non-empty list of node ids`);
    if (raw.members.length > MAX.members) throw new AnnotationError(`${where}.members: at most ${MAX.members}`);
    out.members = [...new Set(raw.members.map((m, j) => ref(`${where}.members[${j}]`, m, NODE_REF_RE)))].sort(cmp);
  } else if (kind === 'nodes') {
    if (!NODE_KINDS.includes(raw.kind)) throw new AnnotationError(`${where}.kind must be one of ${NODE_KINDS.join(', ')}`);
    out.kind = raw.kind;
    out.name = text(`${where}.name`, raw.name, MAX.name, { required: true });
    out.repo = text(`${where}.repo`, raw.repo, MAX.repo);
    out.text = text(`${where}.text`, raw.text, MAX.text);
  } else if (kind === 'edges') {
    out.from = ref(`${where}.from`, raw.from, NODE_REF_RE);
    out.to = ref(`${where}.to`, raw.to, NODE_REF_RE);
    if (out.from === out.to) throw new AnnotationError(`${where}: from and to are the same node`);
    out.label = text(`${where}.label`, raw.label, MAX.label, { required: true });
  } else {
    out.on = ref(`${where}.on`, raw.on);
    out.text = text(`${where}.text`, raw.text, MAX.text, { required: true });
  }
  if (kind !== 'notes') out.status = status;
  out.why = text(`${where}.why`, raw.why, MAX.why);
  return out;
}

/**
 * A patch body → { author, force, replace, upsert: { kind: [item] }, remove: { kind: [id] } }.
 * Throws AnnotationError (400) with what is wrong.
 */
export function validatePatch(body) {
  if (!isObj(body)) throw new AnnotationError('the body must be a JSON object');
  const unknown = Object.keys(body).filter((k) => !['author', 'force', 'replace', 'upsert', 'remove'].includes(k));
  if (unknown.length) throw new AnnotationError(`unknown field ${unknown.map((k) => `"${k}"`).join(', ')} (allowed: author, upsert, remove, replace, force)`);
  if (typeof body.author !== 'string' || !AUTHOR_RE.test(body.author)) throw new AnnotationError('author must be your session id (1-128 letters, digits, . _ : -)');
  for (const k of ['force', 'replace']) if (body[k] != null && typeof body[k] !== 'boolean') throw new AnnotationError(`${k} must be true or false`);
  const upsert = {};
  const remove = {};
  for (const [name, part] of [
    ['upsert', body.upsert],
    ['remove', body.remove],
  ]) {
    if (part == null) continue;
    if (!isObj(part)) throw new AnnotationError(`${name} must be an object of ${KINDS.join(', ')}`);
    const bad = Object.keys(part).filter((k) => !KINDS.includes(k));
    if (bad.length) throw new AnnotationError(`${name}: unknown kind ${bad.map((k) => `"${k}"`).join(', ')} (allowed: ${KINDS.join(', ')})`);
    for (const kind of KINDS) {
      const list = part[kind];
      if (list == null) continue;
      if (!Array.isArray(list)) throw new AnnotationError(`${name}.${kind} must be a list`);
      if (list.length > LIMITS[kind]) throw new AnnotationError(`${name}.${kind}: at most ${LIMITS[kind]}`);
      if (name === 'upsert') {
        const items = list.map((it, i) => validateItem(kind, it, i));
        const seen = new Set();
        for (const it of items) {
          if (seen.has(it.id)) throw new AnnotationError(`upsert.${kind}: id "${it.id}" twice`);
          seen.add(it.id);
        }
        upsert[kind] = items;
      } else {
        remove[kind] = list.map((id, i) => {
          // Merged ids (`a:x`) are accepted too: an agent copies them from the map.
          const slug = typeof id === 'string' && id.startsWith(PREFIX[kind]) ? id.slice(PREFIX[kind].length) : id;
          if (typeof slug !== 'string' || !SLUG_RE.test(slug)) throw new AnnotationError(`remove.${kind}[${i}] must be an id`);
          return slug;
        });
      }
    }
  }
  if (!Object.keys(upsert).length && !Object.keys(remove).length && !body.replace) throw new AnnotationError('nothing to do: give upsert and/or remove (or replace: true to clear your items)');
  return { author: body.author, force: body.force === true, replace: body.replace === true, upsert, remove };
}

/**
 * Apply a validated patch to a layer (pure) → { layer, changed }. `replace` drops the author's
 * items first; another author's item is a 409 unless `force`.
 */
export function applyPatch(layer, patch, now) {
  const next = { ...layer };
  let changed = 0;
  for (const kind of KINDS) {
    let list = (layer[kind] ?? []).slice();
    const owned = (it, verb) => {
      if (it.author !== patch.author && !patch.force) throw new AnnotationError(`${kind} "${it.id}" belongs to ${it.author}: ${verb} it with force: true only when you mean to take it over`, 409);
    };
    if (patch.replace) {
      const before = list.length;
      list = list.filter((it) => it.author !== patch.author);
      changed += before - list.length;
    }
    for (const id of patch.remove[kind] ?? []) {
      const at = list.findIndex((it) => it.id === id);
      if (at < 0) continue;
      owned(list[at], 'remove');
      list.splice(at, 1);
      changed++;
    }
    for (const item of patch.upsert[kind] ?? []) {
      const at = list.findIndex((it) => it.id === item.id);
      const old = at >= 0 ? list[at] : null;
      if (old) owned(old, 'change');
      const stored = { ...item, author: patch.author, source: 'agent', createdAt: old?.createdAt ?? now, updatedAt: now };
      if (old) list[at] = stored;
      else list.push(stored);
      changed++;
    }
    if (list.length > LIMITS[kind]) throw new AnnotationError(`${kind}: the layer holds at most ${LIMITS[kind]} (it would have ${list.length})`, 413);
    next[kind] = list.sort((a, b) => cmp(a.id, b.id));
  }
  return { layer: next, changed };
}

/** The enrich session a PUT …/spec-map/enrich records → its stored shape. */
export function validateEnrich(body, now) {
  if (!isObj(body)) throw new AnnotationError('the body must be a JSON object');
  const host = typeof body.host === 'string' ? body.host.trim() : '';
  if (!HOST_RE.test(host)) throw new AnnotationError('host must be a host name');
  const session = body.session == null || body.session === '' ? null : body.session;
  if (session != null && (typeof session !== 'string' || !SESSION_ID_RE.test(session))) throw new AnnotationError('session must be a session id');
  const tmuxSession = body.tmuxSession == null || body.tmuxSession === '' ? null : body.tmuxSession;
  if (tmuxSession != null && (typeof tmuxSession !== 'string' || !TMUX_RE.test(tmuxSession))) throw new AnnotationError('tmuxSession must be a tmux session name');
  if (!session && !tmuxSession) throw new AnnotationError('give session and/or tmuxSession');
  return { host, session, tmuxSession, startedAt: Number.isFinite(body.startedAt) ? body.startedAt : now };
}

/**
 * The store. `dir`: where the per-session files go.
 * → { read(sid), patch(sid, body), setEnrich(sid, body) }
 */
export function createSpecMapAnnotations({ dir, now = () => Date.now() }) {
  const locks = new Map();
  let seq = 0;
  const fileOf = (sid) => {
    if (typeof sid !== 'string' || !SESSION_ID_RE.test(sid)) throw new AnnotationError('invalid session id');
    return path.join(dir, `${sid}.json`);
  };

  async function read(sid) {
    try {
      const data = JSON.parse(await fsp.readFile(fileOf(sid), 'utf8'));
      if (!isObj(data)) throw new SyntaxError('not an object');
      const layer = emptyLayer(sid);
      if (Number.isInteger(data.rev)) layer.rev = data.rev;
      if (Number.isFinite(data.updatedAt)) layer.updatedAt = data.updatedAt;
      if (isObj(data.enrich)) layer.enrich = data.enrich;
      for (const k of KINDS) if (Array.isArray(data[k])) layer[k] = data[k].filter(isObj);
      return layer;
    } catch (err) {
      if (err?.code === 'ENOENT') return emptyLayer(sid);
      // A broken file (a bad hand edit, a full disk) must not take the map down: an empty layer
      // that says so; the next write moves the file aside (…json.corrupt-<ms>) and starts anew.
      if (err instanceof SyntaxError) {
        const st = await fsp.stat(fileOf(sid)).catch(() => null);
        return { ...emptyLayer(sid), corrupt: { error: `the annotations file is not valid JSON (${String(err.message).slice(0, 160)})`, mtime: st ? Math.round(st.mtimeMs) : null } };
      }
      throw err;
    }
  }

  async function write(sid, layer, corrupt = null) {
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    const file = fileOf(sid);
    if (corrupt) await fsp.rename(file, `${file}.corrupt-${now()}`).catch(() => {});
    const tmp = `${file}.${process.pid}.${++seq}.tmp`;
    await fsp.writeFile(tmp, `${JSON.stringify(layer, null, 2)}\n`, { mode: 0o600 });
    await fsp.rename(tmp, file);
  }

  function locked(sid, fn) {
    const prev = locks.get(sid) ?? Promise.resolve();
    const run = prev.then(async () => {
      const layer = await read(sid);
      const { corrupt, ...clean } = layer;
      const r = fn(clean);
      if (r.write) await write(sid, r.layer, corrupt);
      return r.write || !corrupt ? r.layer : layer;
    });
    const tail = run.catch(() => {});
    locks.set(sid, tail);
    tail.then(() => {
      if (locks.get(sid) === tail) locks.delete(sid);
    });
    return run;
  }

  /** Apply a patch body (validated here) → { layer, changed }. */
  async function patch(sid, body) {
    const p = validatePatch(body);
    let changed = 0;
    const layer = await locked(sid, (layer) => {
      const t = now();
      const r = applyPatch(layer, p, t);
      changed = r.changed;
      if (!r.changed) return { layer, write: false };
      return { layer: { ...r.layer, rev: layer.rev + 1, updatedAt: t }, write: true };
    });
    return { layer, changed };
  }

  /** Remember the enrich session of this review (the Map's Enrich button). */
  async function setEnrich(sid, body) {
    const t = now();
    const enrich = validateEnrich(body, t);
    return locked(sid, (layer) => ({ layer: { ...layer, enrich, rev: layer.rev + 1, updatedAt: t }, write: true }));
  }

  return { read, patch, setEnrich };
}

/**
 * The deterministic map with a layer merged over it (pure; neither input is changed): agent
 * nodes and edges join `nodes` / `edges` (`source: "agent"`, `at: null`), notes attach to their
 * node or edge (`notes`), groups come as `groups`, and `annotations` says what the layer holds —
 * items pointing at ids the map does not have are listed in `annotations.dangling`, not drawn.
 */
export function mergeAnnotations(map, layer) {
  const L = layer ?? emptyLayer(null);
  const specNodes = map.nodes ?? [];
  const specEdges = map.edges ?? [];
  const repoIds = new Set((map.repos ?? []).map((r) => r.id));
  const nodeIds = new Set(specNodes.map((n) => n.id));
  const agentNodes = (L.nodes ?? []).map((n) => {
    const out = { id: `${PREFIX.nodes}${n.id}`, kind: n.kind, repo: n.repo && repoIds.has(n.repo) ? n.repo : null, name: n.name, status: n.status ?? 'same', source: 'agent', at: null, text: n.text ?? '', author: n.author, updatedAt: n.updatedAt };
    if (n.why) out.why = n.why;
    if (n.repo && !repoIds.has(n.repo)) out.repoGiven = n.repo;
    return out;
  });
  for (const n of agentNodes) nodeIds.add(n.id);
  const dangling = [];
  const repoOf = new Map([...specNodes, ...agentNodes].map((n) => [n.id, n.repo]));
  const agentEdges = [];
  for (const e of L.edges ?? []) {
    const missing = [e.from, e.to].filter((id) => !nodeIds.has(id));
    const id = `${PREFIX.edges}${e.id}`;
    if (missing.length) {
      dangling.push({ type: 'edge', id, missing, author: e.author, label: e.label });
      continue;
    }
    const out = { id, kind: 'agent', from: e.from, to: e.to, status: e.status ?? 'same', source: 'agent', crossRepo: repoOf.get(e.from) != null && repoOf.get(e.to) != null && repoOf.get(e.from) !== repoOf.get(e.to), at: null, label: e.label, author: e.author, updatedAt: e.updatedAt };
    if (e.why) out.why = e.why;
    agentEdges.push(out);
  }
  const edgeIds = new Set([...specEdges.map((e) => e.id), ...agentEdges.map((e) => e.id)]);
  const notesOn = new Map();
  for (const n of L.notes ?? []) {
    const id = `${PREFIX.notes}${n.id}`;
    if (!nodeIds.has(n.on) && !edgeIds.has(n.on)) {
      dangling.push({ type: 'note', id, missing: [n.on], author: n.author, text: n.text });
      continue;
    }
    const note = { id, text: n.text, author: n.author, updatedAt: n.updatedAt };
    if (n.why) note.why = n.why;
    notesOn.set(n.on, [...(notesOn.get(n.on) ?? []), note]);
  }
  const withNotes = (it) => (notesOn.has(it.id) ? { ...it, notes: notesOn.get(it.id).sort((a, b) => cmp(a.id, b.id)) } : it);
  const groups = [];
  for (const g of L.groups ?? []) {
    const id = `${PREFIX.groups}${g.id}`;
    const members = (g.members ?? []).filter((m) => nodeIds.has(m));
    const missing = (g.members ?? []).filter((m) => !nodeIds.has(m));
    if (missing.length) dangling.push({ type: 'group', id, missing, author: g.author, label: g.label });
    if (!members.length) continue;
    const out = { id, label: g.label, kind: g.kind ?? null, members, missing, status: g.status ?? 'same', source: 'agent', author: g.author, updatedAt: g.updatedAt };
    if (g.why) out.why = g.why;
    groups.push(out);
  }
  const counts = Object.fromEntries(KINDS.map((k) => [k, (L[k] ?? []).length]));
  const authors = [...new Set(KINDS.flatMap((k) => (L[k] ?? []).map((it) => it.author)).filter(Boolean))].sort(cmp);
  return {
    ...map,
    nodes: [...specNodes, ...agentNodes].map(withNotes).sort((a, b) => cmp(a.id, b.id)),
    edges: [...specEdges, ...agentEdges].map(withNotes).sort((a, b) => cmp(a.id, b.id)),
    groups: groups.sort((a, b) => cmp(a.id, b.id)),
    annotations: { version: ANNOTATIONS_VERSION, rev: L.rev ?? 0, updatedAt: L.updatedAt ?? null, enrich: L.enrich ?? null, counts, authors, dangling: dangling.sort((a, b) => cmp(a.id, b.id)), ...(L.corrupt ? { corrupt: L.corrupt } : {}) },
  };
}
