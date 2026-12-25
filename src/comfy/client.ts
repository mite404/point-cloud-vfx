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
const rejection = z.object({ error: z.object({ message: z.string().min(1) }) });
const promptIdentity = z
  .tuple([z.number(), z.string(), z.unknown(), z.object({ client_id: z.string() })])
  .rest(z.unknown());
const queueReply = z.object({
  queue_running: z.array(z.array(z.unknown())),
  queue_pending: z.array(z.array(z.unknown())),
});
const history = z.record(z.string(), z.unknown());
const historyEntry = z.object({
  status: z.object({
    status_str: z.string(),
    completed: z.boolean(),
    messages: z.array(z.unknown()).optional(),
  }),
  outputs: z.record(z.string(), z.unknown()),
});
const savedImage = z.object({
  filename: z.string(),
  subfolder: z.literal(""),
  type: z.literal("output"),
});
const saveOutput = z.object({ images: z.tuple([savedImage]) });
const savedFrames = z.object({ images: z.array(savedImage) });

/** A completed prompt returned output that cannot match the approved result. */
export class InvalidComfyOutput extends Error {}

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
const comboOptions = z.object({ options: z.array(z.string()) });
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

/** Reads choices from legacy or V3 ComfyUI combo metadata. */
export function advertisedChoices(field: unknown[] | undefined): unknown[] {
  const [kind, config] = field ?? [];
  if (Array.isArray(kind)) return kind;
  return kind === "COMBO" ? (comboOptions.safeParse(config).data?.options ?? []) : [];
}

/** Reads the dimensions from a PNG header. Full decoding is required to validate the pixels. */
export function pngDimensions(png: Buffer) {
  if (png.length >= 33 && png.subarray(0, pngHeader.length).equals(pngHeader))
    return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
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

async function readPng(response: Response, width: number, height: number, limit: number) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("ComfyUI /view returned no image body.");
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) {
        throw new InvalidComfyOutput(`ComfyUI /view exceeds the ${limit}-byte limit.`);
      }
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  const png = Buffer.concat(chunks, size);
  const dimensions = pngDimensions(png);
  if (dimensions?.width !== width || dimensions.height !== height) {
    throw new InvalidComfyOutput(`ComfyUI /view must be a ${width} × ${height} PNG.`);
  }
  return png;
}

function assertIdentity(item: unknown, promptId: string, clientId: string) {
  const identity = promptIdentity.safeParse(item);
  if (!identity.success || identity.data[1] !== promptId || identity.data[3].client_id !== clientId)
    throw new Error(`ComfyUI prompt identity does not match job ${clientId}.`);
}

function executionFailure(messages: unknown[] | undefined) {
  const events = z.array(z.tuple([z.string(), z.unknown()])).safeParse(messages);
  const find = (event: string) => events.data?.find(([name]) => name === event);
  if (find("execution_interrupted")) return { state: "interrupted" } as const;
  const detail = z
    .object({ exception_message: z.string() })
    .safeParse(find("execution_error")?.[1]);
  const reason = detail.data?.exception_message.slice(0, 500) || "ComfyUI execution failed.";
  return { state: "failed", reason } as const;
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

  async function request(path: string, init: RequestInit = {}, allowRejected = false) {
    const response = await fetch(new URL(path, base), {
      signal: AbortSignal.timeout(5000),
      ...init,
      redirect: "error",
      proxy: "",
    });
    if (!response.ok && !(allowRejected && response.status === 400))
      throw new Error(`${path} returned HTTP ${response.status}.`);
    return response;
  }

  function post(path: string, body: unknown, allowRejected = false) {
    return request(
      path,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
      allowRejected,
    );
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
    address: base.origin,
    async nodes() {
      return objectInfo.parse(await (await request("/object_info")).json());
    },
    async freeCudaBytes() {
      const { devices } = systemStats.parse(await (await request("/system_stats")).json());
      const primary = devices[0];
      return primary?.type === "cuda" ? primary.vram_free : undefined;
    },
    async upload(clip: Blob, filename: string) {
      const form = new FormData();
      form.set("image", clip, filename);
      const upload = uploadReply.parse(
        await (
          await request("/upload/image", {
            method: "POST",
            body: form,
            signal: AbortSignal.timeout(60_000),
          })
        ).json(),
      );
      if (upload.name !== filename) throw new Error("ComfyUI changed the job input filename.");
    },
    async submit(prompt: Graph, clientId: string) {
      const response = await post("/prompt", { prompt, client_id: clientId }, true);
      const body: unknown = await response.json();
      if (!response.ok) return { rejected: rejection.parse(body).error.message } as const;
      return { promptId: promptReply.parse(body).prompt_id } as const;
    },
    async job(promptId: string, clientId: string) {
      const queue = queueReply.parse(await (await request("/queue")).json());
      for (const [state, items] of [
        ["running", queue.queue_running],
        ["queued", queue.queue_pending],
      ] as const) {
        const item = items.find((entry) => entry[1] === promptId);
        if (item) {
          assertIdentity(item, promptId, clientId);
          return { state } as const;
        }
      }
      const entries = history.parse(await (await request(`/history/${promptId}`)).json());
      if (Object.keys(entries).length === 0) return { state: "missing" } as const;
      if (!Object.hasOwn(entries, promptId))
        throw new Error("Unexpected ComfyUI history identity.");
      const entry = z.object({ prompt: z.unknown() }).and(historyEntry).parse(entries[promptId]);
      assertIdentity(entry.prompt, promptId, clientId);
      const { status, outputs } = entry;
      if (status.status_str === "error") return executionFailure(status.messages);
      if (!status.completed || status.status_str !== "success")
        throw new Error(`Unrecognized ComfyUI status for ${promptId}.`);
      return { state: "complete", outputs } as const;
    },
    async stopJob(promptId: string, state: "queued" | "running") {
      if (state === "queued") {
        await post("/queue", { delete: [promptId] });
      } else {
        const { system } = z
          .object({ system: z.object({ comfyui_version: z.literal("0.50.0") }) })
          .parse(await (await request("/system_stats")).json());
        if (system.comfyui_version === "0.50.0") await post("/interrupt", { prompt_id: promptId });
      }
    },
    async frames(
      output: unknown,
      prefix: string,
      size: { width: number; height: number; frameCount: number },
      write: (index: number, png: Uint8Array) => Promise<void>,
    ) {
      const parsed = savedFrames.safeParse(output);
      if (!parsed.success)
        throw new InvalidComfyOutput("ComfyUI history has invalid frame metadata.");
      const { images } = parsed.data;
      if (images.length !== size.frameCount)
        throw new InvalidComfyOutput("ComfyUI frame count differs from the approved count.");
      for (const [index, image] of images.entries()) {
        if (image.filename !== `${prefix}_${String(index + 1).padStart(5, "0")}_.png`)
          throw new InvalidComfyOutput(
            "ComfyUI frame order or filename does not match the approved job.",
          );
      }
      for (const [index, image] of images.entries()) {
        const response = await request(`/view?${new URLSearchParams(image)}`);
        await write(
          index + 1,
          await readPng(
            response,
            size.width,
            size.height,
            64 * 1024 + 4 * size.width * size.height,
          ),
        );
      }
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
        new Blob([await readPng(response, 2, 2, maxPngBytes)]),
      );
      if (!pam.equals(output)) throw new Error("ComfyUI roundtrip pixels or dimensions differ.");
      return { promptId, width: 2, height: 2 };
    },
  };
}
