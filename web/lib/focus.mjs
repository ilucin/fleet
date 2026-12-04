// Focus mode: the commands you configure (`web.focus.start` / `stop` / `status`) on the machine you
// sit at — Do Not Disturb, quitting distracting apps, whatever your own focus tool does. Fleet only
// runs them (through `sh -c`) and keeps the toggle's state:
//
//   start   required; `{minutes}` in it is replaced with the session's length (a whole number)
//   stop    required
//   status  optional; exit 0 = on, any other exit = off. When it prints a JSON object, its
//           `active` (boolean) and `remainingMs` / `endsAt` win over the exit code.
//
// Without a status command the server's own record decides: on from a start until its minutes run
// out or a stop. The end time Fleet knows is the one it started (a restart forgets it: the toggle
// then shows "on" without the time left).

export const DEFAULT_FOCUS_MINUTES = 60;

/** A status command's result → `{ active, remainingMs?, endsAt? }`. Pure. */
export function parseFocusStatus({ code = 0, stdout = '' } = {}, now = Date.now()) {
  const text = String(stdout ?? '').trim();
  if (text.startsWith('{')) {
    try {
      const j = JSON.parse(text);
      if (j && typeof j.active === 'boolean') {
        const endsAt = Number.isFinite(j.endsAt) ? j.endsAt : Number.isFinite(j.remainingMs) ? now + j.remainingMs : null;
        return { active: j.active, endsAt: j.active ? endsAt : null };
      }
    } catch {
      /* not JSON after all: the exit code decides */
    }
  }
  return { active: code === 0, endsAt: null };
}

/** `{minutes}` → the number; the rest of the command as written. */
export const focusCommand = (cmd, minutes) => String(cmd).replaceAll('{minutes}', String(minutes));

/**
 * `run` is lib/run.mjs#run (rejects on a non-zero exit, with `.code`). Every call resolves to the
 * status after it: `{ active, remainingMs, endsAt }`. Not configured (no start or stop) → an error
 * with `.missing`; a failed command → its own message.
 */
export function createFocus({ run, start = null, stop = null, status = null, minutes: defaultMinutes = DEFAULT_FOCUS_MINUTES, shell = '/bin/sh', timeoutMs = 30 * 1000, now = Date.now } = {}) {
  let endsAt = null; // the session this server started: when it ends

  async function sh(cmd) {
    try {
      const r = await run(shell, ['-c', cmd], { timeout: timeoutMs, env: { ...process.env, NO_COLOR: '1' } });
      return { code: 0, stdout: r.stdout };
    } catch (err) {
      if (err?.code === 'ENOENT') throw Object.assign(new Error(`${shell} not found on this host`), { missing: true });
      if (err?.killed) throw Object.assign(new Error(`focus command timed out: ${cmd}`), { timedOut: true });
      return { code: Number.isInteger(err?.code) ? err.code : 1, stdout: err?.stdout ?? '', stderr: String(err?.stderr || err?.message || err).trim() };
    }
  }

  function configured() {
    if (!start || !stop) throw Object.assign(new Error('focus mode has no start and stop commands on this host (web.focus.start, web.focus.stop)'), { missing: true });
  }

  function view(active, end) {
    const t = now();
    // apps / stale: kept for the HTTP API's shape (the old focus CLI's), always empty now.
    return { active, remainingMs: active && end ? Math.max(0, end - t) : 0, endsAt: active ? end : null, apps: [], stale: false };
  }

  async function current() {
    configured();
    if (endsAt != null && now() >= endsAt) endsAt = null;
    if (!status) return view(endsAt != null, endsAt);
    const s = parseFocusStatus(await sh(status), now());
    if (!s.active) endsAt = null;
    return view(s.active, s.endsAt ?? endsAt);
  }

  async function exec(cmd) {
    const r = await sh(cmd);
    if (r.code !== 0) throw new Error(r.stderr || `focus command failed (exit ${r.code}): ${cmd}`);
  }

  /** Start a session (`minutes` absent: web.focus.minutes); already on → just the status. */
  async function startFocus(minutes = null) {
    const before = await current();
    if (before.active) return before;
    const m = minutes ?? defaultMinutes;
    await exec(focusCommand(start, m));
    endsAt = now() + m * 60 * 1000;
    return current();
  }

  async function stopFocus() {
    const before = await current();
    if (!before.active) return before;
    await exec(stop);
    endsAt = null;
    return current();
  }

  return { status: current, start: startFocus, stop: stopFocus };
}
