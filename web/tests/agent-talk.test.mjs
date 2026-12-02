// agent-talk (lib/agent-talk/): the tool bridge and the MCP shim over a real unix socket, each agent's
// command line, and a conversation's life with a fake Claude process (warm-up, events, timings, the
// text dropped after a pointing tool). No agent is started.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { connectBridge, lineReader, startToolBridge } from '../lib/agent-talk/bridge.mjs';
import { claudeArgs } from '../lib/agent-talk/claude.mjs';
import { codexArgs, pickFastModel, userMcpServers } from '../lib/agent-talk/codex.mjs';
import { AGENTS, CONVERSATION, agentsAvailable, createTalk } from '../lib/agent-talk/index.mjs';
import { piArgs } from '../lib/agent-talk/pi.mjs';

const TOOLS = [
  { name: 'echo', description: 'echo', inputSchema: { type: 'object', properties: { x: { type: 'string' } } }, run: async ({ x }) => ({ got: x }) },
  { name: 'boom', description: 'fails', run: async () => { throw new Error('nope'); } },
  { name: 'show', description: 'points', pointer: true, run: async () => 'moved' },
];

test('lineReader splits on LF only (not U+2028) and across chunks', () => {
  const lines = [];
  const feed = lineReader((l) => lines.push(l));
  feed('{"a":"x y"}\n{"b"');
  feed(':1}\r\n\n');
  assert.deepEqual(lines, ['{"a":"x y"}', '{"b":1}']);
});

test('the bridge serves the tools on a private socket; errors are results, not crashes', async (t) => {
  const calls = [];
  const b = await startToolBridge(TOOLS, { onCall: (c) => calls.push(c) });
  t.after(() => b.close());
  assert.equal(fs.statSync(b.dir).mode & 0o777, 0o700);
  const c = connectBridge(b.socketPath);
  t.after(() => c.close());
  assert.deepEqual((await c.list()).map((x) => x.name), ['echo', 'boom', 'show']);
  assert.deepEqual((await c.list())[1].inputSchema, { type: 'object', properties: {} });
  assert.deepEqual(await c.call('echo', { x: 'hi' }), { id: 3, text: '{"got":"hi"}', isError: false });
  assert.equal((await c.call('boom', {})).isError, true);
  assert.match((await c.call('nope', {})).text, /no tool nope/);
  assert.deepEqual(calls.map((x) => [x.name, x.ok]), [['echo', true], ['boom', false]]);
});

test('the MCP shim answers initialize, tools/list and tools/call from the bridge', async (t) => {
  const b = await startToolBridge(TOOLS);
  t.after(() => b.close());
  const child = spawn(process.execPath, [new URL('../lib/agent-talk/mcp-shim.mjs', import.meta.url).pathname], { env: { ...process.env, AGENT_TALK_SOCKET: b.socketPath }, stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => child.kill());
  const got = new Map();
  child.stdout.on('data', lineReader((l) => { const m = JSON.parse(l); got.get(m.id)?.(m); }));
  const rpc = (id, method, params) => new Promise((r) => { got.set(id, r); child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`); });
  assert.equal((await rpc(1, 'initialize', { protocolVersion: '2025-06-18' })).result.serverInfo.name, 'talk');
  assert.deepEqual((await rpc(2, 'tools/list', {})).result.tools.map((x) => x.name), ['echo', 'boom', 'show']);
  assert.deepEqual((await rpc(3, 'tools/call', { name: 'echo', arguments: { x: 'a' } })).result, { content: [{ type: 'text', text: '{"got":"a"}' }] });
  assert.equal((await rpc(4, 'tools/call', { name: 'boom', arguments: {} })).result.isError, true);
  assert.equal((await rpc(5, 'nope', {})).error.code, -32601);
});

test('command lines: only the host tools, nothing from the user config, nothing saved', () => {
  const c = claudeArgs({ model: 'sonnet', instructions: 'SYS', socketPath: '/s.sock', node: '/bin/node' });
  for (const f of ['--no-session-persistence', '--strict-mcp-config', '--input-format', '--include-partial-messages']) assert.ok(c.includes(f), f);
  assert.equal(c[c.indexOf('--tools') + 1], '');
  assert.equal(c[c.indexOf('--setting-sources') + 1], '');
  assert.equal(c[c.indexOf('--allowedTools') + 1], 'mcp__talk');
  assert.equal(JSON.parse(c[c.indexOf('--mcp-config') + 1]).mcpServers.talk.env.AGENT_TALK_SOCKET, '/s.sock');
  const p = piArgs({ model: 'openai/x', instructions: 'SYS' });
  for (const f of ['--no-session', '--no-mcp', '--no-builtin-tools', '--no-extensions', '--no-context-files']) assert.ok(p.includes(f), f);
  assert.match(p[p.indexOf('-e') + 1], /pi-extension\.mjs$/);

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-home-'));
  fs.writeFileSync(path.join(home, 'config.toml'), '[mcp_servers.grafana]\ncommand = "x"\n[mcp_servers.grafana.env]\nA="1"\n[mcp_servers."my.server"]\nurl="u"\n');
  assert.deepEqual(userMcpServers({ CODEX_HOME: home }), ['grafana', 'my.server']);
  const a = codexArgs({ env: { CODEX_HOME: home } });
  assert.ok(a.includes('mcp_servers.grafana.enabled=false'));
  assert.ok(a.includes('mcp_servers."my.server".enabled=false'));
  assert.ok(a.includes('features.shell_tool=false'));
  fs.rmSync(home, { recursive: true, force: true });
  assert.equal(pickFastModel([{ id: 'gpt-big' }, { id: 'gpt-luna' }]), 'gpt-luna');
  assert.equal(pickFastModel([{ id: 'gpt-big' }]), null);
});

test('agentsAvailable finds binaries on PATH or at a given path', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bins-'));
  fs.writeFileSync(path.join(dir, 'claude'), '#!/bin/sh\n', { mode: 0o755 });
  const have = agentsAvailable({ env: { PATH: dir }, bins: { pi: path.join(dir, 'missing') } });
  assert.equal(have.claude, path.join(dir, 'claude'));
  assert.equal(have.codex, null);
  assert.equal(have.pi, null);
  fs.rmSync(dir, { recursive: true, force: true });
});

/** A fake `claude -p` stream-json process: answers each user line with a scripted turn. */
function fakeClaude(script) {
  const spawned = [];
  const spawnFn = (bin, args, opts) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    const out = (m) => child.stdout.emit('data', `${JSON.stringify(m)}\n`);
    let turn = 0;
    child.stdin = {
      writable: true,
      on() {},
      end() { setImmediate(() => child.emit('close', 0)); },
      write(line) {
        const m = JSON.parse(line);
        if (m.type !== 'user') return true;
        const steps = script(turn++, m.message.content);
        setImmediate(() => {
          for (const s of steps) {
            if (s.text) out({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: s.text } } });
            if (s.tool) out({ type: 'assistant', message: { content: [{ type: 'tool_use', name: `mcp__talk__${s.tool}`, input: s.args ?? {} }] } });
          }
          out({ type: 'result', result: steps.filter((s) => s.text).map((s) => s.text).join('') });
        });
        return true;
      },
    };
    child.kill = () => {};
    spawned.push({ bin, args, opts, child });
    return child;
  };
  return { spawned, spawnFn };
}

test('a conversation: warm-up hidden, then events and timings per turn; text after a pointer is dropped', async (t) => {
  const sent = [];
  const { spawned, spawnFn } = fakeClaude((turn, text) => {
    sent.push(text);
    if (turn === 0) return [{ text: 'ready' }];
    if (turn === 1) return [{ text: 'It talks to the API.' }, { tool: 'show', args: { id: 'Api' } }, { text: ' It talks to the API, again.' }];
    return [{ tool: 'show', args: { id: 'Db' } }, { text: 'There.' }];
  });
  const events = [];
  const talk = createTalk({ agent: 'claude', instructions: 'About a map.', tools: TOOLS, spawn: spawnFn, onEvent: (e) => events.push(e) });
  t.after(() => talk.close());
  await talk.ready;
  assert.equal(talk.model, AGENTS.claude.model);
  const args = spawned[0].args;
  assert.ok(args[args.indexOf('--system-prompt') + 1].startsWith(CONVERSATION));
  assert.ok(args[args.indexOf('--system-prompt') + 1].endsWith('About a map.'));
  assert.ok(spawned[0].opts.env.AGENT_TALK_SOCKET);
  assert.ok(events.some((e) => e.type === 'warm'));
  assert.ok(!events.some((e) => e.type === 'delta'), 'the warm-up says nothing');

  const a = await talk.send('what does this talk to?');
  assert.equal(a.turn, 1);
  assert.equal(a.text, 'It talks to the API.');
  assert.ok(a.ms.ttft != null && a.ms.firstTool != null && a.ms.total >= 0);
  const b = await talk.send('and the db?');
  assert.equal(b.text, 'There.', 'a pointer before any text mutes nothing');
  assert.deepEqual(
    events.filter((e) => e.type !== 'status' && e.type !== 'warm').map((e) => e.type === 'turn' ? `${e.phase}${e.turn}` : e.type),
    ['start1', 'delta', 'tool', 'end1', 'start2', 'tool', 'delta', 'end2'],
  );
  assert.deepEqual(sent.slice(1), ['what does this talk to?', 'and the db?']);
  talk.close();
  assert.equal(events.at(-1).status, 'closed');
  await assert.rejects(talk.send('x'), /closed/);
});

test('unknown agent is refused', () => {
  assert.throws(() => createTalk({ agent: 'nope' }), /unknown agent/);
});
