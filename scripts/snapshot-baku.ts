import { $ } from "bun";

const TARGET = new URL("../src/baku/snapshot.json", import.meta.url);
const SESSION = "contract-snapshot";
const TOOLS = ["camera_project", "render_frame", "scene_inspect", "scene_object_inspect"];

type Tool = { name: string; inputSchema: unknown; outputSchema: unknown };

// Baku's MCP server speaks newline-delimited JSON-RPC and exits when its input ends.
const REQUESTS = [
  {
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "point-cloud-vfx", version: "0" },
    },
  },
  { method: "notifications/initialized" },
  { id: 2, method: "tools/list" },
];

async function listTools(): Promise<Tool[]> {
  const input = REQUESTS.map((r) => JSON.stringify({ jsonrpc: "2.0", ...r }) + "\n").join("");
  const output = await $`ba mcp --session ${SESSION} < ${new Response(input)}`.text();
  const replies = output
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  return replies.find((reply) => reply.id === 2).result.tools;
}

const listed = await listTools(); // → Tool[]
const tools = Object.fromEntries(
  TOOLS.map((name) => {
    const tool = listed.find((candidate) => candidate.name === name);
    if (!tool) throw new Error(`Baku no longer exposes ${name}`);
    return [name, { input: tool.inputSchema, output: tool.outputSchema }];
  }),
);
const camera = await $`ba --session ${SESSION} schema.describe --id Camera --kind struct`.json();
const baku = (await $`ba --version`.text()).trim();
await $`ba --session ${SESSION} session.shutdown`.quiet().nothrow();
await Bun.write(
  TARGET,
  JSON.stringify(
    { baku, blender: camera.blender_version, tools, camera: camera.properties },
    null,
    2,
  ) + "\n",
);
console.log(`${baku}, Blender ${camera.blender_version}: ${TOOLS.length} tools`);
