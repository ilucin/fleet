// Expansion-state layout, shared by index.mjs (Node: the first view, laid out at build time) and template.html (the
// browser: every other state, laid out on demand with the same code; render() inlines this file).
//
// The model is never laid out as a whole. A state is a set of open boxes (and, in drill mode, the one box that fills the
// canvas). Only what that state shows is laid out: a closed box is a leaf of a fixed size for its level, whatever it
// holds, so api with 600 elements inside is as big as a service with 3 until it is opened. An open box is as big as
// what it shows. Edges are lifted to the boxes they are drawn between and merged, so ELK routes each bundle once.

// World font size by level (lvl 0: system and groups; 1: services, stores, externals; 2: what a service holds; 3+: deeper).
export const FONT = [18, 18, 15, 13, 12, 12];
// A closed box's size by level. Same level, same size.
const CLOSED = [[260, 110], [180, 64], [160, 54], [144, 46], [132, 42], [128, 40]];
const PAD_TOP = [42, 36, 30, 28, 26, 26];
const PAD_SIDE = [16, 12, 10, 8, 8, 8];
export const HEAD_FONT = 20; // world size of a group's or the system's title
const ASPECT = 1.6; // the shape a layout aims for: about a screen's
const SPACE = [[22, 40], [18, 32], [14, 26], [12, 22], [10, 20], [10, 20]]; // [node-node, between layers] inside an open box, by its level

const lv = (n) => Math.min(n.lvl, CLOSED.length - 1);
export const closedSize = (n) => ({w: CLOSED[lv(n)][0], h: CLOSED[lv(n)][1]});
export const padTop = (n) => PAD_TOP[lv(n)];
// A frame is a labelled region, open unless closed: a group, or a system that is not a repo's container (the landscape's
// system box). A system with a repo (an infra repo, a store of reports) is a container box like a service.
export const isSystem = (n) => n.kind === 'system' && !n.container;
export const isFrame = (n) => n.kind === 'group' || n.kind === 'root' || isSystem(n);

// The state's key: what it shows, nothing else (layouts are cached by it).
export const stateKey = (st) => `${st.drill ?? ''}#${[...st.open].sort().join(',')}`;

// The boxes a state shows. byId: id -> {id, parent, children, kind, lvl}. Returns {shown: Map id -> 'open'|'closed',
// ctx: Set of context ids (drill mode: the outside boxes the drilled box talks to), rep(id) -> the box an element is
// drawn as, or null when the state does not show it}.
export function visible(byId, edges, st) {
  const open = st.open instanceof Set ? st.open : new Set(st.open);
  const drill = st.drill && byId.get(st.drill) ? byId.get(st.drill) : null;
  const isOpen = (n) => n.children.length > 0 && (n.id === '__root' || n === drill || open.has(n.id) || (drill ? false : isSystem(n)));
  const shown = new Map();
  const walk = (n) => {
    const o = isOpen(n);
    shown.set(n.id, o ? 'open' : 'closed');
    if (o) for (const c of n.children) walk(byId.get(c));
  };
  const chain = (n) => { const out = []; for (let x = n; x; x = x.parent ? byId.get(x.parent) : null) out.unshift(x); return out; }; // root first
  if (drill) walk(drill);
  else for (const c of byId.get('__root').children) walk(byId.get(c));
  const inside = (n) => !drill || chain(n).includes(drill);
  const repIn = (n) => {
    for (const x of chain(n)) if (x.id !== '__root' && shown.get(x.id) === 'closed') return x.id;
    return shown.has(n.id) ? n.id : null;
  };
  // drill mode: an outside end shows as its shallowest box that does not hold the drilled one (groups skipped)
  const drillChain = drill ? new Set(chain(drill)) : null;
  const ctxOf = (n) => {
    const c = chain(n).filter((x) => x.id !== '__root' && !drillChain.has(x));
    return (c.find((x) => !isFrame(x)) ?? c[c.length - 1])?.id ?? null;
  };
  const ctx = new Set();
  if (drill)
    for (const e of edges) {
      const s = byId.get(e.source), t = byId.get(e.target);
      if (!s || !t) continue;
      const si = inside(s), ti = inside(t);
      if (si === ti) continue;
      const o = ctxOf(si ? t : s);
      if (o) ctx.add(o);
    }
  for (const id of ctx) shown.set(id, 'closed');
  const rep = (id) => {
    const n = byId.get(id);
    if (!n) return null;
    if (!drill || inside(n)) return repIn(n);
    for (const x of chain(n)) if (ctx.has(x.id)) return x.id;
    return null;
  };
  return {shown, ctx, rep, drill: drill?.id ?? null};
}

// Lifts edges to the boxes they are drawn between: one entry per unordered pair, and the pair of siblings (children of
// their lowest common open box) the bundle travels between. Siblings' pairs drive the layout of their container.
export function liftEdges(byId, edges, vis) {
  const up = (id) => { const out = []; for (let x = byId.get(id); x; x = x.parent ? byId.get(x.parent) : null) out.unshift(x.id); return out; };
  // the chain of shown boxes from the layout's root down to id
  const vchain = (id) => {
    if (!vis.drill) return up(id);
    if (vis.ctx.has(id)) return ['__root', id];
    const u = up(id);
    return ['__root', ...u.slice(u.indexOf(vis.drill))];
  };
  const pairs = new Map();
  for (const e of edges) {
    const a = vis.rep(e.source), b = vis.rep(e.target);
    if (!a || !b || a === b) continue;
    if (vis.ctx.has(a) && vis.ctx.has(b)) continue;
    const ua = vchain(a), ub = vchain(b);
    if (ua.includes(b) || ub.includes(a)) continue; // one holds the other
    let i = 0;
    while (ua[i] === ub[i]) i++;
    const key = a < b ? `${a}|${b}` : `${b}|${a}`;
    if (!pairs.has(key)) pairs.set(key, {key, from: a, to: b, n: 0, box: ua[i - 1], sa: ua[i], sb: ub[i]});
    pairs.get(key).n++;
  }
  return [...pairs.values()];
}

// Lays out one state with ELK, each open box on its own (bottom-up): its children and the bundles between them. A box
// whose children share no edge packs them into a block instead of a column. Bundles between boxes in different
// containers ride the route between their containers (a trunk) and branch off it inside, like a bundled cable.
// Returns {key, rect: {id: [x, y, w, h]}, open: [ids], ctx: [ids], route: {pairKey: {from, pts}}, size: [w, h], drill}:
// plain JSON, so the build can inline the first view.
export async function layoutState(elk, byId, edges, st, textW, memo = null) {
  const vis = visible(byId, edges, st);
  const pairs = liftEdges(byId, edges, vis);
  const sib = new Map(); // container -> Map(siblingPairKey -> {a, b})
  for (const p of pairs) {
    if (!sib.has(p.box)) sib.set(p.box, new Map());
    const k = p.sa < p.sb ? `${p.sa}|${p.sb}` : `${p.sb}|${p.sa}`;
    if (!sib.get(p.box).has(k)) sib.get(p.box).set(k, {id: `${p.box}::${k}`, a: p.sa, b: p.sb});
  }
  const containerEdges = (id) => [...(sib.get(id)?.values() ?? [])].map((e) => ({id: e.id, sources: [e.a], targets: [e.b]}));
  const opts = (l, kids, hasEdges, direction) => {
    const [nn, bl] = SPACE[l];
    return hasEdges
      ? {
          'elk.algorithm': 'layered', 'elk.direction': direction, 'elk.edgeRouting': 'ORTHOGONAL',
          'elk.layered.nodePlacement.strategy': 'NETWORK_SIMPLEX', 'elk.layered.considerModelOrder.strategy': 'NODES_AND_EDGES',
          // the same order whatever the sizes, and no packing of unconnected parts (it reorders them when one grows):
          // boxes keep their place when a sibling opens
          'elk.layered.crossingMinimization.forceNodeModelOrder': true, 'elk.separateConnectedComponents': false,
          'elk.spacing.nodeNode': nn, 'elk.layered.spacing.nodeNodeBetweenLayers': bl,
          'elk.spacing.edgeNode': Math.round(nn / 2), 'elk.spacing.edgeEdge': Math.max(6, Math.round(nn / 3)),
          'elk.layered.spacing.edgeNodeBetweenLayers': Math.round(nn / 2), 'elk.layered.spacing.edgeEdgeBetweenLayers': Math.max(5, Math.round(nn / 4)),
          'elk.spacing.componentComponent': nn * 1.5, 'elk.aspectRatio': ASPECT,
        }
      : {'elk.algorithm': 'rectpacking', 'elk.spacing.nodeNode': nn, 'elk.aspectRatio': kids > 3 ? ASPECT : 4};
  };
  // Bottom-up: a box's children are laid out first, so the box knows its size; then the box's own children are laid out
  // both ways (left to right, top to bottom) and the one closer to the screen's shape and smaller wins. Nested boxes so
  // alternate on their own and the whole stays compact at every depth.
  const local = new Map(); // id -> {w, h, kids: {id: [x, y]}, edges: {id: {from, pts}}} in the box's own coordinates
  const dense = [];
  // the direction each box was laid out in (kept across states: the page's memo holds it; the build seeds it)
  const dirs = memo ? (memo.dirs ??= new Map()) : new Map(Object.entries(st.dirs ?? {}));
  const layoutBox = async (id, kidIds, l, padT, padS, minW, minH, top) => {
    const sizes = [];
    for (const c of kidIds) sizes.push(await sizeOf(c));
    let es = containerEdges(id);
    // a box whose children are wired densely packs them in a block; its edges then show on demand (focus, hover)
    // instead of as a tangle, and the layout stays fast
    const key = memo && !top ? `${id}#${kidIds.map((c, i) => `${c}:${sizes[i].w}x${sizes[i].h}`).join(',')}#${es.map((e) => e.id).join(',')}` : null;
    if (key && memo.has(key)) { const m = memo.get(key); local.set(id, m); if (m.dense) dense.push(id); return {w: m.w, h: m.h}; }
    // (a box of entities always packs them: their links read better on focus than as a tree)
    const isDense = kidIds.length > 6 && (es.length > kidIds.length * 1.1 || kidIds.every((c) => byId.get(c)?.kind === 'entity'));
    if (isDense) { dense.push(id); es = []; }
    const children = kidIds.map((c, i) => ({id: c, width: sizes[i].w, height: sizes[i].h}));
    const kids = {};
    const edges = {};
    let w = 0, h = 0;
    const [nn] = SPACE[l];
    const gap = top ? 30 : nn;
    // shelves in model order, with as many per shelf as the children's closed sizes call for. Opening a child widens its
    // shelf and pushes the shelves below down; no child ever changes shelf, so the map keeps its shape when boxes open
    // and close (ELK's rectpacking and its packing of unconnected parts reflowed them). Returns the shelves' size.
    const shelves = (list, x0, y0) => {
      if (!list.length) return {w: 0, h: 0};
      const c0 = closedSize(byId.get(list[0].id) ?? {lvl: l + 1});
      const perRow = list.length <= 3 ? list.length : Math.max(1, Math.min(list.length, Math.round(Math.sqrt((list.length * ASPECT * (c0.h + gap)) / (c0.w + gap)))));
      let y = y0, maxX = x0;
      for (let i = 0; i < list.length; i += perRow) {
        let x = x0, rh = 0;
        for (const c of list.slice(i, i + perRow)) { kids[c.id] = [x, y]; x += c.width + gap; rh = Math.max(rh, c.height); }
        maxX = Math.max(maxX, x - gap);
        y += rh + gap;
      }
      return {w: maxX - x0, h: y - gap - y0};
    };
    const centre = (inner) => { const dx = (w - inner) / 2; if (dx > 0) for (const k of Object.keys(kids)) kids[k][0] += dx; };
    if (!es.length) {
      const sh = shelves(children, padS, padT);
      w = Math.max(sh.w + padS * 2, minW);
      h = Math.max(padT + sh.h + padS, minH);
      centre(sh.w + padS * 2);
    } else {
      // children no edge reaches sit on shelves below the wired ones (ELK would stack them in one long column, or pack
      // them anew whenever one grows)
      const wired = new Set(es.flatMap((e) => [...e.sources, ...e.targets]));
      const loose = children.filter((c) => !wired.has(c.id));
      const linked = children.filter((c) => wired.has(c.id));
      const pad = `[top=${padT},left=${padS},bottom=${padS},right=${padS}]`;
      // a box keeps the direction it was first laid out in, so opening a child never flips its siblings around
      const fixed = dirs.get(id);
      let best = null;
      for (const direction of fixed ? [fixed] : ['RIGHT', 'DOWN']) {
        const o = {...opts(l, kidIds.length, true, direction), 'elk.padding': pad};
        if (top) Object.assign(o, {'elk.spacing.nodeNode': 30, 'elk.layered.spacing.nodeNodeBetweenLayers': 56, 'elk.spacing.componentComponent': 40});
        const g = await elk.layout({id, layoutOptions: o, children: linked.map((c) => ({...c})), edges: es.map((e) => ({...e}))});
        // the loose ones' shelves, measured without placing them yet
        const lw = loose.length ? (shelves(loose, 0, 0), Math.max(...loose.map((c) => kids[c.id][0] + c.width))) : 0;
        const lh = loose.length ? Math.max(...loose.map((c) => kids[c.id][1] + c.height)) + gap : 0;
        const bw = Math.max(g.width, lw + padS * 2, minW), bh = Math.max(g.height + lh, minH);
        const score = bw * bh * (1 + Math.abs(Math.log(bw / bh / ASPECT)) * 1.2);
        if (!best || score < best.score - 1) best = {score, g, w: bw, h: bh, direction};
      }
      dirs.set(id, best.direction);
      const g = best.g;
      ({w, h} = best);
      const dx = (w - g.width) / 2; // a box wider than its contents (a long title) centres them
      for (const c of g.children) kids[c.id] = [c.x + dx, c.y];
      for (const e of g.edges ?? []) {
        const s = e.sections?.[0];
        if (s) edges[e.id] = {from: e.sources[0], pts: [s.startPoint, ...(s.bendPoints ?? []), s.endPoint].map((p) => [p.x + dx, p.y])};
      }
      if (loose.length) {
        const sh = shelves(loose, 0, 0);
        const ox = (w - sh.w) / 2, oy = g.height - padS + gap;
        for (const c of loose) kids[c.id] = [kids[c.id][0] + ox, kids[c.id][1] + oy];
      }
    }
    local.set(id, {w, h, kids, edges, dense: isDense});
    if (key) memo.set(key, local.get(id));
    return {w, h};
  };
  const sizeOf = async (id) => {
    const n = byId.get(id);
    if (vis.shown.get(id) === 'closed') return closedSize(n);
    const l = lv(n);
    const min = closedSize(n);
    const titleW = !textW ? 0 : isFrame(n) && !n.lvl ? textW(n.title.toUpperCase(), HEAD_FONT) * 1.1 + 50 : textW(n.title, FONT[l]) + 60;
    return layoutBox(id, n.children.filter((c) => vis.shown.has(c)), l, PAD_TOP[l], PAD_SIDE[l], Math.max(min.w, titleW), min.h, false);
  };
  const top = vis.drill ? [vis.drill, ...vis.ctx] : byId.get('__root').children.filter((c) => vis.shown.has(c));
  const size = await layoutBox('__root', top, 0, 40, 40, 0, 0, true);
  // absolute coordinates
  const rect = {};
  const trunk = {};
  const place = (id, x, y) => {
    const b = local.get(id);
    if (!b) return;
    for (const [c, [cx, cy]] of Object.entries(b.kids)) {
      const s = local.get(c) ?? closedSize(byId.get(c));
      rect[c] = [x + cx, y + cy, s.w, s.h].map((v) => Math.round(v * 10) / 10);
      place(c, x + cx, y + cy);
    }
    for (const [eid, e] of Object.entries(b.edges)) trunk[eid] = {from: e.from, pts: e.pts.map((p) => [p[0] + x, p[1] + y])};
  };
  place('__root', 0, 0);
  const laid = {width: size.w, height: size.h};
  // every bundle's route: the trunk between its siblings, with a branch from each end inside them
  const route = {};
  const r1 = (p) => [Math.round(p[0] * 10) / 10, Math.round(p[1] * 10) / 10];
  const ctr = (id) => { const r = rect[id]; return [r[0] + r[2] / 2, r[1] + r[3] / 2]; };
  const dir = (a, b) => { const dx = b[0] - a[0], dy = b[1] - a[1], l = Math.hypot(dx, dy) || 1; return [dx / l, dy / l]; };
  // from p (an end's centre) to s (where the trunk leaves the sibling that holds it); d points out of that sibling
  const branch = (p, s, d) => {
    const q = [s[0] - d[0] * 14, s[1] - d[1] * 14];
    return Math.abs(d[0]) >= Math.abs(d[1]) ? [p, [q[0], p[1]], q] : [p, [p[0], q[1]], q];
  };
  // does polyline b (from the centre of box `end` outwards) cross a closed box that is not `end` or one of its ancestors?
  const cards = Object.keys(rect).filter((id) => vis.shown.get(id) === 'closed');
  const cuts = (b, end) => {
    const holders = new Set();
    for (let x = byId.get(end); x; x = x.parent ? byId.get(x.parent) : null) holders.add(x.id);
    for (const id of cards) {
      if (holders.has(id)) continue;
      const [x, y, w, h] = rect[id];
      for (let i = 1; i < b.length; i++) {
        const [ax, ay] = b[i - 1], [bx, by] = b[i];
        if (Math.max(ax, bx) > x + 2 && Math.min(ax, bx) < x + w - 2 && Math.max(ay, by) > y + 2 && Math.min(ay, by) < y + h - 2) return true;
      }
    }
    return false;
  };
  for (const p of pairs) {
    const k = p.sa < p.sb ? `${p.sa}|${p.sb}` : `${p.sb}|${p.sa}`;
    const t = trunk[`${p.box}::${k}`];
    if (!t || !rect[p.from] || !rect[p.to] || t.pts.length < 2) continue;
    let pts = t.from === p.sa ? t.pts : t.pts.slice().reverse(); // oriented sa -> sb
    let crosses = false;
    if (p.from !== p.sa) { const b = branch(ctr(p.from), pts[0], dir(pts[0], pts[1])); crosses ||= cuts(b, p.from); pts = [...b, ...pts]; }
    if (p.to !== p.sb) { const n = pts.length; const b = branch(ctr(p.to), pts[n - 1], dir(pts[n - 1], pts[n - 2])); crosses ||= cuts(b, p.to); pts = [...pts, ...b.reverse()]; }
    // a branch that would cut through other boxes on its way out: the page draws a curve instead
    if (crosses) { route[p.key] = {from: p.from, curve: true}; continue; }
    route[p.key] = {from: p.from, pts: pts.map(r1), ...(p.from === p.sa && p.to === p.sb ? {} : {via: p.box})};
  }
  return {
    key: stateKey(st), drill: vis.drill, rect, route, size: [Math.round(laid.width), Math.round(laid.height)],
    open: [...vis.shown].filter(([, v]) => v === 'open').map(([k]) => k), ctx: [...vis.ctx], dense, dirs: Object.fromEntries(dirs),
  };
}

// The first view: the landscape's groups open, so every service-level box shows at the same size. Groups inside a box
// (the api's domains, the entity groups of a store) stay closed until opened. In a diff, also every box that holds a change.
// The first view opens the system and its groups, so every repo's container shows; a group that holds only external
// systems (the vendors around the system) stays closed: it is context, and open it would take half the canvas.
// The region of another plane (planeView) starts closed too: one box for where this plane meets the other.
export const opensFirst = (byId, n) => isFrame(n) && n.id !== '__root' && n.children.length > 0 && !n.lvl && n.synthetic !== 'plane' && !n.children.every((c) => byId.get(c).kind === 'external');
export function defaultOpen(byId, edges) {
  const open = new Set();
  for (const n of byId.values()) if (opensFirst(byId, n)) open.add(n.id);
  const touch = (id) => { for (let x = byId.get(byId.get(id)?.parent); x && x.id !== '__root'; x = byId.get(x.parent)) open.add(x.id); };
  for (const n of byId.values()) if (n.diff) touch(n.id);
  for (const e of edges) if (e.diff) { touch(e.source); touch(e.target); }
  return open;
}

// Level of a box: 0 for the system and groups, then 1 + the number of non-frame boxes above it.
// A group inside a repo (the api's domain groups of packs) is at the level of the boxes it groups.
export function levels(byId) {
  const lvl = (n) => {
    if (n.id === '__root') return 0;
    const above = [...ancestors(byId, n)].filter((a) => !isFrame(a)).length;
    return isFrame(n) ? (above ? above + 1 : 0) : above + 1;
  };
  for (const n of byId.values()) n.lvl = lvl(n);
}
function* ancestors(byId, n) { for (let x = byId.get(n.parent); x && x.id !== '__root'; x = byId.get(x.parent)) yield x; }

// One plane of a model split into planes (data.planes: [{id, title, description}], each box and relation with a `plane`;
// a relation whose ends are in different planes is `cross`): the boxes of that plane, its relations and its flows, and
// where it meets the others. A box of another plane shows only when a relation of this plane or a cross one (or a step
// of one of its flows) reaches it, with the boxes above it, and marked `away`; the other planes' top-level boxes sit in
// one region (`__away`, synthetic: 'plane'), closed at first. Returns data of the same shape, with `plane` set; data
// without planes comes back as is.
export function planeView(data, plane) {
  if (!data.planes?.length) return data;
  const first = data.planes[0].id;
  const planeOf = (x) => x.plane ?? first;
  const src = new Map(data.nodes.map((n) => [n.id, n]));
  const keep = new Set(['__root']);
  const add = (id) => { for (let x = src.get(id); x && !keep.has(x.id); x = src.get(x.parent)) keep.add(x.id); };
  for (const n of data.nodes) if (n.id !== '__root' && planeOf(n) === plane) add(n.id);
  const flows = data.flows.filter((f) => planeOf(f) === plane);
  for (const f of flows) for (const st of f.steps) { add(st.source); add(st.target); }
  const edges0 = data.edges.filter((e) => planeOf(e) === plane || e.cross);
  for (const e of edges0) { add(e.source); add(e.target); }
  const edges = edges0.filter((e) => keep.has(e.source) && keep.has(e.target));
  const byId = new Map();
  for (const n of data.nodes)
    if (keep.has(n.id)) byId.set(n.id, {...n, children: n.children.filter((c) => keep.has(c)), ...(n.id !== '__root' && planeOf(n) !== plane ? {away: planeOf(n)} : {})});
  const root = byId.get('__root');
  const awayTop = root.children.filter((c) => byId.get(c).away);
  if (awayTop.length) {
    const others = data.planes.filter((p) => p.id !== plane && awayTop.some((c) => byId.get(c).away === p.id));
    const title = others.map((p) => p.title).join(' and ');
    const here = data.planes.find((p) => p.id === plane)?.title ?? plane;
    byId.set('__away', {id: '__away', kind: 'group', synthetic: 'plane', away: others[0].id, title: `Where it meets ${title}`,
      description: `The parts of ${title} that ${here} talks to, or that talk to it. Open the ${title} map for the whole of it.`, parent: '__root', children: awayTop});
    for (const c of awayTop) byId.get(c).parent = '__away';
    root.children = [...root.children.filter((c) => !byId.get(c).away), '__away'];
  }
  levels(byId);
  const {seeds, ...rest} = data;
  return {...rest, nodes: [...byId.values()], edges, flows, plane, seed: seeds?.[plane] ?? null};
}
