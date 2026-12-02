// A pi extension (pi -e <this file>) that registers the tool bridge's tools (bridge.mjs, at
// $AGENT_TALK_SOCKET) as pi tools. pi validates arguments as plain JSON Schema, so the bridge's
// schemas go through unchanged.
import { connectBridge } from './bridge.mjs';

export default async function (pi) {
  const socketPath = process.env.AGENT_TALK_SOCKET;
  if (!socketPath) return;
  const bridge = connectBridge(socketPath);
  for (const t of await bridge.list()) {
    pi.registerTool({
      name: t.name,
      label: t.name,
      description: t.description,
      parameters: t.inputSchema,
      async execute(_id, params) {
        const r = await bridge.call(t.name, params ?? {});
        if (r.isError) throw new Error(r.text);
        return { content: [{ type: 'text', text: r.text ?? '' }], details: {} };
      },
    });
  }
}
