// Settings → Hosts (plain/internal/core/hosts.plain, §hosts.settings-*): every configured host as
// one server's config sees it — how it is reached (never a secret: a token's source only) and the
// roles the config gives it — and the roles a host's own config names, which `GET
// /api/hosts/<host>/info` reports so the UI can tell when the hosts disagree. Pure.

const isObject = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
const name = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);

/** `{ "<session host>": "<bridge host>" }` of a section's `bridges`, malformed entries dropped. */
function bridges(section) {
  const out = {};
  if (!isObject(section?.bridges)) return out;
  for (const [h, b] of Object.entries(section.bridges)) if (name(b)) out[h] = name(b);
  return out;
}

/**
 * The fleet-wide roles one config names: which host runs grouping, the Inbox, each bridge, the
 * Focus toggle, the voice operator (in order), where Slack-started sessions open, and the
 * `defaultHost` of the CLI's tmux commands. A role the config does not set is null (operator: []).
 */
export function fleetRoles(raw) {
  const r = isObject(raw) ? raw : {};
  const web = isObject(r.web) ? r.web : {};
  const operator = Array.isArray(web.operator?.hosts) ? web.operator.hosts.map(name).filter(Boolean) : [];
  return {
    defaultHost: name(r.defaultHost),
    grouping: name(r.grouping?.host),
    inbox: name(r.inbox?.host),
    slack: name(r.slack?.host),
    slackBridges: bridges(r.slack),
    slackSpawn: name(r.slack?.spawn?.host),
    github: name(r.github?.host),
    githubBridges: bridges(r.github),
    productive: name(r.productive?.host),
    productiveBridges: bridges(r.productive),
    veranda: name(r.veranda?.host),
    focus: name(web.focus?.host),
    operator,
  };
}

/**
 * The roles Settings → Hosts lets the user move, each with the config key it writes; the others
 * are shown read-only, with why (`ROLE_LOCKED`).
 */
export const ROLE_KEYS = Object.freeze({ inbox: 'inbox.host' });

/** Why a role is read-only in Settings → Hosts: what a move would leave behind. */
export const ROLE_LOCKED = Object.freeze({
  grouping: "The grouping host keeps the groups, hand edits and lane pins in its own state, and the lanes in its config: a move would start grouping over without them.",
  slack: "The bridge's Slack tokens and every live Slack connection live on its host: a move would cut those connections.",
  github: "The bridge's gh account and every followed pull request live on its host: a move would drop them.",
  productive: "The bridge's Productive token and every followed task live on its host: a move would drop them.",
  veranda: "The bridge talks to Veranda through a socket on its own host.",
  focus: 'The machine you sit at; set it on its feature page.',
  operator: 'An ordered list (first reachable runs the operator): web.operator.hosts.',
  defaultHost: "Each machine's own CLI target for tmux commands: fleet config set defaultHost on that machine.",
});

/** The configured host names of a config: `self` first, then `hosts` in file order. */
export function hostNames(raw, self) {
  const hosts = isObject(raw?.hosts) ? Object.keys(raw.hosts) : [];
  return [...new Set([self, ...hosts].filter(Boolean))];
}

/**
 * How this config reaches a host (`hosts.<name>`), without secrets: a token is named by its source
 * only (the Keychain service or the file), never read.
 */
export function hostConnection(entry) {
  const e = isObject(entry) ? entry : {};
  const keychain = str(e.webTokenKeychain);
  const file = str(e.webTokenFile);
  return {
    ssh: str(e.ssh),
    editorSsh: str(e.editorSsh),
    web: str(e.web)?.replace(/\/+$/, '') ?? null,
    webProxy: str(e.webProxy),
    webConnect: str(e.webConnect),
    fleetBin: str(e.fleetBin),
    // The file wins over the Keychain item (§hosts.peer-token).
    token: file ? { source: 'file', file } : keychain ? { source: 'keychain', service: keychain } : null,
  };
}

const list = (names) => names.join(', ');

/**
 * The roles one host has in `roles` (fleetRoles), as `{ id, label, detail? }` in a fixed order.
 * `self`: the server answering; `shared`: `hosts.<name>.shared` is true there.
 */
export function rolesOf(host, roles, { self = null, shared = false } = {}) {
  const out = [];
  const add = (id, label, detail) => out.push(detail ? { id, label, detail } : { id, label });
  const bridged = (map) => Object.entries(map ?? {}).filter(([, b]) => b === host).map(([h]) => h);
  if (host === self) add('self', 'This server', 'The web server this page comes from');
  if (roles.defaultHost === host) add('default', 'Default host', 'tmux, enter, last, new, exec and ssh go here without -H');
  if (shared) add('shared', 'Shared shed', 'Not one of your own: out of the default view and the Inbox');
  if (roles.grouping === host) add('grouping', 'Grouping', 'Sorts every session into groups and lanes for the fleet');
  if (roles.inbox === host) add('inbox', 'Inbox', 'Scans and serves the Inbox for the fleet');
  if (roles.slack === host) add('slack', 'Slack bridge', 'Runs the Slack app; the others proxy to it');
  const sb = bridged(roles.slackBridges);
  if (sb.length) add('slack-bridge', 'Slack bridge', `For the sessions of ${list(sb)}`);
  if (roles.slackSpawn === host) add('slack-spawn', 'Sessions from Slack', 'A mention in a new thread opens its session here');
  if (roles.github === host) add('github', 'GitHub bridge', 'Follows pull requests as its gh account');
  const gb = bridged(roles.githubBridges);
  if (gb.length) add('github-bridge', 'GitHub bridge', `For the sessions of ${list(gb)}`);
  if (roles.productive === host) add('productive', 'Productive bridge', 'Follows Productive tasks as its account');
  const pb = bridged(roles.productiveBridges);
  if (pb.length) add('productive-bridge', 'Productive bridge', `For the sessions of ${list(pb)}`);
  if (roles.veranda === host) add('veranda', 'Veranda bridge', 'Talks to the rooms of Veranda');
  if (roles.focus === host) add('focus', 'Focus', 'Runs the Focus toggle (the machine you sit at)');
  const op = roles.operator.indexOf(host);
  if (op >= 0) add('operator', 'Voice operator', roles.operator.length === 1 ? 'Runs the operator' : op === 0 ? 'Runs the operator first' : `Takes over as number ${op + 1}`);
  return out;
}

/**
 * `GET /api/hosts`: every configured host as this server's config sees it, and the roles it
 * names. `editable`: the roles Settings → Hosts may move, with their config keys; `locked`: why
 * the others are read-only.
 */
export function hostsView(raw, self) {
  const r = isObject(raw) ? raw : {};
  const entries = isObject(r.hosts) ? r.hosts : {};
  const roles = fleetRoles(r);
  return {
    self,
    roles,
    editable: { ...ROLE_KEYS },
    locked: { ...ROLE_LOCKED },
    hosts: hostNames(r, self).map((h) => {
      const shared = isObject(entries[h]) && entries[h].shared === true;
      return {
        name: h,
        self: h === self,
        configured: Object.hasOwn(entries, h),
        shared,
        connection: hostConnection(entries[h]),
        roles: rolesOf(h, roles, { self, shared }),
      };
    }),
  };
}

/**
 * A `POST /api/hosts/<host>/roles` body → the config writes, or `{ error }`. `roles`: role → a
 * configured host name or null (unset); only the roles of ROLE_KEYS. `hosts`: the host names of
 * the writing server's config.
 */
export function checkRoleWrites(body, hosts) {
  if (!isObject(body?.roles) || !Object.keys(body.roles).length) return { error: 'roles is required: { "<role>": "<host>" | null }' };
  const writes = [];
  for (const [role, value] of Object.entries(body.roles)) {
    const key = ROLE_KEYS[role];
    if (!key) return { error: ROLE_LOCKED[role] ? `${role} can't be moved from Settings: ${ROLE_LOCKED[role]}` : `unknown role: ${role}` };
    if (value != null && !name(value)) return { error: `${role} must be a host name or null` };
    const v = value == null ? null : name(value);
    if (v != null && !hosts.includes(v)) return { error: `${role}: ${v} is not a configured host (${hosts.join(', ')})` };
    writes.push([key, v]);
  }
  return { ok: writes };
}
