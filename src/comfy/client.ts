import { z } from "zod";
import { probeCommand } from "../subprocess.ts";

const nodeInputs = z.record(z.string(), z.array(z.unknown()));
const objectInfo = z.record(
  z.string(),
  z.object({
    input: z.object({ required: nodeInputs.optional(), optional: nodeInputs.optional() }),
    output: z.array(z.string()).optional(),
  }),
);
const systemStats = z.object({
  devices: z.array(z.object({ type: z.string(), vram_free: z.number().nonnegative() })),
});
const uploadReply = z.object({
  name: z.string(),
  subfolder: z.literal(""),
  type: z.literal("input"),
});
const promptReply = z.object({
  prompt_id: z.string().regex(/^[\w-]+$/),
  node_errors: z.record(z.string(), z.never()),
});
const historyEntry = z.object({
  status: z.object({ status_str: z.string(), completed: z.boolean() }),
  outputs: z.record(z.string(), z.unknown()),
});
const saveOutput = z.object({
  images: z.tuple([
    z.object({ filename: z.string(), subfolder: z.literal(""), type: z.literal("output") }),
  ]),
});

export type NodeSchemas = z.infer<typeof objectInfo>;
export type Graph = Record<
  string,
  { class_type: string; inputs: Record<string, unknown>; _meta?: { title: string } }
>;

const autogrow = z.object({
  template: z.object({
    prefix: z.string(),
    min: z.int().nonnegative(),
    max: z.number().int().positive(),
    input: z.object({ required: nodeInputs }),
  }),
});
const numericBounds = z.object({ min: z.number().optional(), max: z.number().optional() });
const pngHeader = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const maxPngBytes = 64 * 1024;

const testGraph = {
  "1": { class_type: "LoadImage", inputs: { image: "" } },
  "2": { class_type: "SaveImage", inputs: { images: ["1", 0], filename_prefix: "" } },
};
const pam = Buffer.concat([
  Buffer.from("P7\nWIDTH 2\nHEIGHT 2\nDEPTH 4\nMAXVAL 255\nTUPLTYPE RGB_ALPHA\nENDHDR\n"),
  Buffer.from([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 9, 27, 81, 255]),
]);

function schemaInput(schema: NodeSchemas[string], name: string) {
  const inputs = { ...schema.input.required, ...schema.input.optional };
  if (Object.hasOwn(inputs, name)) return inputs[name];
  const [, group, slot] = /^([^.]+)\.([^.]+)$/.exec(name) ?? [];
  if (!group || !slot) return;
  const [kind, config] = inputs[group] ?? [];
  if (kind !== "COMFY_AUTOGROW_V3") return;
  const spec = autogrow.safeParse(config);
  if (spec.success && generatedSlot(spec.data.template, slot)) {
    return Object.values(spec.data.template.input.required)[0];
  }
}

function generatedSlot({ prefix, max }: { prefix: string; max: number }, slot: string) {
  if (!slot.startsWith(prefix)) return false;
  const index = slot.slice(prefix.length);
  return /^(0|[1-9]\d*)$/.test(index) && Number(index) < max;
}

function connectionType(nodes: NodeSchemas, graph: Graph, link: unknown[]) {
  const [source, index] = link;
  if (typeof source !== "string" || typeof index !== "number") return;
  const node = graph[source];
  if (node) return nodes[node.class_type]?.output?.[index];
}

function hasRequiredInput(
  inputs: Graph[string]["inputs"],
  name: string,
  [kind, config]: unknown[],
) {
  if (kind !== "COMFY_AUTOGROW_V3") return Object.hasOwn(inputs, name);
  const spec = autogrow.safeParse(config);
  if (!spec.success) return false;
  const template = spec.data.template;
  const prefix = `${name}.`;
  const count = Object.keys(inputs).filter(
    (key) => key.startsWith(prefix) && generatedSlot(template, key.slice(prefix.length)),
  ).length;
  return count >= template.min;
}

function numericInput(kind: "INT" | "FLOAT", config: unknown, value: unknown) {
  if (typeof value !== "number" || !Number.isFinite(value)) return false;
  if (kind === "INT" && !Number.isInteger(value)) return false;
  const bounds = numericBounds.safeParse(config ?? {});
  if (!bounds.success) return false;
  const { min = -Infinity, max = Infinity } = bounds.data;
  return value >= min && value <= max;
}

function literalInput([kind, config]: unknown[], value: unknown) {
  switch (kind) {
    case "INT":
    case "FLOAT":
      return numericInput(kind, config, value);
    case "STRING":
    case "COMFY_DYNAMICCOMBO_V3":
      return typeof value === "string";
    case "BOOLEAN":
      return typeof value === "boolean";
    default:
      return (
        (Array.isArray(kind) || kind === "COMBO") &&
        ["string", "number", "boolean"].includes(typeof value)
      );
  }
}

function inputIssue(
  nodes: NodeSchemas,
  graph: Graph,
  input: string,
  value: unknown,
  field: unknown[] | undefined,
) {
  if (!field) return `Missing input ${input}`;
  if (Array.isArray(value)) {
    if ((connectionType(nodes, graph, value) ?? null) !== field[0])
      return `Incompatible connection ${input}`;
  } else if (!literalInput(field, value)) {
    return `Invalid literal ${input}: ${JSON.stringify(value)}`;
  }
}

/** Lists missing classes or inputs and incompatible connections or literals in a prompt graph. */
export function graphIssues(nodes: NodeSchemas, graph: Graph) {
  const issues = new Set<string>();
  for (const { class_type: type, inputs } of Object.values(graph)) {
    const schema = nodes[type];
    if (!Object.hasOwn(nodes, type) || !schema) {
      issues.add(`Missing node class: ${type}`);
      continue;
    }
    for (const [name, field] of Object.entries(schema.input.required ?? {})) {
      if (!hasRequiredInput(inputs, name, field))
        issues.add(`Missing required input ${type}.${name}`);
    }
    for (const [input, value] of Object.entries(inputs)) {
      const issue = inputIssue(nodes, graph, `${type}.${input}`, value, schemaInput(schema, input));
      if (issue) issues.add(issue);
    }
  }
  return [...issues].sort();
}

async function readProbePng(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("ComfyUI /view returned no image body.");
  const png = Buffer.alloc(maxPngBytes);
  let offset = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (offset + value.length > png.length) {
        throw new Error(`ComfyUI /view exceeds the ${maxPngBytes}-byte limit.`);
      }
      png.set(value, offset);
      offset += value.length;
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  if (
    offset < 33 ||
    !png.subarray(0, pngHeader.length).equals(pngHeader) ||
    png.readUInt32BE(16) !== 2 ||
    png.readUInt32BE(20) !== 2
  ) {
    throw new Error("ComfyUI /view must be a 2 × 2 PNG.");
  }
  return new Blob([png.subarray(0, offset)]);
}

/**
 * Creates a ComfyUI client that never follows redirects or sends requests outside loopback.
 * @throws On a non-loopback origin or when a request fails or returns an invalid reply.
 */
export function comfyClient(address: string) {
  const parsed = URL.parse(address);
  if (
    !parsed ||
    !["http:", "https:"].includes(parsed.protocol) ||
    parsed.username ||
    parsed.password ||
    parsed.pathname !== "/" ||
    parsed.search ||
    parsed.hash ||
    !/^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(parsed.hostname)
  ) {
    throw new Error("COMFYUI_URL must be a loopback HTTP(S) origin.");
  }
  const base = parsed;
  if (base.hostname === "localhost") base.hostname = "127.0.0.1";

  async function request(path: string, init: RequestInit = {}) {
    const response = await fetch(new URL(path, base), {
      signal: AbortSignal.timeout(5000),
      ...init,
      redirect: "error",
      proxy: "",
    });
    if (!response.ok) throw new Error(`${path} returned HTTP ${response.status}.`);
    return response;
  }

  async function waitForImage(promptId: string, signal: AbortSignal) {
    while (!signal.aborted) {
      const entries = z
        .record(z.string(), z.unknown())
        .parse(await (await request(`/history/${promptId}`, { signal })).json());
      if (Object.hasOwn(entries, promptId)) {
        const { status, outputs } = historyEntry.parse(entries[promptId]);
        if (status.status_str === "error")
          throw new Error(`ComfyUI execution failed for prompt ${promptId}.`);
        if (status.completed && status.status_str === "success")
          return saveOutput.parse(outputs["2"]).images[0];
      }
      await Bun.sleep(100);
    }
    throw new Error(`ComfyUI timed out waiting for prompt ${promptId}.`);
  }

  return {
    async nodes() {
      return objectInfo.parse(await (await request("/object_info")).json());
    },
    async freeCudaBytes() {
      const { devices } = systemStats.parse(await (await request("/system_stats")).json());
      const primary = devices[0];
      return primary?.type === "cuda" ? primary.vram_free : undefined;
    },
    async roundtrip(nodes: NodeSchemas, timeout = 12_000) {
      const issues = graphIssues(nodes, testGraph);
      if (issues.length) throw new Error(issues.join("; "));

      const png = await probeCommand(
        [
          "ffmpeg",
          "-v",
          "error",
          "-f",
          "image2pipe",
          "-c:v",
          "pam",
          "-i",
          "pipe:0",
          "-frames:v",
          "1",
          "-threads",
          "1",
          "-f",
          "image2pipe",
          "-c:v",
          "png",
          "pipe:1",
        ],
        5000,
        new Blob([pam]),
      );
      const prefix = `preflight-${crypto.randomUUID()}`;
      const filename = `${prefix}.png`;
      const form = new FormData();
      form.set("image", new Blob([png], { type: "image/png" }), filename);
      const signal = AbortSignal.timeout(timeout);
      const upload = uploadReply.parse(
        await (await request("/upload/image", { method: "POST", body: form, signal })).json(),
      );
      if (upload.name !== filename)
        throw new Error("ComfyUI changed the preflight input filename.");

      const prompt = {
        "1": { ...testGraph["1"], inputs: { image: filename } },
        "2": { ...testGraph["2"], inputs: { images: ["1", 0], filename_prefix: prefix } },
      };
      const { prompt_id: promptId } = promptReply.parse(
        await (
          await request("/prompt", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ prompt }),
            signal,
          })
        ).json(),
      );

      const image = await waitForImage(promptId, signal);
      if (!new RegExp(`^${prefix}_\\d+_\\.png$`).test(image.filename)) {
        throw new Error(`Unexpected image filename for prompt ${promptId}.`);
      }
      const response = await request(`/view?${new URLSearchParams(image)}`, { signal });
      const output = await probeCommand(
        [
          "ffmpeg",
          "-v",
          "error",
          "-protocol_whitelist",
          "pipe",
          "-f",
          "png_pipe",
          "-i",
          "pipe:0",
          "-frames:v",
          "1",
          "-threads",
          "1",
          "-f",
          "image2pipe",
          "-c:v",
          "pam",
          "-pix_fmt",
          "rgba",
          "pipe:1",
        ],
        5000,
        await readProbePng(response),
      );
      if (!pam.equals(output)) throw new Error("ComfyUI roundtrip pixels or dimensions differ.");
      return { promptId, width: 2, height: 2 };
    },
  };
}
