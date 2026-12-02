// The tool bridge: the host process (Fleet's server, a desktop app) owns the tools; the agent's
// process reaches them over a unix socket. The MCP shim (Claude) and the pi extension are thin
// clients of it; Codex calls its dynamic tools in-process and needs no socket.
//
// Protocol: one JSON object per line, both ways.
//   → { id, op: "list" }                       ← { id, tools: [{ name, description, inputSchema }] }
//   → { id, op: "call", name, args }           ← { id, text, isError? }
// The socket lives in a fresh 0700 directory, so only this user can reach it.
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

/** Splits a byte stream into LF-terminated lines (not U+2028/2029, unlike readline). */
export function lineReader(onLine) {
  let buf = '';
  return (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, '');
      buf = buf.slice(i + 1);
      if (line.trim()) onLine(line);
    }
  };
}

/** What a tool's result becomes for the model: a string as is, anything else as compact JSON. */
export const toolText = (v) => (typeof v === 'string' ? v : JSON.stringify(v ?? null));

/** The public part of the tools (what the model is told). */
export const toolSpecs = (tools) => tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema: inputSchema ?? { type: 'object', properties: {} } }));

/**
 * Runs one tool by name → { text, isError }. A tool that throws, or one that does not exist, is an
 * error result the model sees (it can try again), never a crash.
 */
export async function runTool(tools, name, args, onCall) {
  const t = tools.find((x) => x.name === name);
  if (!t) return { text: `no tool ${name}`, isError: true };
  const started = Date.now();
  try {
    const out = await t.run(args && typeof args === 'object' ? args : {});
    onCall?.({ name, args, ok: true, ms: Date.now() - started });
    return { text: toolText(out), isError: false };
  } catch (err) {
    onCall?.({ name, args, ok: false, ms: Date.now() - started, error: err?.message ?? String(err) });
    return { text: `error: ${err?.message ?? err}`, isError: true };
  }
}

/** Serves `tools` on a unix socket → { dir, socketPath, close() }. */
export async function startToolBridge(tools, { onCall, tmpRoot = os.tmpdir() } = {}) {
  const dir = fs.mkdtempSync(path.join(tmpRoot, 'agent-talk-'));
  fs.chmodSync(dir, 0o700);
  const socketPath = path.join(dir, 'tools.sock');
  const conns = new Set();
  const server = net.createServer((sock) => {
    conns.add(sock);
    sock.on('close', () => conns.delete(sock));
    sock.on('error', () => {});
    const send = (m) => sock.writable && sock.write(`${JSON.stringify(m)}\n`);
    sock.on(
      'data',
      lineReader(async (line) => {
        let m;
        try {
          m = JSON.parse(line);
        } catch {
          return;
        }
        if (m.op === 'list') return send({ id: m.id, tools: toolSpecs(tools) });
        if (m.op === 'call') return send({ id: m.id, ...(await runTool(tools, m.name, m.args, onCall)) });
        send({ id: m.id, text: `unknown op ${m.op}`, isError: true });
      }),
    );
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, resolve);
  });
  return {
    dir,
    socketPath,
    close() {
      for (const c of conns) c.destroy();
      server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** A client of the bridge (the shim's and the pi extension's side) → { list(), call(name, args), close() }. */
export function connectBridge(socketPath) {
  const sock = net.createConnection(socketPath);
  const pending = new Map();
  let seq = 0;
  const opened = new Promise((resolve, reject) => {
    sock.once('connect', resolve);
    sock.once('error', reject);
  });
  sock.on(
    'data',
    lineReader((line) => {
      let m;
      try {
        m = JSON.parse(line);
      } catch {
        return;
      }
      pending.get(m.id)?.(m);
      pending.delete(m.id);
    }),
  );
  sock.on('close', () => {
    for (const r of pending.values()) r({ text: 'the tool bridge closed', isError: true });
    pending.clear();
  });
  const ask = async (msg) => {
    await opened;
    const id = ++seq;
    return new Promise((resolve) => {
      pending.set(id, resolve);
      sock.write(`${JSON.stringify({ id, ...msg })}\n`);
    });
  };
  return {
    list: async () => (await ask({ op: 'list' })).tools ?? [],
    call: (name, args) => ask({ op: 'call', name, args }),
    close: () => sock.destroy(),
  };
}
