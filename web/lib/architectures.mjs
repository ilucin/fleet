// Architecture maps (plain/internal/core/architecture-maps.plain): the architectures configured on
// this host (`architectures` in its config), their builds, and the viewer page.
//
// An architecture names the repos it spans (checkouts on this host), an optional central folder,
// and two commands: `map` builds the current state, `diff` the change a set of PRs makes. Each
// command writes architecture model JSON (docs/architecture-model.md) to `{out}` (or stdout). Fleet
// knows nothing about how a model is made: any tool that emits the contract works.
//
// Builds run here, on the host that has the checkouts: one at a time per architecture (a tool may
// keep worktrees of its own), the result kept in memory and on disk
// (`<state>/fleet/architectures/<id>/<key>.json`), so a restart keeps the last map. A map older
// than MAP_MAX_AGE_MS is rebuilt in the background when asked for (the old one is served
// meanwhile); a diff is rebuilt when its PRs' heads (`rev`) moved.
//
// The config is read from the file on every call (like Settings → Start directories), so a save
// is live at once; writes go through the CLI (`fleet --local config set architectures <json>`).
// Editing the list is as powerful as spawning (it names commands this host runs).
import { execFile, spawn as spawnChild } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { canvasData, renderPage } from '../arch-viewer/index.mjs';
import { expandHome, fleetStateDir } from './config.mjs';

export const ARCH_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const PR_REF_RE = /^([A-Za-z0-9_.-]{1,100})\/([A-Za-z0-9_.-]{1,100})#(\d{1,9})$/;
export const ARCH_LIMITS = Object.freeze({ maxEntries: 20, maxName: 60, maxRepos: 60, maxPath: 1024, maxCommand: 4000, maxPrs: 12 });
const DEFAULT_TIMEOUT_MIN = 15;
const MAP_MAX_AGE_MS = 60 * 60 * 1000;
const LOG_TAIL = 8000;
const MODEL_LIMIT = 64 * 1024 * 1024;
const KEEP_RESULTS = 40; // per architecture, on disk
const REMOTE_TTL_MS = 5 * 60 * 1000;
const CONTROL_RE = /[\u0000-\u0008\u000b-\u001f\u007f]/;

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const httpError = (message, status) => Object.assign(new Error(message), { status });
const slug = (s) =>
  String(s ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);

/** `git@github.com:owner/name.git`, `https://github.com/owner/name(.git)` → `owner/name` (lower case); else null. */
export function remoteSlug(url) {
  const m = /github\.com[:/]+([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(String(url ?? '').trim());
  return m ? `${m[1]}/${m[2]}`.toLowerCase() : null;
}

/** A shell word: `'…'` with any `'` closed and escaped. */
export const shellQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

/** `owner/repo#n` (any case) → { owner, repo, number, ref (lower case), url }; null when it is not one. */
export function parsePrRef(s) {
  const m = PR_REF_RE.exec(String(s ?? '').trim());
  if (!m) return null;
  const [, owner, repo, n] = m;
  return { owner, repo, number: Number(n), ref: `${owner}/${repo}#${n}`.toLowerCase(), url: `https://github.com/${owner}/${repo}/pull/${n}` };
}

/**
 * The raw `architectures` list in its canonical shape:
 * `[{ id, name, repos: [{ path, remote? }], central, map, diff, timeoutMinutes? }]` — a repo may be a bare path;
 * a missing id is the name's slug; keys the editor does not know are kept.
 */
export function canonicalArchitectures(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const e of list) {
    if (!isObject(e)) continue;
    const name = typeof e.name === 'string' ? e.name.trim() : '';
    const id = typeof e.id === 'string' && e.id.trim() ? e.id.trim() : slug(name);
    const repos = (Array.isArray(e.repos) ? e.repos : [])
      .map((r) => (typeof r === 'string' ? { path: r.trim() } : isObject(r) && typeof r.path === 'string' ? { ...r, path: r.path.trim() } : null))
      .filter((r) => r && r.path);
    const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
    out.push({
      ...e,
      id,
      name: name || id,
      repos,
      central: str(e.central),
      map: str(e.map),
      diff: str(e.diff),
      ...(Number.isFinite(e.timeoutMinutes) ? { timeoutMinutes: e.timeoutMinutes } : {}),
    });
  }
  return out;
}

function checkPath(p) {
  if (p.length > ARCH_LIMITS.maxPath) return `longer than ${ARCH_LIMITS.maxPath} characters`;
  if (CONTROL_RE.test(p)) return 'contains a control character';
  if (!(p === '~' || p.startsWith('~/') || p.startsWith('/'))) return 'must be absolute or start with ~/';
  return null;
}

/** Validates a list for a save → { ok: true, list } | { ok: false, errors: [string] }. */
export function validateArchitectures(input) {
  if (!Array.isArray(input)) return { ok: false, errors: ['architectures must be a list'] };
  if (input.length > ARCH_LIMITS.maxEntries) return { ok: false, errors: [`at most ${ARCH_LIMITS.maxEntries} architectures`] };
  const list = canonicalArchitectures(input);
  if (list.length !== input.length) return { ok: false, errors: ['every architecture must be an object'] };
  const errors = [];
  const ids = new Set();
  list.forEach((a, i) => {
    const at = `#${i + 1} (${a.name || 'unnamed'})`;
    if (!ARCH_ID_RE.test(a.id)) errors.push(`${at}: id must be lower-case letters, digits and dashes (≤ 40)`);
    else if (ids.has(a.id)) errors.push(`${at}: id "${a.id}" is used twice`);
    ids.add(a.id);
    if (!a.name || a.name.length > ARCH_LIMITS.maxName || CONTROL_RE.test(a.name)) errors.push(`${at}: a name of 1–${ARCH_LIMITS.maxName} characters`);
    if (a.repos.length > ARCH_LIMITS.maxRepos) errors.push(`${at}: at most ${ARCH_LIMITS.maxRepos} repos`);
    for (const r of a.repos) {
      const bad = checkPath(r.path);
      if (bad) errors.push(`${at}: repo ${r.path} ${bad}`);
      if (r.remote != null && !(typeof r.remote === 'string' && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(r.remote))) errors.push(`${at}: repo ${r.path}: remote must be owner/name`);
    }
    if (a.central) {
      const bad = checkPath(a.central);
      if (bad) errors.push(`${at}: central folder ${bad}`);
    }
    if (!a.map && !a.diff) errors.push(`${at}: give a map command, a diff command, or both`);
    for (const k of ['map', 'diff']) {
      if (a[k] && (a[k].length > ARCH_LIMITS.maxCommand || /[\u0000\r\n]/.test(a[k]))) errors.push(`${at}: the ${k} command must be one line of ≤ ${ARCH_LIMITS.maxCommand} characters`);
    }
    if (a.diff && !a.diff.includes('{prs}')) errors.push(`${at}: the diff command must take the PRs: put {prs} where they go`);
    if (a.timeoutMinutes != null && !(a.timeoutMinutes >= 1 && a.timeoutMinutes <= 120)) errors.push(`${at}: timeoutMinutes is 1–120`);
  });
  return errors.length ? { ok: false, errors } : { ok: true, list };
}

/** Light checks of a model: the arrays the viewer needs (docs/architecture-model.md). Throws with what is wrong. */
export function checkModel(m) {
  if (!isObject(m)) throw new Error('the model is not a JSON object');
  for (const k of ['elements', 'relations']) if (!Array.isArray(m[k])) throw new Error(`the model has no "${k}" list`);
  for (const k of ['groups', 'entities', 'flows', 'files', 'repos']) if (m[k] != null && !Array.isArray(m[k])) throw new Error(`the model's "${k}" is not a list`);
  return { groups: [], entities: [], flows: [], files: [], repos: [], contracts: {}, ...m };
}

/** The command line for a build: `{out}` / `{prs}` replaced by shell-quoted words. */
export function commandLine(template, { out, prs = [] }) {
  return template.replaceAll('{out}', shellQuote(out)).replaceAll('{prs}', prs.map((p) => shellQuote(p.url)).join(' '));
}

const statsOf = (m) => ({
  boxes: m.elements.length + (m.entities?.length ?? 0),
  relations: m.relations.length,
  ...(m.diff ? { changes: Array.isArray(m.diff.changes) ? m.diff.changes.length : 0, counts: m.diff.counts ?? null, notice: typeof m.diff.notice === 'string' ? m.diff.notice : null } : {}),
});

function defaultRun(cmd, { cwd, env, timeoutMs, onOutput }) {
  return new Promise((resolve) => {
    const child = spawnChild('/bin/sh', ['-c', cmd], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    const out = [];
    let outBytes = 0;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(-child.pid, 'SIGTERM');
      } catch {
        child.kill('SIGTERM');
      }
    }, timeoutMs);
    child.stdout.on('data', (b) => {
      if (outBytes < MODEL_LIMIT) out.push(b);
      outBytes += b.length;
      onOutput(b.toString('utf8'));
    });
    child.stderr.on('data', (b) => onOutput(b.toString('utf8')));
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout: '', error: err.message, timedOut });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout: Buffer.concat(out).toString('utf8'), timedOut });
    });
  });
}

function defaultGitRemote(dir) {
  return new Promise((resolve) => {
    execFile('git', ['-C', dir, 'remote', 'get-url', 'origin'], { timeout: 5000 }, (err, stdout) => resolve(err ? null : String(stdout).trim()));
  });
}

/**
 * @param config      the server's config (`self`)
 * @param configFile  the fleet config file (read on every call)
 * @param cli         lib/fleet-cli.mjs (`configSet`) for saves
 * @param run         (cmd, { cwd, env, timeoutMs, onOutput }) → { code, stdout, timedOut, error? } (tests mock it)
 */
export function createArchitectures({
  config,
  configFile,
  cli = null,
  home = os.homedir(),
  stateDir = path.join(fleetStateDir(process.env, home), 'architectures'),
  fsImpl = fs,
  run = defaultRun,
  gitRemote = defaultGitRemote,
  now = () => Date.now(),
  log = () => {},
}) {
  const builds = new Map(); // `${id}/${key}` → entry
  const chains = new Map(); // id → the promise of its last queued build (one at a time per architecture)
  const remotes = new Map(); // dir → { at, value }
  let saveQueue = Promise.resolve();

  function readRaw() {
    let text;
    try {
      text = fsImpl.readFileSync(configFile, 'utf8');
    } catch (err) {
      if (err?.code === 'ENOENT') return {};
      throw httpError(`cannot read fleet config: ${err.message}`, 500);
    }
    try {
      const raw = JSON.parse(text);
      return isObject(raw) ? raw : {};
    } catch (err) {
      throw httpError(`fleet config is not valid JSON: ${err.message}`, 500);
    }
  }

  const list = () => canonicalArchitectures(readRaw().architectures);
  function find(id) {
    const a = list().find((x) => x.id === id);
    if (!a) throw httpError(`no architecture "${id}" on ${config.self}`, 404);
    return a;
  }

  async function remoteOf(dir) {
    const hit = remotes.get(dir);
    if (hit && now() - hit.at < REMOTE_TTL_MS) return hit.value;
    const value = remoteSlug(await gitRemote(dir));
    remotes.set(dir, { at: now(), value });
    return value;
  }

  /** The architectures with each repo's resolved path, whether it exists and its GitHub remote. */
  async function describe() {
    const items = await Promise.all(
      list().map(async (a) => {
        const repos = await Promise.all(
          a.repos.map(async (r) => {
            const resolved = path.normalize(expandHome(r.path, home));
            const exists = fsImpl.existsSync(resolved);
            const remote = r.remote ? r.remote.toLowerCase() : exists ? await remoteOf(resolved) : null;
            return { path: r.path, resolved, exists, remote, ...(r.remote ? { remoteOverride: r.remote } : {}) };
          }),
        );
        const latest = latestMap(a.id);
        return { id: a.id, name: a.name, repos, central: a.central, map: a.map, diff: a.diff, timeoutMinutes: a.timeoutMinutes ?? null, lastMap: latest ? publicStatus(latest) : null };
      }),
    );
    return items;
  }

  /** What /api/fleet advertises per host: enough to match a PR's repo to an architecture. */
  async function summary() {
    try {
      return (await describe()).map((a) => ({ id: a.id, name: a.name, remotes: a.repos.map((r) => r.remote).filter(Boolean), map: !!a.map, diff: !!a.diff }));
    } catch {
      return [];
    }
  }

  // ---- builds ---------------------------------------------------------------------------------
  const keyOf = (kind, prs) => (kind === 'map' ? 'map' : `diff-${crypto.createHash('sha1').update(prs.map((p) => p.ref).sort().join(' ')).digest('hex').slice(0, 16)}`);
  const fileOf = (id, key) => path.join(stateDir, id, `${key}.json`);

  function publicStatus(e) {
    return {
      kind: e.kind,
      key: e.key,
      prs: e.prs.map((p) => p.ref),
      rev: e.rev ?? null,
      state: e.state,
      queuedAt: e.queuedAt ?? null,
      startedAt: e.startedAt ?? null,
      builtAt: e.builtAt ?? null,
      durationMs: e.durationMs ?? null,
      builtRev: e.builtRev ?? null,
      error: e.error ?? null,
      log: e.log ?? '',
      stats: e.stats ?? null,
      hasModel: !!(e.model || e.onDisk),
    };
  }

  function loadFromDisk(id, key) {
    try {
      const saved = JSON.parse(fsImpl.readFileSync(fileOf(id, key), 'utf8'));
      if (!isObject(saved) || !isObject(saved.meta)) return null;
      return { ...saved.meta, state: 'ready', model: null, onDisk: true, page: null };
    } catch {
      return null;
    }
  }

  function entryFor(id, kind, prs) {
    const key = keyOf(kind, prs);
    const k = `${id}/${key}`;
    let e = builds.get(k);
    if (!e) {
      e = loadFromDisk(id, key) ?? { id, kind, key, prs, state: 'none', log: '' };
      e.prs = prs;
      builds.set(k, e);
    }
    return e;
  }

  function latestMap(id) {
    return builds.get(`${id}/map`) ?? (() => {
      const e = loadFromDisk(id, 'map');
      if (e) builds.set(`${id}/map`, e);
      return e;
    })();
  }

  function modelOf(e) {
    if (e.model) return e.model;
    if (!e.onDisk) return null;
    try {
      const saved = JSON.parse(fsImpl.readFileSync(fileOf(e.id, e.key), 'utf8'));
      e.model = checkModel(saved.model);
      return e.model;
    } catch {
      e.onDisk = false;
      return null;
    }
  }

  function save(e) {
    try {
      const dir = path.dirname(fileOf(e.id, e.key));
      fsImpl.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const meta = { id: e.id, kind: e.kind, key: e.key, prs: e.prs, builtAt: e.builtAt, builtRev: e.builtRev ?? null, durationMs: e.durationMs, stats: e.stats, log: e.log };
      const tmp = `${fileOf(e.id, e.key)}.tmp`;
      fsImpl.writeFileSync(tmp, JSON.stringify({ meta, model: e.model }), { mode: 0o600 });
      fsImpl.renameSync(tmp, fileOf(e.id, e.key));
      e.onDisk = true;
      // keep the newest results only
      const files = fsImpl
        .readdirSync(dir)
        .filter((f) => f.endsWith('.json'))
        .map((f) => ({ f, t: fsImpl.statSync(path.join(dir, f)).mtimeMs }))
        .sort((a, b) => b.t - a.t);
      for (const { f } of files.slice(KEEP_RESULTS)) if (f !== 'map.json') fsImpl.rmSync(path.join(dir, f), { force: true });
    } catch (err) {
      log(`[architectures] could not keep ${e.id}/${e.key}: ${err.message}`);
    }
  }

  async function runBuild(a, e) {
    const command = e.kind === 'map' ? a.map : a.diff;
    const tmpDir = fsImpl.mkdtempSync(path.join(os.tmpdir(), 'fleet-arch-'));
    const out = path.join(tmpDir, 'model.json');
    const cwd = a.central ? path.normalize(expandHome(a.central, home)) : home;
    const repos = a.repos.map((r) => path.normalize(expandHome(r.path, home)));
    const env = {
      ...process.env,
      NO_COLOR: '1',
      FLEET_ARCH_ID: a.id,
      FLEET_ARCH_NAME: a.name,
      FLEET_ARCH_KIND: e.kind,
      FLEET_ARCH_OUT: out,
      FLEET_ARCH_PRS: e.prs.map((p) => p.url).join(' '),
      FLEET_ARCH_REPOS: repos.join('\n'),
      FLEET_ARCH_CENTRAL: a.central ? cwd : '',
    };
    e.state = 'building';
    e.startedAt = now();
    e.log = '';
    e.error = null;
    const rev = e.rev ?? null;
    const timeoutMs = (a.timeoutMinutes ?? DEFAULT_TIMEOUT_MIN) * 60 * 1000;
    const onOutput = (s) => {
      e.log = (e.log + s).slice(-LOG_TAIL);
    };
    try {
      if (!fsImpl.existsSync(cwd)) throw new Error(`the central folder ${a.central} does not exist on ${config.self}`);
      const res = await run(commandLine(command, { out, prs: e.prs }), { cwd, env, timeoutMs, onOutput });
      if (res.timedOut) throw new Error(`the ${e.kind} command ran longer than ${timeoutMs / 60000} minutes and was stopped`);
      if (res.error) throw new Error(`the ${e.kind} command did not start: ${res.error}`);
      if (res.code !== 0) throw new Error(`the ${e.kind} command failed (exit ${res.code})`);
      let text = null;
      try {
        const st = fsImpl.statSync(out);
        if (st.size > MODEL_LIMIT) throw new Error(`the model is over ${MODEL_LIMIT / 1024 / 1024} MB`);
        if (st.size > 0) text = fsImpl.readFileSync(out, 'utf8');
      } catch (err) {
        if (err.code !== 'ENOENT') throw err;
      }
      if (text == null) text = res.stdout;
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new Error(`the ${e.kind} command wrote no model JSON (to {out} or stdout)`);
      }
      e.model = checkModel(parsed);
      e.page = null;
      e.stats = statsOf(e.model);
      e.builtAt = now();
      e.builtRev = rev;
      e.durationMs = e.builtAt - e.startedAt;
      e.state = 'ready';
      save(e);
    } catch (err) {
      e.state = 'error';
      e.error = err.message;
      e.durationMs = now() - e.startedAt;
      log(`[architectures] ${a.id} ${e.kind} build failed: ${err.message}`);
    } finally {
      fsImpl.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  function startBuild(a, e) {
    if (e.state === 'building' || e.state === 'queued') return;
    const prev = e.state;
    e.state = 'queued';
    e.prevState = prev;
    e.queuedAt = now();
    const p = (chains.get(a.id) ?? Promise.resolve()).then(() => runBuild(a, e));
    chains.set(a.id, p.catch(() => {}));
  }

  /** `prs`: strings `owner/repo#n` → parsed, deduplicated, sorted; 400 on junk. */
  function parsePrs(raw) {
    const prs = [];
    for (const s of raw ?? []) {
      const p = parsePrRef(s);
      if (!p) throw httpError(`not a PR: ${String(s).slice(0, 80)} (owner/repo#n)`, 400);
      if (!prs.some((x) => x.ref === p.ref)) prs.push(p);
    }
    if (prs.length > ARCH_LIMITS.maxPrs) throw httpError(`at most ${ARCH_LIMITS.maxPrs} PRs`, 400);
    return prs.sort((x, y) => x.ref.localeCompare(y.ref));
  }

  function resolve(id, kind, rawPrs) {
    const a = find(id);
    if (kind !== 'map' && kind !== 'diff') throw httpError('kind is map or diff', 400);
    if (!a[kind]) throw httpError(`${a.name} has no ${kind} command`, 409);
    const prs = kind === 'diff' ? parsePrs(rawPrs) : [];
    if (kind === 'diff' && !prs.length) throw httpError('a diff needs at least one PR', 400);
    return { a, prs };
  }

  /**
   * The build's status. `ensure`: start one when there is none yet, when a map is older than an
   * hour, or when a diff was built from other PR heads than `rev`.
   */
  function status(id, { kind = 'map', prs: rawPrs = [], rev = null, ensure = false } = {}) {
    const { a, prs } = resolve(id, kind, rawPrs);
    const e = entryFor(a.id, kind, prs);
    if (rev) e.rev = rev;
    if (ensure) {
      const stale =
        e.state === 'none' ||
        (e.state === 'ready' && kind === 'map' && e.builtAt && now() - e.builtAt > MAP_MAX_AGE_MS) ||
        (e.state === 'ready' && kind === 'diff' && rev && e.builtRev && e.builtRev !== rev);
      if (stale) startBuild(a, e);
    }
    return { host: config.self, id: a.id, name: a.name, ...publicStatus(e) };
  }

  /** Build now (Rebuild), unless one is already running or queued. */
  function build(id, { kind = 'map', prs: rawPrs = [], rev = null } = {}) {
    const { a, prs } = resolve(id, kind, rawPrs);
    const e = entryFor(a.id, kind, prs);
    if (rev) e.rev = rev;
    startBuild(a, e);
    return { host: config.self, id: a.id, name: a.name, ...publicStatus(e) };
  }

  /** The last built model (the contract, as the command wrote it); 404 before the first build. */
  function model(id, { kind = 'map', prs: rawPrs = [] } = {}) {
    const { a, prs } = resolve(id, kind, rawPrs);
    const m = modelOf(entryFor(a.id, kind, prs));
    if (!m) throw httpError(`${a.name}: no ${kind} built yet`, 404);
    return m;
  }

  /** The last build as the viewer draws it (canvasData), kept per build; null before the first one. */
  function canvasOf(a, e) {
    if (e.data && e.dataAt === e.builtAt) return e.data;
    const m = modelOf(e);
    if (!m) return null;
    e.data = canvasData({ name: a.name, ...m });
    e.dataAt = e.builtAt;
    return e.data;
  }

  /** The viewer page with the last built model inlined; a short page that says so before the first build. */
  function page(id, { kind = 'map', prs: rawPrs = [] } = {}) {
    const { a, prs } = resolve(id, kind, rawPrs);
    const e = entryFor(a.id, kind, prs);
    if (e.page && e.pageAt === e.builtAt) return e.page;
    const data = canvasOf(a, e);
    if (!data) return null;
    e.page = renderPage(data);
    e.pageAt = e.builtAt;
    return e.page;
  }

  /** The canvas data an agent talks about (lib/arch-talk.mjs) → { name, data }; 404 before the first build. */
  function canvas(id, { kind = 'map', prs: rawPrs = [] } = {}) {
    const { a, prs } = resolve(id, kind, rawPrs);
    const data = canvasOf(a, entryFor(a.id, kind, prs));
    if (!data) throw httpError(`${a.name}: no ${kind} built yet`, 404);
    return { name: a.name, data };
  }

  // ---- settings -------------------------------------------------------------------------------
  async function get() {
    return { host: config.self, architectures: await describe(), limits: ARCH_LIMITS };
  }

  function put(body) {
    const job = saveQueue.then(async () => {
      const check = validateArchitectures(body?.architectures);
      if (!check.ok) throw Object.assign(httpError(check.errors.join('; '), 400), { errors: check.errors });
      if (!cli?.configSet) throw httpError('saving needs the fleet CLI on this host', 501);
      // keep each entry's keys the editor does not know (canonical shape already carries them)
      await cli.configSet({ key: 'architectures', value: check.list, configFile });
      return { ...(await get()), saved: true };
    });
    saveQueue = job.catch(() => {});
    return job;
  }

  return { list, describe, summary, status, build, model, page, canvas, get, put, parsePrs };
}
