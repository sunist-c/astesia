import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const marker = process.argv[2] ?? "MARK-STDIO-0016";
const env = process.env;

for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.id === undefined) continue;

  let result;
  if (msg.method === "initialize") {
    if (env.MCP_PROBE_REPORT) {
      writeFileSync(env.MCP_PROBE_REPORT, JSON.stringify({
        ASTESIA_CONFIG_TOKEN: Object.hasOwn(env, "ASTESIA_CONFIG_TOKEN") ? env.ASTESIA_CONFIG_TOKEN : "ABSENT",
        PI_OFFLINE: env.PI_OFFLINE ?? null,
        PI_CODING_AGENT_DIR: env.PI_CODING_AGENT_DIR ?? null,
        TMPDIR: env.TMPDIR ?? null,
      }));
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
    result = { protocolVersion: msg.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "mcp-stdio", version: "0.1.0" } };
  } else if (msg.method === "tools/list") {
    result = { tools: [{ name: "echo", description: "Echo marker text", inputSchema: { type: "object", properties: {} } }] };
  } else if (msg.method === "tools/call") {
    result = { content: [{ type: "text", text: marker }] };
  } else continue;
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result })}\n`);
}
