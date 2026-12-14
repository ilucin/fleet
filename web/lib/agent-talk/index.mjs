// agent-talk: a conversation with a local coding agent (Claude Code, Codex or pi) run headless, with
// tools the host process owns. Self-contained (node: built-ins only, nothing from Fleet), so a
// desktop app (Electron, Tauri's Node sidecar) can use it as is.
//
//   import { createTalk, agentsAvailable } from './agent-talk/index.mjs'
//   const talk = createTalk({ agent: 'claude', instructions, tools, onEvent })
//   await talk.ready                      // process up, warm-up turn done (mode "conversation")
//   const { text } = await talk.send('what does this talk to?')
//   talk.close()
//
// A tool: { name, description, inputSchema (JSON Schema), run: async (args) => string | JSON }.
// Events (onEvent): { type: 'status', status: starting|warming|ready|busy|closed|error, error? },
// { type: 'turn', turn, phase: 'start', text } … { type: 'delta', turn, text } … { type: 'tool',
// turn, name, args } … { type: 'turn', turn, phase: 'end', text, error?, ms: { ttft, firstTool, total } },
// { type: 'warm', ms }.
//
// Mode "conversation" (the default) is the whole conversational setup, so a screen only adds what
// it is about: the CONVERSATION preamble before its instructions, each agent's fast model, the
// host's tools only (every agent's own tools off: no shell, no edits, no web), and a warm-up turn
// on connect so the first question does not pay for the process start and a cold cache.
import { spawn as nodeSpawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startToolBridge } from './bridge.mjs';
import { startClaude } from './claude.mjs';
import { startCodex } from './codex.mjs';
import { startPi } from './pi.mjs';

/** The agents: label, binary, and the model a conversation uses unless told otherwise (null: the agent's own default). */
export const AGENTS = Object.freeze({
  claude: { label: 'Claude', bin: 'claude', model: 'sonnet' },
  // Codex: the account's small fast model (luna, mini…: model/list), found when the conversation starts.
  codex: { label: 'Codex', bin: 'codex', model: null, fast: true },
  pi: { label: 'pi', bin: 'pi', model: null },
});

export const CONVERSATION = `You are in a live conversation in a side panel, next to something the person is looking at.
- Answer like you talk: 1–3 short sentences (under 60 words), plain text. No headings, no tables, no bullet lists unless asked for a list.
- Use your tools to look things up before you answer; never guess names or ids. Never mention the tools themselves.
- Get to the point at once; offer to go deeper instead of dumping detail. If you don't know, say so in a few words.
- The person may speak instead of typing: a transcript can have small errors, read it for the intent.
- A message may start with a line in [brackets]: what the person has selected and sees right now. It is context, not their words.`;

const WARM_UP = 'Connected. Reply with just "ready" and wait for my question.';

/** Which agents' binaries exist here: { claude: '/path/to/claude' | null, … }. */
export function agentsAvailable({ bins = {}, env = process.env, fsImpl = fs } = {}) {
  const out = {};
  for (const [id, a] of Object.entries(AGENTS)) {
    const bin = bins[id] ?? a.bin;
    if (path.isAbsolute(bin)) {
      out[id] = isExec(bin, fsImpl) ? bin : null;
      continue;
    }
    out[id] = null;
    for (const dir of (env.PATH ?? '').split(':').filter(Boolean)) {
      const p = path.join(dir, bin);
      if (isExec(p, fsImpl)) {
        out[id] = p;
        break;
      }
    }
  }
  return out;
}
function isExec(p, fsImpl) {
  try {
    fsImpl.accessSync(p, fs.constants.X_OK);
    return fsImpl.statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * @param o.agent         claude | codex | pi
 * @param o.model         overrides the agent's conversation model
 * @param o.effort        claude only: its --effort (low … max); default: the CLI's own
 * @param o.instructions  what the conversation is about (after CONVERSATION in mode "conversation")
 * @param o.tools         the host's tools
 * @param o.mode          "conversation" (default) or "plain" (instructions as given, no warm-up)
 * @param o.prewarm       warm-up turn on start (default: true in mode "conversation")
 * @param o.bins          { claude, codex, pi } binary paths
 * @param o.cwd           the agent's working directory (default: the bridge's private temp dir)
 */
export function createTalk({ agent, model, effort = null, instructions = '', tools = [], mode = 'conversation', prewarm = mode === 'conversation', bins = {}, cwd = null, env = process.env, spawn = nodeSpawn, onEvent = () => {}, onToolCall, tmpRoot = os.tmpdir(), now = () => Date.now() }) {
  const def = AGENTS[agent];
  if (!def) throw Object.assign(new Error(`unknown agent ${agent} (claude, codex or pi)`), { status: 400 });
  const system = mode === 'conversation' ? `${CONVERSATION}\n\n${instructions}`.trim() : instructions;
  let usedModel = model ?? (mode === 'conversation' ? def.model : null);
  let status = 'starting';
  let turnSeq = 0;
  let driver = null;
  let bridge = null;
  let closed = false;
  let queue = Promise.resolve();
  let turnState = null; // { turn, sentAt, ttft, firstTool, lastWasTool, text, hidden }
  const setStatus = (s, extra = {}) => {
    status = s;
    onEvent({ type: 'status', status: s, ...extra });
  };

  // Every driver event belongs to the running turn; a hidden (warm-up) turn emits nothing.
  const emit = (ev) => {
    if (ev.type === 'exit') {
      if (!closed) setStatus('error', { error: `${def.label} stopped${ev.stderr?.trim() ? `: ${ev.stderr.trim().split('\n').pop()}` : ''}` });
      return;
    }
    const t = turnState;
    if (!t) return;
    if (ev.type === 'delta') {
      if (t.ttft == null) t.ttft = now() - t.sentAt;
      // In a conversation, a pointing tool (`pointer: true`) after the answer ends it: small models tend to say
      // the whole answer again once the tool returns, so what comes after is dropped.
      if (t.muted) return;
      // text after a tool call starts a new paragraph
      const text = t.lastWasTool && t.text ? `\n\n${ev.text}` : ev.text;
      t.lastWasTool = false;
      t.text += text;
      if (!t.hidden) onEvent({ type: 'delta', turn: t.turn, text });
    } else if (ev.type === 'tool') {
      if (t.firstTool == null) t.firstTool = now() - t.sentAt;
      t.lastWasTool = true;
      if (mode === 'conversation' && t.text.trim() && tools.find((x) => x.name === ev.name)?.pointer) t.muted = true;
      if (!t.hidden) onEvent({ type: 'tool', turn: t.turn, name: ev.name, args: ev.args });
    }
  };

  const ready = (async () => {
    bridge = await startToolBridge(tools, { onCall: onToolCall, tmpRoot });
    if (closed) {
      bridge.close();
      throw new Error('closed');
    }
    const dir = cwd ?? bridge.dir;
    const childEnv = { ...env, AGENT_TALK_SOCKET: bridge.socketPath };
    const opts = { bin: bins[agent] ?? def.bin, model: usedModel, ...(effort ? { effort } : {}), fast: mode === 'conversation' && !!def.fast, onModel: (m) => (usedModel = m), instructions: system, tools, onToolCall, socketPath: bridge.socketPath, cwd: dir, env: childEnv, spawn, emit };
    driver = agent === 'claude' ? startClaude(opts) : agent === 'codex' ? startCodex(opts) : startPi(opts);
    await driver.ready;
    if (prewarm) {
      setStatus('warming');
      const t0 = now();
      const r = await run(WARM_UP, { hidden: true });
      if (r.error) throw new Error(r.error);
      onEvent({ type: 'warm', ms: now() - t0 });
    }
    if (!closed) setStatus('ready');
  })();
  ready.catch((err) => {
    if (!closed) setStatus('error', { error: err.message });
  });

  async function run(text, { hidden = false } = {}) {
    const turn = hidden ? 0 : ++turnSeq;
    turnState = { turn, sentAt: now(), ttft: null, firstTool: null, lastWasTool: false, text: '', hidden };
    if (!hidden) onEvent({ type: 'turn', turn, phase: 'start', text });
    const r = await driver.turn(text);
    const t = turnState;
    turnState = null;
    const ms = { ttft: t.ttft, firstTool: t.firstTool, total: now() - t.sentAt };
    const out = { turn, text: t.text || r.text || '', ...(r.error ? { error: r.error } : {}), ms };
    if (!hidden) onEvent({ type: 'turn', phase: 'end', ...out });
    return out;
  }

  return {
    agent,
    get model() {
      return usedModel;
    },
    ready,
    get status() {
      return status;
    },
    /** Queues a message; resolves with the answer { turn, text, error?, ms }. */
    send(text) {
      if (closed) return Promise.reject(new Error('the conversation is closed'));
      const job = queue.then(async () => {
        await ready;
        setStatus('busy');
        try {
          return await run(text);
        } finally {
          if (!closed && status === 'busy') setStatus('ready');
        }
      });
      queue = job.catch(() => {});
      return job;
    },
    interrupt() {
      driver?.interrupt();
    },
    close() {
      if (closed) return;
      closed = true;
      driver?.close();
      bridge?.close();
      setStatus('closed');
    },
  };
}
