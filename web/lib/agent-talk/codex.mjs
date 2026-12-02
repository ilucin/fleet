// Codex, headless: `codex app-server` (JSON-RPC over stdio), one process and one ephemeral thread per
// conversation. The host's tools are the thread's dynamic tools (`item/tool/call` requests are
// answered here, no MCP server). The user's MCP servers, apps, plugins and the shell tool are off,
// and the sandbox is read-only.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { lineReader, runTool, toolSpecs } from './bridge.mjs';

/** Features that would give a conversation more than the host's tools, or slow its start. */
export const CODEX_OFF = ['shell_tool', 'apps', 'plugins', 'image_generation', 'multi_agent', 'browser_use', 'computer_use', 'hooks', 'goals', 'tool_suggest', 'sleep_tool', 'skill_search'];

/** The MCP servers the user's config.toml defines (each is switched off for the conversation). */
export function userMcpServers(env = process.env, fsImpl = fs) {
  const home = env.CODEX_HOME || path.join(env.HOME || os.homedir(), '.codex');
  let text = '';
  try {
    text = fsImpl.readFileSync(path.join(home, 'config.toml'), 'utf8');
  } catch {
    return [];
  }
  const names = new Set();
  for (const m of text.matchAll(/^\s*\[mcp_servers\.(?:"([^"]+)"|([A-Za-z0-9_-]+))\]\s*$/gm)) names.add(m[1] ?? m[2]);
  return [...names];
}

export function codexArgs({ env = process.env, fsImpl = fs } = {}) {
  const args = ['app-server'];
  for (const f of CODEX_OFF) args.push('-c', `features.${f}=false`);
  for (const s of userMcpServers(env, fsImpl)) args.push('-c', `mcp_servers.${/^[A-Za-z0-9_-]+$/.test(s) ? s : JSON.stringify(s)}.enabled=false`);
  args.push('-c', 'web_search="disabled"');
  return args;
}

/** The account's small fast model, by family name (luna, mini, nano, flash); null: keep Codex's default. */
export function pickFastModel(models) {
  const list = (models ?? []).filter((m) => m && typeof m.id === 'string' && !m.hidden);
  return list.find((m) => /luna|mini|nano|flash/i.test(m.id))?.id ?? null;
}

export function startCodex({ bin = 'codex', model, fast = false, onModel, effort = 'low', instructions, tools, onToolCall, cwd, env, spawn, emit }) {
  const child = spawn(bin, codexArgs({ env }), { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  let seq = 0;
  const pending = new Map();
  let current = null; // { resolve, turnId, error }
  let threadId = null;
  child.stderr.on('data', (d) => (stderr = (stderr + d).slice(-4000)));
  child.stdin.on('error', () => {});
  const write = (m) => child.stdin.writable && child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`);
  const request = (method, params) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      pending.set(id, { resolve, reject });
      write({ id, method, params });
    });

  child.stdout.on(
    'data',
    lineReader(async (line) => {
      let m;
      try {
        m = JSON.parse(line);
      } catch {
        return;
      }
      // a response to one of ours
      if (m.id != null && !m.method) {
        const p = pending.get(m.id);
        pending.delete(m.id);
        if (m.error) p?.reject(new Error(m.error.message ?? JSON.stringify(m.error)));
        else p?.resolve(m.result);
        return;
      }
      // a request from the server: our tools; anything else (approvals) is declined
      if (m.id != null && m.method) {
        if (m.method === 'item/tool/call') {
          const p = m.params ?? {};
          emit({ type: 'tool', name: p.tool, args: p.arguments ?? {} });
          const r = await runTool(tools, p.tool, p.arguments, onToolCall);
          write({ id: m.id, result: { contentItems: [{ type: 'inputText', text: r.text }], success: !r.isError } });
        } else write({ id: m.id, error: { code: -32601, message: `not supported here: ${m.method}` } });
        return;
      }
      const p = m.params ?? {};
      if (m.method === 'item/agentMessage/delta' && p.delta) emit({ type: 'delta', text: p.delta });
      else if (m.method === 'error' && current && !p.willRetry) current.error = p.error?.message ?? 'the turn failed';
      else if (m.method === 'turn/completed' && current) {
        const done = current;
        current = null;
        const status = p.turn?.status;
        done.resolve(status === 'completed' ? { text: done.text } : { error: done.error ?? `the turn ${status ?? 'failed'}` });
      } else if (m.method === 'item/completed' && current && p.item?.type === 'agentMessage') {
        current.text = [current.text, p.item.text].filter(Boolean).join('\n\n');
      }
    }),
  );
  const exited = new Promise((resolve) => child.on('close', (code) => resolve(code)));
  child.on('error', (err) => (stderr += `\n${err.message}`));
  exited.then((code) => {
    for (const p of pending.values()) p.reject(new Error(`codex exited (${code})`));
    pending.clear();
    current?.resolve({ error: `codex exited (${code})${stderr.trim() ? `: ${stderr.trim().split('\n').pop()}` : ''}` });
    current = null;
    emit({ type: 'exit', code, stderr });
  });

  const ready = (async () => {
    await request('initialize', { clientInfo: { name: 'agent-talk', version: '1.0.0' }, capabilities: { experimentalApi: true, requestAttestation: false } });
    write({ method: 'initialized' });
    let use = model;
    if (!use && fast) {
      use = pickFastModel((await request('model/list', {}).catch(() => null))?.data);
      if (use) onModel?.(use);
    }
    const r = await request('thread/start', {
      ...(use ? { model: use } : {}),
      cwd,
      approvalPolicy: 'never',
      sandbox: 'read-only',
      ephemeral: true,
      baseInstructions: instructions,
      dynamicTools: toolSpecs(tools).map((t) => ({ type: 'function', ...t })),
    });
    threadId = r.thread?.id;
    if (!threadId) throw new Error('codex started no thread');
  })();
  ready.catch(() => {});

  return {
    ready,
    async turn(text) {
      await ready;
      const done = new Promise((resolve) => (current = { resolve, text: '', error: null }));
      try {
        const r = await request('turn/start', { threadId, input: [{ type: 'text', text, text_elements: [] }], ...(effort ? { effort } : {}) });
        if (current) current.turnId = r?.turn?.id ?? null;
      } catch (err) {
        current = null;
        return { error: err.message };
      }
      return done;
    },
    interrupt() {
      if (current?.turnId) request('turn/interrupt', { threadId, turnId: current.turnId }).catch(() => {});
    },
    close() {
      try {
        child.stdin.end();
      } catch {}
      setTimeout(() => child.kill('SIGTERM'), 2000).unref?.();
    },
    exited,
  };
}
