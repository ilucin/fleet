// The architecture viewer as a module: the architecture model (docs/architecture-model.md) -> the data the canvas
// draws (one containment tree with each box's level, every relation and entity link, contract URLs), and the page
// that draws it (template.html with the data and layout.js inlined).
//
// Dependency-free (node: built-ins only), so Fleet's web server imports it as is. elkjs is needed only to lay out
// the first view ahead of time (`seedFirstView`, given an ELK instance); without a seed the page lays it out itself.
import fs from 'node:fs';
import {FONT, defaultOpen, layoutState, levels, liftEdges, planeView, visible} from './layout.js';

export const VIEWER_VERSION = 1;

export function canvasData(model) {
  const nodes = new Map();
  const add = (n) => (nodes.set(n.id, {children: [], ...n}), nodes.get(n.id));
  const root = add({id: '__root', kind: 'root', title: 'root', parent: null});
  // a diff model (compiler/diff.mjs unionModel) marks changed items; carried through as is
  const dx = (x) => (x.diff ? {diff: x.diff, dfields: x.dfields ?? [], dbase: x.dbase ?? null} : {});
  // planes (optional): a model split into planes (product and development, say) marks each box and relation with one
  const pl = (x) => (model.planes && x.plane ? {plane: x.plane} : {});
  for (const g of model.groups) add({id: g.id, kind: 'group', title: g.title, description: g.description ?? '', file: g.file, line: g.line, _parent: g.parent, ...pl(g), ...dx(g)});
  for (const e of model.elements)
    add({
      id: e.id, kind: e.kind, title: e.title, description: e.description ?? '', repo: e.repo ?? e.repoOf ?? null, tech: e.tech ?? null,
      code: e.code ?? null, evidence: e.evidence ?? null, owner: e.owner ?? null, deploy: e.deploy ?? null, ...(e.repo && e.scope === 'central' ? {container: true} : {}), file: e.file, line: e.line, _parent: e.group ?? e.parent, ...pl(e), ...dx(e),
    });
  for (const en of model.entities)
    add({
      id: en.id, kind: 'entity', title: en.title ?? en.id.replace(/([a-z])([A-Z])/g, '$1 $2'), description: en.description, table: en.table ?? null, code: en.code ?? null,
      owner: en.owner ?? null, file: en.file, line: en.line, _parent: en.store, ...pl(en), ...dx(en),
    });
  for (const n of nodes.values()) {
    if (n === root) continue;
    n.parent = n._parent ?? root.id;
    delete n._parent;
    nodes.get(n.parent).children.push(n.id);
  }
  groupEntities(nodes);
  levels(nodes);
  if (model.planes) {
    // a box the model gives no plane (a synthetic group of entities) is in its parent's
    const down = (n, p) => { n.plane ??= p; for (const c of n.children) down(nodes.get(c), n.plane); };
    for (const c of root.children) down(nodes.get(c), model.planes[0].id);
  }

  // ---- edges ------------------------------------------------------------------------------------
  const edges = [];
  model.relations.forEach((r, i) =>
    edges.push({
      id: `r${i}`, layer: 'rel', source: r.source, target: r.target, kind: r.kind, title: r.title, via: r.via ?? null,
      contract: r.contract ?? null, evidence: r.evidence ?? null, tags: r.tags ?? [], deploy: r.deploy ?? null, file: r.file, line: r.line, ...pl(r), ...(r.cross ? {cross: true} : {}), ...dx(r),
    }),
  );
  for (const en of model.entities)
    en.links.forEach((l, i) => {
      // an entity link is new when its entity is, or when the entity's links changed and base did not have it
      const lf = en.dfields?.find((f) => f.field === 'links');
      const added = en.diff === 'added' || (lf && !lf.from.split(', ').includes(`${l.type} ${l.target}`));
      const removed = en.diff === 'removed';
      const [sp, tp] = [nodes.get(en.id)?.plane, nodes.get(l.target)?.plane];
      edges.push({
        id: `l_${en.id}_${i}`, layer: 'entity', source: en.id, target: l.target, kind: l.type, title: `${en.id} ${l.type} ${l.target}`, file: l.file, line: l.line,
        ...(sp ? {plane: sp, ...(tp && sp !== tp ? {cross: true} : {})} : {}),
        ...(added ? {diff: 'added', dfields: []} : removed ? {diff: 'removed', dfields: []} : {}),
      });
    });

  // ---- contracts -> URLs: the model's own `url`, else the repo's `url` + `/blob/<branch>/<path>` (GitHub's shape)
  const repoUrl = new Map((model.repos ?? []).map((r) => [r.name, r.url ?? (r.remote ? `https://github.com/${r.remote}` : null)]));
  const contracts = {};
  for (const [ref, c] of Object.entries(model.contracts ?? {})) {
    const base = c && repoUrl.get(c.repo);
    contracts[ref] = c ? (c.url ?? (base && c.path ? `${base}/blob/${c.branch ?? 'HEAD'}/${c.path}` : null)) : null;
  }

  const byId = nodes;
  return {
    version: VIEWER_VERSION,
    name: model.name ?? null,
    source: model.source ?? null,
    font: FONT,
    nodes: [...byId.values()],
    seed: null,
    edges,
    flows: model.flows ?? [],
    contracts,
    sourceFiles: model.files ?? [],
    size: null,
    unrouted: [],
    unresolved: Object.entries(contracts).filter(([, v]) => !v).map(([k]) => k),
    ...(model.planes && !model.diff ? {planes: model.planes, seeds: {}} : {}),
    ...(model.diff ? {diff: model.diff} : {}),
  };
}

/**
 * Lays out the first view ahead of time so the page draws at once (else the page lays it out when elkjs arrives).
 * `elk`: an ELK instance (`new (await import('elkjs/lib/elk.bundled.js')).default()`). Mutates and returns `data`.
 */
export async function seedFirstView(data, elk) {
  // a model in planes: each plane's first view (the page opens on one plane at a time; see planeView)
  if (data.planes && !data.plane) {
    for (const p of data.planes) data.seeds[p.id] = (await seedFirstView(planeView(data, p.id), elk)).seed;
    return data;
  }
  const byId = new Map(data.nodes.map((n) => [n.id, n]));
  const textW = (s, f) => s.length * f * 0.6;
  const open = defaultOpen(byId, data.edges);
  const seed = await layoutState(elk, byId, data.edges, {open, drill: null}, textW);
  data.seed = seed;
  data.size = seed.size;
  // bundles of the first view that ELK gave no route (they draw straight)
  data.unrouted = liftEdges(byId, data.edges, visible(byId, data.edges, {open})).filter((p) => !seed.route[p.key] && !seed.dense.includes(p.box)).map((p) => p.key);
  return data;
}

// A store with many entities (the api's MySQL has hundreds) shows them in groups: by the domain of each entity's owner
// (the group its owning pack sits in), then, in a big domain, by the owning pack. The groups are made up here (no
// statement declares them; `synthetic`), closed until opened, and the entities' ids stay as they are.
const EGROUP_MIN = 24; // a store with more entities than this groups them
const ESUB_MIN = 60; // a domain with more entities than this groups them by owner too (owners with fewer than 3 share one group)
function groupEntities(nodes) {
  // the chain from id up to (not including) its repo's container
  const up = (id) => { const out = []; for (let x = nodes.get(id); x && x.id !== '__root' && !x.container; x = nodes.get(x.parent)) out.push(x); return out; };
  const regroup = (parent, kids, keyOf, idPrefix, sub) => {
    const by = new Map();
    const keys = new Map(kids.map((id) => [id, keyOf(nodes.get(id))]));
    if (sub) {
      const n = {};
      for (const [k] of keys.values()) n[k] = (n[k] ?? 0) + 1;
      for (const [id, [k]] of keys) if (n[k] < 3) keys.set(id, ['', 'Other packs', 'Entities of packs that own only one or two.']);
    }
    for (const id of kids) {
      const [key, title, description] = keys.get(id);
      if (!by.has(key)) by.set(key, {title, description, ids: []});
      by.get(key).ids.push(id);
    }
    if (by.size < 2) return;
    // the biggest first, "Other" last
    const order = [...by.entries()].sort((a, b) => (a[0] === '' ? 1 : 0) - (b[0] === '' ? 1 : 0) || b[1].ids.length - a[1].ids.length || a[1].title.localeCompare(b[1].title));
    parent.children = parent.children.filter((c) => !kids.includes(c));
    for (const [key, g] of order) {
      const id = `${idPrefix}~${key || 'other'}`;
      nodes.set(id, {id, kind: 'group', title: g.title, description: g.description, synthetic: sub ? 'owner' : 'domain', children: g.ids, parent: parent.id, file: parent.file, line: parent.line});
      for (const c of g.ids) nodes.get(c).parent = id;
      parent.children.push(id);
      if (!sub && g.ids.length > ESUB_MIN) regroup(nodes.get(id), g.ids, ownerOf, id, true);
    }
  };
  // the domain: the nearest group above the owner; else the owner's outermost element below its repo's container
  const domainOf = (en) => {
    const chain = en.owner ? up(en.owner) : [];
    const g = chain.find((x) => x.kind === 'group');
    if (g) return [g.id, g.title, `Entities whose owner sits in ${g.title}.`];
    const top = chain.filter((x) => x.kind !== 'group').pop();
    return top ? [top.id, top.title, `Entities owned by ${top.title}.`] : ['', 'Other', 'Entities without an owner.'];
  };
  const ownerOf = (en) => {
    const o = en.owner && nodes.get(en.owner);
    const top = o ? up(o.id).filter((x) => x.kind !== 'group').pop() : null; // the pack, not a module inside it
    return top ? [top.id, top.title, `Entities owned by ${top.title}.`] : ['', 'Other', 'Entities without an owner.'];
  };
  for (const store of [...nodes.values()]) {
    const ents = store.children.filter((c) => nodes.get(c).kind === 'entity');
    if (ents.length > EGROUP_MIN) regroup(store, ents, domainOf, store.id, false);
  }
}


const read = (f) => fs.readFileSync(new URL(f, import.meta.url), 'utf8');
// layout.js is inlined (its exports become plain declarations), so the page lays out with the same code.
const layoutSrc = () => read('./layout.js').replace(/^export /gm, '');
const escHtml = (s) => String(s).replace(/[<&>"]/g, (c) => ({'<': '&lt;', '&': '&amp;', '>': '&gt;', '"': '&quot;'})[c]);

/** Fills a template: the data (or null: the page fetches `data.json`) and whether it listens for live updates. */
export const render = (template, data, live) =>
  template
    .replace('/*__LAYOUT__*/', () => layoutSrc())
    .replace('/*__DATA__*/null', () => (data ? JSON.stringify(data).replace(/</g, '\\u003c') : 'null'))
    .replace('/*__LIVE__*/false', String(live));

/** The whole page, self-contained (opens from file:// too): `data` from canvasData, `title` for the tab. */
export function renderPage(data, {title = null, live = false} = {}) {
  const page = render(read('./template.html'), data, live);
  const t = title ?? (data?.diff ? `${data.diff.title} · architecture diff` : data?.name ? `${data.name} · architecture` : null);
  return t ? page.replace('<title>Architecture Map</title>', () => `<title>${escHtml(t)}</title>`) : page;
}

/** The model straight to the page: canvasData + renderPage, no seed (the page lays out the first view). */
export const modelToPage = (model, opts) => renderPage(canvasData(model), opts);
