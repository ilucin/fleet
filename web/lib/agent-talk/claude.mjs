// Claude Code, headless: `claude -p --input-format stream-json --output-format stream-json`, one
// long-lived process per conversation. Only the host's tools (through mcp-shim.mjs), no built-in
// tools, no settings, hooks or plugins from the user's config, nothing saved to disk.
import path from 'node:path';

import { lineReader } from './bridge.mjs';

const SERVER = 'talk';
const shimPath = path.join(path.dirname(new URL(import.meta.url).pathname), 'mcp-shim.mjs');

/** The command line (tests read it). */
export function claudeArgs({ model, effort, instructions, socketPath, node = process.execPath }) {
  const mcp = { mcpServers: { [SERVER]: { command: node, args: [shimPath], env: { AGENT_TALK_SOCKET: socketPath, AGENT_TALK_SERVER: SERVER } } } };
  return [
    '-p',
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--verbose',
    '--include-partial-messages',
    '--no-session-persistence',
    '--setting-sources', '',
    '--tools', '',
    '--strict-mcp-config',
    '--mcp-config', JSON.stringify(mcp),
    '--allowedTools', `mcp__${SERVER}`,
    '--system-prompt', instructions,
    ...(model ? ['--model', model] : []),
    ...(effort ? ['--effort', effort] : []),
  ];
}

const toolName = (n) => String(n ?? '').replace(new RegExp(`^mcp__${SERVER}__`), '');

export function startClaude({ bin = 'claude', model, effort, instructions, socketPath, cwd, env, spawn, emit }) {
  const child = spawn(bin, claudeArgs({ model, effort, instructions, socketPath }), { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
  let current = null; // { resolve, text }
  let stderr = '';
  let seq = 0;
  child.stderr.on('data', (d) => (stderr = (stderr + d).slice(-4000)));
  child.stdout.on(
    'data',
    lineReader((line) => {
      let m;
      try {
        m = JSON.parse(line);
      } catch {
        return;
      }
      if (m.type === 'stream_event') {
        const ev = m.event;
        if (ev?.type === 'content_block_delta' && ev.delta?.type === 'text_delta' && ev.delta.text) emit({ type: 'delta', text: ev.delta.text });
        else if (ev?.type === 'content_block_start' && ev.content_block?.type === 'tool_use') emit({ type: 'tool-start', name: toolName(ev.content_block.name) });
        return;
      }
      if (m.type === 'assistant') {
        for (const c of m.message?.content ?? []) if (c.type === 'tool_use') emit({ type: 'tool', name: toolName(c.name), args: c.input ?? {} });
        return;
      }
      if (m.type === 'result' && current) {
        const done = current;
        current = null;
        done.resolve(m.is_error ? { error: (typeof m.result === 'string' && m.result) || m.subtype || 'the turn failed' } : { text: typeof m.result === 'string' ? m.result : '' });
      }
    }),
  );
  const exited = new Promise((resolve) => child.on('close', (code) => resolve(code)));
  child.on('error', (err) => (stderr += `\n${err.message}`));
  exited.then((code) => {
    current?.resolve({ error: `claude exited (${code})${stderr.trim() ? `: ${stderr.trim().split('\n').pop()}` : ''}` });
    current = null;
    emit({ type: 'exit', code, stderr });
  });
  child.stdin.on('error', () => {});
  return {
    // The process reads stdin at once; its MCP servers connect before the first turn runs.
    ready: Promise.resolve(),
    turn(text) {
      return new Promise((resolve) => {
        current = { resolve };
        child.stdin.write(`${JSON.stringify({ type: 'user', message: { role: 'user', content: text } })}\n`);
      });
    },
    interrupt() {
      child.stdin.write(`${JSON.stringify({ type: 'control_request', request_id: `int-${++seq}`, request: { subtype: 'interrupt' } })}\n`);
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
