// pi, headless: `pi --mode rpc` (JSONL commands and events), one process per conversation, nothing
// saved. No built-in tools, MCP servers, skills, context files or the user's extensions: only the
// host's tools, through pi-extension.mjs.
import path from 'node:path';

import { lineReader } from './bridge.mjs';

const extPath = path.join(path.dirname(new URL(import.meta.url).pathname), 'pi-extension.mjs');

export function piArgs({ model, thinking = 'off', instructions }) {
  return [
    '--mode', 'rpc',
    '--no-session',
    '--no-mcp',
    '--no-builtin-tools',
    '--no-extensions', '-e', extPath,
    '--no-skills',
    '--no-context-files',
    '--no-prompt-templates',
    '--no-themes',
    '--offline',
    ...(thinking ? ['--thinking', thinking] : []),
    ...(model ? ['--model', model] : []),
    '--system-prompt', instructions,
  ];
}

export function startPi({ bin = 'pi', model, thinking, instructions, cwd, env, spawn, emit }) {
  const child = spawn(bin, piArgs({ model, thinking, instructions }), { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  let seq = 0;
  let current = null; // { resolve, text, error }
  child.stderr.on('data', (d) => (stderr = (stderr + d).slice(-4000)));
  child.stdin.on('error', () => {});
  const write = (m) => child.stdin.writable && child.stdin.write(`${JSON.stringify(m)}\n`);
  child.stdout.on(
    'data',
    lineReader((line) => {
      let m;
      try {
        m = JSON.parse(line);
      } catch {
        return;
      }
      if (m.type === 'message_update') {
        const ev = m.assistantMessageEvent;
        if (ev?.type === 'text_delta' && ev.delta) {
          emit({ type: 'delta', text: ev.delta });
          if (current) current.text += ev.delta;
        }
      } else if (m.type === 'tool_execution_start') emit({ type: 'tool', name: m.toolName, args: m.args ?? {} });
      else if (m.type === 'message_end' && m.message?.role === 'assistant' && m.message.errorMessage && current) current.error = m.message.errorMessage;
      else if (m.type === 'response' && m.command === 'prompt' && current) {
        if (!m.success) {
          const done = current;
          current = null;
          done.resolve({ error: m.error ?? 'pi refused the prompt' });
        } else if (m.data?.disposition === 'handled') {
          const done = current;
          current = null;
          done.resolve({ text: '' });
        }
      } else if (m.type === 'agent_settled' && current) {
        const done = current;
        current = null;
        done.resolve(done.error ? { error: done.error } : { text: done.text });
      }
    }),
  );
  const exited = new Promise((resolve) => child.on('close', (code) => resolve(code)));
  child.on('error', (err) => (stderr += `\n${err.message}`));
  exited.then((code) => {
    current?.resolve({ error: `pi exited (${code})${stderr.trim() ? `: ${stderr.trim().split('\n').pop()}` : ''}` });
    current = null;
    emit({ type: 'exit', code, stderr });
  });
  return {
    ready: Promise.resolve(),
    turn(text) {
      return new Promise((resolve) => {
        current = { resolve, text: '', error: null };
        write({ id: `p${++seq}`, type: 'prompt', message: text });
      });
    },
    interrupt() {
      write({ id: `a${++seq}`, type: 'abort' });
    },
    close() {
      try {
        child.stdin.end();
      } catch {}
      setTimeout(() => child.kill('SIGTERM'), 3000).unref?.();
    },
    exited,
  };
}
