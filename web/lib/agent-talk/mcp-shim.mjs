#!/usr/bin/env node
// A stdio MCP server that forwards to the tool bridge (bridge.mjs) at $AGENT_TALK_SOCKET. The agent
// CLI starts it from its --mcp-config; it holds no tools of its own, so the host process can change
// them without touching the agent. JSON-RPC over stdio, written by hand (no dependencies).
import { connectBridge, lineReader } from './bridge.mjs';

const socketPath = process.env.AGENT_TALK_SOCKET;
const name = process.env.AGENT_TALK_SERVER || 'talk';
const instructions = process.env.AGENT_TALK_INSTRUCTIONS || undefined;
if (!socketPath) {
  process.stderr.write('mcp-shim: AGENT_TALK_SOCKET is not set\n');
  process.exit(2);
}
const bridge = connectBridge(socketPath);
const out = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);

process.stdin.on(
  'data',
  lineReader(async (line) => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    const reply = (result) => out({ jsonrpc: '2.0', id: msg.id, result });
    try {
      if (msg.method === 'initialize') {
        return reply({ protocolVersion: msg.params?.protocolVersion ?? '2025-06-18', serverInfo: { name, version: '1.0.0' }, capabilities: { tools: {} }, ...(instructions ? { instructions } : {}) });
      }
      if (msg.method === 'tools/list') return reply({ tools: await bridge.list() });
      if (msg.method === 'tools/call') {
        const r = await bridge.call(msg.params?.name, msg.params?.arguments ?? {});
        return reply({ content: [{ type: 'text', text: r.text ?? '' }], ...(r.isError ? { isError: true } : {}) });
      }
      if (msg.method === 'ping') return reply({});
      if (msg.id !== undefined) out({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `method not found: ${msg.method}` } });
    } catch (err) {
      if (msg.id !== undefined) out({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: err?.message ?? String(err) } });
    }
  }),
);
process.stdin.on('end', () => process.exit(0));
