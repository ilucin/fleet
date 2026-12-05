// "Fleet isn't set up yet": what is missing on this machine, a prompt a person hands to their
// coding agent to fix it, and the server-rendered page that shows both. The page answers where the
// web UI cannot: the UI is not built (lib/app.mjs), or web.auth cannot read its token (lib/auth.mjs).
// The web UI shows the same prompt from `GET /api/settings` → `setup` when there is no config.
//
// A problem is a plain object:
//   { kind: 'no-config', path }                              no config file at `path`
//   { kind: 'ui-not-built', uiDir, webDir, sources, custom }  no index.html in the UI dir
//   { kind: 'auth-token', keychain, tokenFile, config }       web.auth on (in `config`), its token unreadable
import fs from 'node:fs';
import path from 'node:path';

export const SETUP_DOCS_URL = 'https://github.com/ilucin/fleet/blob/main/docs/setup.md';

/** The setup guide: `<checkout>/docs/setup.md` when this web dir sits in a checkout, else its URL. */
export function setupDocs(webDir, fsImpl = fs) {
  if (!webDir) return SETUP_DOCS_URL;
  const file = path.join(path.dirname(path.resolve(webDir)), 'docs', 'setup.md');
  return fsImpl.existsSync(file) ? file : SETUP_DOCS_URL;
}

const q = (s) => '`' + s + '`';

function problemLine(p, { self }) {
  switch (p.kind) {
    case 'no-config':
      return `There is no Fleet config at ${q(p.path)}. Run ${q('fleet init')} to create it, then restart the Fleet web server.`;
    case 'ui-not-built': {
      const build = q(`fleet web build --dir ${p.webDir}`);
      if (p.custom) return `The web UI directory ${q(p.uiDir)} (set by ${q('web.ui')} or ${q('$FLEET_WEB_UI')}) has no index.html. Point it at a built UI, or unset it and run ${build}.`;
      if (p.sources) return `The web UI is not built. Run ${build}, then reload the page.`;
      return `The web UI is not built, and ${q(p.webDir)} is an installed copy without the UI sources. Build it in a Fleet checkout with ${q('fleet web build')}, then copy it here with ${q(`fleet install --host ${self ?? '<this machine>'}`)} from that checkout's machine.`;
    }
    case 'auth-token': {
      const authOn = `${q('web.auth')} is on${p.config ? ` in ${q(p.config)}` : ''}, but`;
      const same = "if other machines already use this server's token, the same one";
      if (p.tokenFile) return `${authOn} its token file ${q(p.tokenFile)} can't be used: it is missing, shorter than 32 characters, or readable by other users. Put a random token of at least 32 characters in it (${q('openssl rand -hex 32')}; ${same}) and ${q('chmod 600')} it. The server retries every 30 seconds.`;
      return `${authOn} its token can't be read from the Keychain item ${q(p.keychain ?? 'web.auth.keychain')}: it is missing, shorter than 32 characters, or the Keychain is locked. Unlock the login Keychain, or create the item as the setup guide's Security section says (${same}). The server retries every 30 seconds.`;
    }
    default:
      return null;
  }
}

/** The prompt for a coding agent on this machine: what is wrong, how to fix each, the guide. Null when nothing is. */
export function setupPrompt(problems, { docs = SETUP_DOCS_URL, self = null } = {}) {
  const lines = (problems ?? []).map((p) => problemLine(p, { self })).filter(Boolean);
  if (!lines.length) return null;
  return [
    'Please set up Fleet on this machine. Its web server runs, but:',
    ...lines.map((l) => `- ${l}`),
    `Fleet's setup guide: ${docs}. Do only what these fixes need, and ask me before any choice that is mine to make, such as which other machines to add.`,
  ].join('\n');
}

/** The one sentence that says, to a person, what is wrong (the first problem decides). */
export function setupSummary(problems) {
  switch (problems?.[0]?.kind) {
    case 'ui-not-built':
      return "Fleet's server is running on this machine, but its web UI hasn't been built yet.";
    case 'auth-token':
      return "Fleet on this machine is set to ask for a sign-in, but it can't read its sign-in token, so it turns every request away.";
    case 'no-config':
      return "Fleet is running, but it has no config on this machine yet, so it sees only this machine and doesn't know your other ones.";
    default:
      return 'Fleet is running, but something on this machine is not set up yet.';
  }
}

export const SETUP_HEADLINE = "Fleet isn't set up yet";
export const SETUP_ASK = 'Your coding agent can fix this. Copy the prompt below and paste it into Claude Code (or another coding agent) on the machine that runs Fleet.';
export const SETUP_AFTER = 'When your agent is done, reload this page.';

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

/** The server-rendered page: dependency-free HTML, light and dark, with a Copy button (and selectable text without script). */
export function setupPage(problems, { docs = SETUP_DOCS_URL, self = null } = {}) {
  const prompt = setupPrompt(problems, { docs, self }) ?? '';
  const apiNote = problems?.some((p) => p.kind === 'ui-not-built') ? ' The API still answers at <code>/api/</code>.' : '';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Fleet · set up</title>
<style>
  :root { color-scheme: light dark; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: Canvas; color: CanvasText; }
  main { width: min(560px, calc(100vw - 32px)); display: grid; gap: 14px; padding: 24px 0; }
  h1 { font-size: 20px; margin: 0; }
  p { margin: 0; font-size: 15px; line-height: 1.45; }
  .dim { opacity: .7; font-size: 14px; }
  pre { margin: 0; padding: 12px 14px; border: 1px solid color-mix(in srgb, CanvasText 18%, transparent); border-radius: 10px;
        background: color-mix(in srgb, CanvasText 5%, Canvas); font: 13px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace;
        white-space: pre-wrap; word-break: break-word; user-select: all; }
  code { font: 13px ui-monospace, SFMono-Regular, Menlo, monospace; }
  button { justify-self: start; font: inherit; font-size: 14px; padding: 8px 14px; border-radius: 8px; border: 1px solid GrayText;
           background: CanvasText; color: Canvas; cursor: pointer; }
</style></head>
<body><main>
  <h1>${escapeHtml(SETUP_HEADLINE)}</h1>
  <p>${escapeHtml(setupSummary(problems))}</p>
  <p>${escapeHtml(SETUP_ASK)}</p>
  <pre id="prompt">${escapeHtml(prompt)}</pre>
  <button type="button" id="copy">Copy prompt</button>
  <p class="dim">${escapeHtml(SETUP_AFTER)}${apiNote}</p>
</main>
<script>
  document.getElementById('copy').addEventListener('click', async function () {
    var b = this, text = document.getElementById('prompt').textContent, ok = false;
    try { if (window.isSecureContext && navigator.clipboard) { await navigator.clipboard.writeText(text); ok = true; } } catch (e) {}
    if (!ok) {
      var r = document.createRange(); r.selectNodeContents(document.getElementById('prompt'));
      var s = getSelection(); s.removeAllRanges(); s.addRange(r);
      try { ok = document.execCommand('copy'); } catch (e) {}
    }
    b.textContent = ok ? 'Copied' : 'Select the text and copy it';
    setTimeout(function () { b.textContent = 'Copy prompt'; }, 2000);
  });
</script>
</body></html>
`;
}

/**
 * This server's view of its own setup. `configFile` null: no config (`configPath` is where it was
 * looked for). `webDir`: the web app's directory, `uiDir`: what it serves.
 */
export function createSetup({ configFile = null, configPath = null, webDir = null, uiDir = null, self = null, authKeychain = null, authTokenFile = null, fsImpl = fs } = {}) {
  const docs = setupDocs(webDir, fsImpl);
  const name = configFile ? self : null;
  const opts = { docs, self: name };
  return {
    docs,
    /** Problems the web UI can show itself (it loads): only the missing config. */
    configProblems() {
      return configFile || !configPath ? [] : [{ kind: 'no-config', path: configPath }];
    },
    uiProblem() {
      const dist = webDir ? path.join(path.resolve(webDir), 'ui', 'dist') : null;
      return {
        kind: 'ui-not-built',
        uiDir,
        webDir,
        sources: Boolean(webDir) && fsImpl.existsSync(path.join(webDir, 'ui', 'package.json')),
        custom: Boolean(uiDir) && Boolean(dist) && path.resolve(uiDir) !== dist,
      };
    },
    authProblem() {
      return { kind: 'auth-token', keychain: authKeychain, tokenFile: authTokenFile, config: configFile };
    },
    /** `GET /api/settings` → `setup`. */
    settings() {
      const problems = this.configProblems();
      return { problems, prompt: setupPrompt(problems, opts), docs };
    },
    page(problems) {
      return setupPage(problems, opts);
    },
  };
}
