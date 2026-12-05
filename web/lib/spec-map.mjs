// The spec map: every PlainLang (.plain) module of the reviewed checkouts as one graph of modules
// and concepts, at the base and at the head of the change, each node and edge marked with what
// the change did to it. Built deterministically from the files alone (no LLM): the same inputs
// give byte-identical JSON (ids sorted, keys in a fixed order).
//
// Nodes: `module` (a .plain file) and `concept` (a `:Name:` defined in a module's
// ***definitions***), one concept node per repo and name. Edges: `defines` (module → concept),
// `refers` (concept → concept its definition mentions), `uses` (module → concept its specs and
// requirements mention), `imports` / `requires` (module → module, from the frontmatter). A
// mention of a concept the repo does not define resolves to the repos that do (`crossRepo`).
// Every item carries `source: 'spec'`; a later layer (agent annotations) adds items with its own
// source, so the UI can tell them apart.

/** The contract's version: bump it on a breaking change of the JSON (plain/internal/core/spec-map.plain). */
export const SPEC_MAP_VERSION = 1;
/** Node and edge texts are cut at this many characters. */
export const MAX_TEXT = 600;

const BUILTIN = new Set(['UnitTests', 'ConformanceTests', 'AcceptanceTest', 'AcceptanceTests', 'Implementation']);
// Names may use any letters (Croatian specs: :Čvor:), digits and + . - _ after the first letter.
const MENTION_RE = /:(\p{L}[\p{L}\p{N}+.\-_]*):/gu;
const DEF_RE = /^:(\p{L}[\p{L}\p{N}+.\-_]*):\s*/u;
const SPEC_SECTION = 'functional specs';

const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const cut = (s) => (s.length > MAX_TEXT ? `${s.slice(0, MAX_TEXT - 1)}…` : s);
const listValue = (v) =>
  v
    .replace(/^\[|\]$/g, '')
    .split(',')
    .map((x) => x.trim().replace(/^["']|["']$/g, ''))
    .filter(Boolean);

/** The concept names a text mentions (code spans skipped), in order, each once. */
export function mentions(text) {
  const out = [];
  for (const m of text.replace(/`[^`]*`/g, ' ').matchAll(MENTION_RE)) if (!out.includes(m[1])) out.push(m[1]);
  return out;
}

/**
 * One module's text → { description, import: [{ name, line }], requires: [{ name, line }],
 * exported: [name], concepts: [{ name, line, text }], uses: [{ name, line, where }], specs: [id] } — `where`
 * is a functional spec's id (`#n` by position, or the module's own `> spec: §x`) or the section
 * name. A concept's `text` is its whole clause (sub-bullets and `>` notes joined).
 */
export function parseModule(text) {
  const lines = String(text).replace(/\r\n?/g, '\n').split('\n');
  const mod = { description: '', import: [], requires: [], exported: [], concepts: [], uses: [], specs: [] };
  let i = 0;
  if (lines[0]?.trim() === '---') {
    let key = null;
    const fm = {};
    for (i = 1; i < lines.length && lines[i].trim() !== '---'; i++) {
      const l = lines[i];
      const m = /^([\w-]+):\s*(.*)$/.exec(l);
      if (m) {
        key = m[1];
        const v = m[2].trim();
        fm[key] = { line: i + 1, items: v.startsWith('[') ? listValue(v).map((name) => ({ name, line: i + 1 })) : [], text: v.startsWith('[') || /^[>|]-?$/.test(v) ? '' : v.replace(/^["']|["']$/g, '') };
      } else if (key && /^\s+-\s+/.test(l)) {
        fm[key].items.push({ name: l.replace(/^\s+-\s+/, '').trim().replace(/^["']|["']$/g, ''), line: i + 1 });
      } else if (key && l.trim() && !fm[key].items.length) {
        fm[key].text = `${fm[key].text} ${l.trim()}`.trim();
      }
    }
    i++;
    mod.description = fm.description?.text ?? '';
    mod.import = fm.import?.items ?? [];
    mod.requires = fm.requires?.items ?? [];
    mod.exported = (fm.exported_concepts?.items ?? []).map((x) => x.name.replace(/^:|:$/g, ''));
  }
  const explicitIds = /^>\s?spec:\s*\S+\s*$/m.test(lines.slice(i).join('\n'));
  let section = null;
  let concept = null; // the definition being read
  let spec = null; // the functional spec's id
  let position = 0;
  const use = (t, line) => {
    const where = section === SPEC_SECTION ? spec : section;
    if (!where) return;
    for (const name of mentions(t)) if (!BUILTIN.has(name)) mod.uses.push({ name, line, where });
  };
  const add = (t, line) => {
    if (section === 'definitions') {
      if (concept) {
        concept.text = `${concept.text} ${t}`.trim();
        concept.refs.push({ text: t, line });
      }
    } else use(t, line);
  };
  for (; i < lines.length; i++) {
    const line = lines[i];
    const n = i + 1;
    const sec = /^\s*\*\*\*(.+?)\*\*\*\s*$/.exec(line);
    if (sec) {
      const name = sec[1].trim().toLowerCase();
      if (name !== 'acceptance tests') {
        section = name;
        spec = null;
        concept = null;
      }
      continue;
    }
    if (!section) continue;
    const q = /^\s*>\s?(.*)$/.exec(line);
    if (q) {
      const s = /^spec:\s*(\S+)\s*$/.exec(q[1]);
      if (s && section === SPEC_SECTION) {
        spec = s[1];
        mod.specs.push(spec);
      }
      else add(q[1].trim(), n);
      continue;
    }
    const b = /^(\s*)-\s+(.*)$/.exec(line);
    if (b && b[1].length === 0) {
      if (section === SPEC_SECTION && !explicitIds) {
        spec = `#${++position}`;
        mod.specs.push(spec);
      }
      if (section === 'definitions') {
        const d = DEF_RE.exec(b[2].trim());
        concept = d ? { name: d[1], line: n, text: b[2].trim(), refs: [{ text: b[2].trim().slice(d[0].length), line: n }] } : null;
        if (concept) mod.concepts.push(concept);
        continue;
      }
    }
    const t = (b ? b[2] : line).trim();
    if (t) add(t, n);
  }
  return mod;
}

/** A module's id within its repo: its path without `.plain`. */
const moduleName = (p) => p.replace(/\.plain$/i, '');

/** The module an `import` / `requires` entry names: the same path, else one ending in it (nearest to `from`). */
function resolveModule(name, from, byName) {
  const want = name.replace(/\.plain$/i, '').replace(/^\.?\//, '');
  if (byName.has(want)) return want;
  const dir = from.split('/').slice(0, -1);
  const shared = (p) => {
    const d = p.split('/');
    let k = 0;
    while (k < dir.length && d[k] === dir[k]) k++;
    return k;
  };
  const hits = [...byName.keys()].filter((p) => p.endsWith(`/${want}`)).sort((a, b) => shared(b) - shared(a) || cmp(a, b));
  return hits[0] ?? null;
}

const parseJson = (text) => {
  try {
    const v = JSON.parse(text);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
};
const dirOf = (p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
const joinPath = (...xs) => xs.filter(Boolean).join('/');

/**
 * The plain-tools providers convention of one repo side, from its `plain.config.json` and
 * `providers/providers.json` (`meta`: [{ path, text }]) → { root, self, selfPath, providers:
 * Map(name → { repo, path }) } or null when the repo does not use it. Under it an `import` /
 * `requires` names a module by its path under the plain root without `.plain`;
 * `providers/<name>/<module>` is another repo's external spec (`providers.json`: name → { repo:
 * "owner/name", path }), fetched into the git-ignored `<root>/providers/<name>/`; and
 * `providers/<self>/<module>` is this repo's own `<selfPath>/<module>` (default `<root>/external`).
 */
export function providersConvention(meta = []) {
  const byPath = new Map(meta.map((m) => [m.path, m.text]));
  const cfgPath = [...byPath.keys()].filter((p) => /(^|\/)plain\.config\.json$/.test(p)).sort((a, b) => a.split('/').length - b.split('/').length || cmp(a, b))[0];
  const provPath = cfgPath ? joinPath(dirOf(cfgPath), 'providers/providers.json') : [...byPath.keys()].filter((p) => /(^|\/)providers\/providers\.json$/.test(p)).sort(cmp)[0];
  if (!cfgPath && !provPath) return null;
  const root = cfgPath ? dirOf(cfgPath) : dirOf(dirOf(provPath));
  const cfg = cfgPath ? (parseJson(byPath.get(cfgPath)) ?? {}) : {};
  const list = provPath && byPath.has(provPath) ? (parseJson(byPath.get(provPath)) ?? {}) : {};
  const providers = new Map();
  for (const [name, v] of Object.entries(list)) {
    if (v && typeof v.repo === 'string' && /^[\w.-]+\/[\w.-]+$/.test(v.repo)) providers.set(name, { repo: v.repo, path: typeof v.path === 'string' ? v.path.replace(/^\/+|\/+$/g, '') : 'plain/external' });
  }
  const self = typeof cfg.self === 'string' && cfg.self ? cfg.self : null;
  const selfPath = typeof cfg.selfPath === 'string' ? cfg.selfPath.replace(/^\/+|\/+$/g, '') : joinPath(root, 'external');
  return { root, self, selfPath, providers };
}

/**
 * One side (base or head) of every repo → { nodes: Map(id → node), edges: Map(id → edge) }.
 * `repos`: [{ id, remote, files: [{ path, text }], meta: [{ path, text }] }].
 */
function buildSide(repos) {
  const nodes = new Map();
  const edges = new Map();
  const parsed = repos.map((r) => {
    const conv = providersConvention(r.meta);
    // A provider's fetched copy (`<root>/providers/<name>/…`) is another repo's spec, never this
    // repo's own module: kept apart, read only for what a reference to it shows.
    const copyDir = conv ? joinPath(conv.root, 'providers') + '/' : null;
    const own = copyDir ? r.files.filter((f) => !f.path.startsWith(copyDir)) : r.files;
    const copies = new Map(copyDir ? [...r.files, ...(r.copies ?? [])].filter((f) => f.path.startsWith(copyDir)).map((f) => [moduleName(f.path).slice(copyDir.length), f]) : []);
    const mods = own.map((f) => ({ path: f.path, name: moduleName(f.path), text: f.text, mod: parseModule(f.text) }));
    const byName = new Map(mods.map((m) => [m.name, m]));
    const defined = new Map(); // concept name → [module names], sorted
    for (const m of mods) for (const c of m.mod.concepts) defined.set(c.name, [...(defined.get(c.name) ?? []), m.name]);
    return { id: r.id, remote: (r.remote || '').toLowerCase(), conv, copies, mods, byName, defined };
  });
  const moduleId = (repo, name) => `m:${repo}:${name}`;
  const conceptId = (repo, name) => `c:${repo}:${name}`;
  /** The repos (and their concept ids) a mention from `repo` resolves to: its own, else every other that defines it. */
  const resolve = (repo, name) => {
    const own = parsed.find((p) => p.id === repo);
    if (own.defined.has(name)) return [{ id: conceptId(repo, name), crossRepo: false }];
    return parsed.filter((p) => p.id !== repo && p.defined.has(name)).map((p) => ({ id: conceptId(p.id, name), crossRepo: true }));
  };
  const edge = (kind, from, to, crossRepo, at, via = null) => {
    const id = `${kind}:${from}>${to}`;
    const e = edges.get(id);
    if (e) {
      if (via) for (const v of via) if (!e.via.includes(v)) e.via.push(v);
      return;
    }
    edges.set(id, { id, kind, from, to, crossRepo, at, via: via ? [...via] : null });
  };

  /**
   * A `providers/<name>/<module>` reference under the convention → { repo, module } (in the
   * review: this repo for `self`, or the provider's repo when it is reviewed too), { node } (a
   * provider outside the review), { broken } (an unknown provider, or a module the reviewed
   * provider lacks), or null (not a provider reference).
   */
  const viaProviders = (p, name) => {
    const mm = /^providers\/([^/]+)\/(.+?)(?:\.plain)?$/i.exec(name.replace(/^\.?\//, ''));
    if (!mm) return null;
    const [, prov, rest] = mm;
    if (prov === p.conv.self) {
      const mod = joinPath(p.conv.selfPath, rest);
      return p.byName.has(mod) ? { repo: p.id, module: mod } : { broken: true };
    }
    const spec = p.conv.providers.get(prov);
    if (!spec) return { broken: true };
    const want = spec.repo.toLowerCase();
    const other = parsed.find((o) => o.id !== p.id && (o.remote === want || o.id.toLowerCase() === want));
    if (other) {
      const mod = joinPath(spec.path, rest);
      return other.byName.has(mod) ? { repo: other.id, module: mod } : { broken: true };
    }
    const copy = p.copies.get(`${prov}/${rest}`);
    const id = `p:${spec.repo}:${joinPath(spec.path, rest)}`;
    return {
      node: {
        id,
        kind: 'module',
        repo: null,
        name: joinPath(spec.path, rest),
        at: null,
        text: copy ? cut(parseModule(copy.text).description) : '',
        body: copy ? copy.text.replace(/\s+/g, ' ').trim() : '',
        stats: null,
        exported: [],
        broken: [],
        provider: { name: prov, repo: spec.repo, fetched: !!copy },
      },
    };
  };

  /** An `import` / `requires` entry of module `from` in repo `p` → { id, cross, node? } (node: a provider outside the review) or {} (broken). */
  const resolveRef = (p, from, name) => {
    const via = p.conv ? viaProviders(p, name) : null;
    if (via?.node) return { id: via.node.id, cross: true, node: via.node };
    if (via?.module) return { id: moduleId(via.repo, via.module), cross: via.repo !== p.id };
    if (via?.broken) return {};
    // Under the convention a name is a path under the plain root; else (and as a fallback) the
    // module with that path, or the one whose path ends with it, here first, then in another repo.
    const bare = name.replace(/\.plain$/i, '').replace(/^\.?\//, '');
    if (p.conv && p.byName.has(joinPath(p.conv.root, bare))) return { id: moduleId(p.id, joinPath(p.conv.root, bare)), cross: false };
    const here = resolveModule(name, from, p.byName);
    if (here) return { id: moduleId(p.id, here), cross: false };
    for (const o of parsed) {
      if (o.id === p.id) continue;
      const t = resolveModule(name, from, o.byName);
      if (t) return { id: moduleId(o.id, t), cross: true };
    }
    return {};
  };

  for (const p of parsed) {
    for (const m of p.mods) {
      const mid = moduleId(p.id, m.name);
      nodes.set(mid, {
        id: mid,
        kind: 'module',
        repo: p.id,
        name: m.name,
        at: { path: m.path, line: 1 },
        text: cut(m.mod.description),
        body: m.text.replace(/\s+/g, ' ').trim(),
        stats: { concepts: m.mod.concepts.length, specs: m.mod.specs.length },
        exported: m.mod.exported.slice().sort(cmp),
        broken: [],
      });
      for (const c of m.mod.concepts) {
        const cid = conceptId(p.id, c.name);
        const first = p.defined.get(c.name).slice().sort(cmp)[0];
        if (first === m.name) {
          nodes.set(cid, {
            id: cid,
            kind: 'concept',
            repo: p.id,
            name: c.name,
            module: mid,
            at: { path: m.path, line: c.line },
            text: cut(c.text.replace(DEF_RE, '')),
            body: c.text,
            exported: m.mod.exported.includes(c.name),
          });
        }
        edge('defines', mid, cid, false, { path: m.path, line: c.line });
        for (const r of c.refs)
          for (const name of mentions(r.text)) {
            if (name === c.name || BUILTIN.has(name)) continue;
            for (const t of resolve(p.id, name)) edge('refers', cid, t.id, t.crossRepo, { path: m.path, line: r.line });
          }
      }
      for (const u of m.mod.uses) for (const t of resolve(p.id, u.name)) edge('uses', mid, t.id, t.crossRepo, { path: m.path, line: u.line }, [u.where]);
      for (const kind of ['import', 'requires']) {
        for (const it of m.mod[kind]) {
          const ek = kind === 'import' ? 'imports' : 'requires';
          const r = resolveRef(p, m.name, it.name);
          if (r.node && !nodes.has(r.node.id)) nodes.set(r.node.id, r.node);
          if (r.id) {
            if (r.id !== mid) edge(ek, mid, r.id, r.cross, { path: m.path, line: it.line });
          } else nodes.get(mid).broken.push({ kind: ek, name: it.name, line: it.line });
        }
      }
    }
  }
  /** How this side resolves an entry of module `from` (a name) of repo `repo` → a module id or null. */
  const resolveOn = (repo, from, name) => {
    const p = parsed.find((q) => q.id === repo);
    return p ? (resolveRef(p, from, name).id ?? null) : null;
  };
  return { nodes, edges, parsed, resolveOn };
}

const sameList = (a, b) => (a ?? []).length === (b ?? []).length && (a ?? []).every((x, i) => x === b[i]);

/**
 * The graph of every repo, base against head.
 *   repos  [{ id, label, remote, branch, base, tree, pr, plain: { base: [{ path, text }], head: […] },
 *          truncated } | { id, label, error | pending }] — in display order; `id` unique
 * → { version, repos: [{ id, label, remote, branch, base, pr, modules, concepts, truncated, error? }],
 *     nodes: [...], edges: [...], stats }
 */
export function buildSpecMap(repos) {
  const ok = repos.filter((r) => r.plain);
  const base = buildSide(ok.map((r) => ({ id: r.id, remote: r.remote, files: r.plain.base, meta: r.plain.baseMeta ?? [] })));
  const head = buildSide(ok.map((r) => ({ id: r.id, remote: r.remote, files: r.plain.head, meta: r.plain.headMeta ?? [], copies: r.plain.headCopies ?? [] })));

  const nodes = [];
  for (const id of [...new Set([...base.nodes.keys(), ...head.nodes.keys()])].sort(cmp)) {
    const b = base.nodes.get(id);
    const h = head.nodes.get(id);
    const n = h ?? b;
    // A provider module outside the review is context, not part of the change: its links carry what changed.
    const status = n.provider ? 'same' : !b ? 'added' : !h ? 'removed' : b.body === h.body ? 'same' : 'changed';
    const node = {
      id,
      kind: n.kind,
      repo: n.repo,
      name: n.name,
      status,
      source: 'spec',
      at: n.at ? { ...n.at, side: h ? 'head' : 'base' } : null,
      text: n.text,
    };
    if (status === 'changed' && b.text !== h.text) node.oldText = b.text;
    if (n.kind === 'concept') {
      node.module = n.module;
      node.exported = n.exported;
    } else if (n.provider) {
      // A module of a provider repo outside the review (plain-tools providers convention).
      node.provider = n.provider;
      node.exported = n.exported;
    } else {
      node.stats = n.stats;
      node.exported = n.exported;
      // Imports / requires the head names but no module has: a module the change removed (its
      // id, which the base still has) or one that never existed (target null).
      if (h?.broken.length)
        node.broken = h.broken.map((x) => {
          // What the base made of it: a module the change removed (else it never existed).
          const t = base.resolveOn(n.repo, n.name, x.name);
          const target = t && t.startsWith('m:') ? t : null;
          return { kind: x.kind, name: x.name, line: x.line, target };
        });
    }
    nodes.push(node);
  }
  const brokenEdges = new Set(nodes.flatMap((n) => (n.broken ?? []).filter((x) => x.target && x.target !== n.id).map((x) => `${x.kind}:${n.id}>${x.target}`)));
  const edges = [];
  for (const id of [...new Set([...base.edges.keys(), ...head.edges.keys()])].sort(cmp)) {
    const b = base.edges.get(id);
    const h = head.edges.get(id);
    const e = h ?? b;
    const via = e.via ? e.via.slice().sort(cmp) : null;
    const status = !b ? 'added' : !h ? 'removed' : e.via && !sameList(b.via.slice().sort(cmp), via) ? 'changed' : 'same';
    const edge = { id, kind: e.kind, from: e.from, to: e.to, status, source: 'spec', crossRepo: e.crossRepo, at: { ...e.at, side: h ? 'head' : 'base' } };
    if (via) edge.via = via;
    if (brokenEdges.has(id)) edge.broken = true;
    edges.push(edge);
  }
  const count = (kind) => nodes.filter((n) => n.kind === kind && !n.provider).length;
  return {
    version: SPEC_MAP_VERSION,
    repos: repos.map((r) => {
      const out = { id: r.id, label: r.label ?? r.id, remote: r.remote ?? null, branch: r.branch ?? null, base: r.base ?? null, pr: r.pr ?? null };
      if (r.error) return { ...out, error: r.error };
      if (r.pending) return { ...out, pending: true };
      const mine = nodes.filter((n) => n.repo === r.id);
      const res = { ...out, modules: mine.filter((n) => n.kind === 'module').length, concepts: mine.filter((n) => n.kind === 'concept').length, truncated: !!r.truncated };
      if (r.skipped?.length) res.skipped = r.skipped.slice(0, 50).map((x) => ({ path: x.path, bytes: x.bytes, reason: x.reason, side: x.side }));
      return res;
    }),
    nodes,
    edges,
    stats: {
      modules: count('module'),
      concepts: count('concept'),
      edges: edges.length,
      changed: nodes.filter((n) => n.status !== 'same').length + edges.filter((e) => e.status !== 'same').length,
      crossRepo: edges.filter((e) => e.crossRepo).length,
      providers: nodes.filter((n) => n.provider).length,
      broken: nodes.reduce((k, n) => k + (n.broken?.length ?? 0), 0),
    },
  };
}

/** Short, unique, stable repo ids for the graph: the GitHub `owner/name`, else the label (`#2` … on a clash). */
export function repoIds(entries) {
  const seen = new Map();
  return entries.map((e) => {
    const want = e.remote || e.label || 'repo';
    const k = seen.get(want) ?? 0;
    seen.set(want, k + 1);
    return k ? `${want}#${k + 1}` : want;
  });
}
