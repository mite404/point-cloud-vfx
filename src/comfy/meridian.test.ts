import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import official from "../../experiments/meridian/graph.json";
import { comfyClient, type NodeSchemas } from "./client.ts";
import snapshot from "./meridian-object-info.json";

async function withShot(run: (root: string, settings: typeof shot) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "meridian-"));
  const settings = { ...shot, inputDir: join(root, "input"), assetsDir: join(root, "assets") };
  try {
    await mkdir(settings.inputDir);
    await mkdir(settings.assetsDir);
    for (const name of [shot.plate, shot.guide])
      await writeFile(join(settings.inputDir, name), "video");
    for (const frames of [73, 90])
      await writeFile(join(settings.assetsDir, `fixed_embed_${frames}.pt`), "fixture");
    await run(root, settings);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const shot = {
  width: 1920,
  height: 1080,
  frames: 73,
  plate: "plate.mov",
  guide: "guide.mp4",
  inputDir: "",
  assetsDir: "",
  seed: 42,
  outputPrefix: "take-a/native",
};

test.each([
  [
    1920,
    1080,
    73,
    1344,
    768,
    832,
    480,
    { route: "approved-gpu", amountMinor: 1265, currency: "AUD" },
  ],
  [1080, 1920, 90, 768, 1344, 480, 832, undefined],
  [
    1920,
    1080,
    90,
    1344,
    768,
    832,
    480,
    { route: "approved-local", amountMinor: 0, currency: "USD" },
  ],
] as const)(
  "dry run for %i × %i at %i frames",
  async (width, height, frames, w, h, cw, ch, generationEstimate) => {
    await withShot(async (root, settings) => {
      const args = { ...settings, width, height, frames, generationEstimate };
      const path = join(root, "settings.json");
      const output = join(root, "dry-run");
      await Bun.write(path, JSON.stringify(args));
      const process = Bun.spawnSync([processExec, "run", "meridian", path, output], {
        env: { ...Bun.env, COMFYUI_URL: "" },
      });
      expect(process.exitCode, process.stderr.toString()).toBe(0);
      const expected = structuredClone(official);
      expected.vsrc.inputs.file = args.plate;
      expected.vren.inputs.file = args.guide;
      Object.assign(expected.ref.inputs, { width: w, height: h, length: frames });
      expected.froz.inputs.assets_dir = args.assetsDir;
      expected.ks.inputs.seed = args.seed;
      expected.save.inputs.filename_prefix = `${args.outputPrefix}/movie`;
      expect(await Bun.file(join(output, "graph.json")).json()).toEqual({
        ...expected,
        png: {
          class_type: "SaveImage",
          inputs: { images: ["dec", 0], filename_prefix: `${args.outputPrefix}/frames` },
        },
      });
      expect(await Bun.file(join(output, "recipe.json")).json()).toMatchObject({
        inputs: {
          plate: args.plate,
          guide: args.guide,
          embedding: join(args.assetsDir, `fixed_embed_${frames}.pt`),
        },
        condition: { width: cw, height: ch },
        target: { width: w, height: h },
        frames,
        generationCost: generationEstimate
          ? { status: "estimated", ...generationEstimate }
          : { status: "unpriced" },
        outputs: { png: `${args.outputPrefix}/frames`, mp4: `${args.outputPrefix}/movie` },
      });
      expect(await readdir(output)).toEqual(["graph.json", "recipe.json"]);
    });
  },
);

const processExec = process.execPath;

test("rejects an unapproved length and paths that escape ComfyUI's roots", async () => {
  const { meridianGraph } = await import("./meridian.ts");
  await withShot(async (_root, settings) => {
    expect(() => meridianGraph({ ...settings, frames: 74 })).toThrow(/frames/);
    expect(() => meridianGraph({ ...settings, plate: "../plate.mov" })).toThrow(/plate/);
    expect(() => meridianGraph({ ...settings, guide: settings.plate })).toThrow(/guide/);
    expect(() => meridianGraph({ ...settings, outputPrefix: "../out" })).toThrow(/outputPrefix/);
  });
});

test("refuses altered recipes and unavailable local inputs", async () => {
  const { checkMeridianGraph, meridianGraph } = await import("./meridian.ts");
  await withShot(async (_root, settings) => {
    const graph = meridianGraph(settings).graph;
    for (const [node, input, value, message] of [
      ["ref", "ref_videos.ref_video_0", ["fren", 0], /ref_video_0/],
      ["vsrc", "file", settings.guide, /vsrc.*file/],
      ["unet", "unet_name", "minimax_h3_ref2va_bf16.safetensors", /unet_name/],
      ["dec", "samples", ["missing", 0], /dec.*samples/],
      ["ref", "ref_videos.ref_video_1", undefined, /ref_video_1/],
      ["ks", "seed", undefined, /ks.*seed/],
    ] as const) {
      const changed = structuredClone(graph);
      if (value === undefined) Reflect.deleteProperty(changed[node].inputs, input);
      else Reflect.set(changed[node].inputs, input, value);
      await expect(checkMeridianGraph(settings, changed)).rejects.toThrow(message);
    }
    await expect(
      checkMeridianGraph(settings, {
        ...graph,
        extra: { class_type: "MeridianGeometry", inputs: {} },
      }),
    ).rejects.toThrow(/MeridianGeometry/);
    const { froz: _froz, ...missingNode } = graph;
    await expect(checkMeridianGraph(settings, missingNode)).rejects.toThrow(/MeridianFrozenPrompt/);
    await expect(checkMeridianGraph(settings, graph, {})).rejects.toThrow(/MeridianFrozenPrompt/);
    await rm(join(settings.assetsDir, "fixed_embed_73.pt"));
    await expect(checkMeridianGraph(settings, graph)).rejects.toThrow(/fixed_embed_73.pt/);
    await writeFile(join(settings.assetsDir, "fixed_embed_73.pt"), "fixture");
    await rm(join(settings.inputDir, settings.guide));
    await expect(checkMeridianGraph(settings, graph)).rejects.toThrow(/guide.mp4/);
  });
});

test.skipIf(!Bun.env.COMFYUI_URL)(
  "Meridian snapshot agrees with installed ComfyUI node signatures",
  async () => {
    const live = await comfyClient(Bun.env.COMFYUI_URL!).nodes();
    for (const [name, entry] of Object.entries(snapshot)) {
      if (name === "MeridianFrozenPrompt" && !live[name]) continue;
      expect(live[name], name).toBeDefined();
      expect(signature(live[name]!), name).toEqual(signature(entry));
    }
  },
);

test.each([
  [
    "missing the official base",
    73,
    {
      UNETLoader: {
        ...snapshot.UNETLoader,
        input: { required: { unet_name: [[]], weight_dtype: [["default"]] } },
      },
    },
    /minimax_h3_fl2va_bf16.safetensors/,
  ],
  [
    "exposing the base filename as text instead of a menu",
    73,
    {
      UNETLoader: {
        ...snapshot.UNETLoader,
        input: { required: { ...snapshot.UNETLoader.input.required, unet_name: ["STRING"] } },
      },
    },
    /UNETLoader\.unet_name.*inventory/i,
  ],
  [
    "advertising malformed base inventory",
    73,
    {
      UNETLoader: {
        ...snapshot.UNETLoader,
        input: {
          required: {
            ...snapshot.UNETLoader.input.required,
            unet_name: ["COMBO", { options: [official.unet.inputs.unet_name, {}] }],
          },
        },
      },
    },
    /UNETLoader\.unet_name.*inventory/i,
  ],
  [
    "limiting length to 175",
    243,
    {
      MiniMaxH3ReferenceToVideo: {
        ...snapshot.MiniMaxH3ReferenceToVideo,
        input: {
          ...snapshot.MiniMaxH3ReferenceToVideo.input,
          required: {
            ...snapshot.MiniMaxH3ReferenceToVideo.input.required,
            length: ["INT", { min: 73, max: 175 }],
          },
        },
      },
    },
    /MiniMaxH3ReferenceToVideo\.length.*243/,
  ],
  [
    "expecting text for LoRA strength",
    73,
    {
      LoraLoaderModelOnly: {
        ...snapshot.LoraLoaderModelOnly,
        input: {
          required: { ...snapshot.LoraLoaderModelOnly.input.required, strength_model: ["STRING"] },
        },
      },
    },
    /LoraLoaderModelOnly\.strength_model/,
  ],
] as const)("dry run refuses a server %s", async (_scenario, frames, changes, problem) => {
  const requests: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      requests.push(`${request.method} ${new URL(request.url).pathname}`);
      return Response.json({
        ...snapshot,
        ...changes,
      });
    },
  });
  try {
    await withShot(async (root, settings) => {
      const path = join(root, "settings.json");
      const output = join(root, "dry-run");
      await Bun.write(path, JSON.stringify({ ...settings, frames }));
      await Bun.write(join(settings.assetsDir, `fixed_embed_${frames}.pt`), "fixture");
      const child = Bun.spawn([processExec, "run", "meridian", path, output], {
        env: { ...Bun.env, COMFYUI_URL: server.url.href },
        stderr: "pipe",
      });
      expect(await child.exited).toBe(1);
      expect(await new Response(child.stderr).text()).toMatch(problem);
      expect(await readdir(root)).not.toContain("dry-run");
      expect(requests).toEqual(["GET /object_info"]);
    });
  } finally {
    await server.stop(true);
  }
});

test("dry runs publish both files together without clobbering another output", async () => {
  await withShot(async (root, settings) => {
    const path = join(root, "settings.json");
    const output = join(root, "dry-run");
    const preload = join(root, "interrupt.ts");
    await Bun.write(path, JSON.stringify(settings));
    await Bun.write(
      preload,
      `
      import { mock } from "bun:test";
      import * as fs from "node:fs/promises";
      const write = fs.writeFile;
      mock.module("node:fs/promises", () => ({ ...fs, async writeFile(path, ...args) {
        if (path.endsWith("/recipe.json")) {
          if (process.env.TEST_CREATE_DESTINATION !== "1") process.kill(process.pid, "SIGKILL");
          await fs.mkdir(process.argv.at(-1));
        }
        return write(path, ...args);
      } }));
    `,
    );
    const options = {
      env: { ...Bun.env, PATH: root, COMFYUI_URL: "", TEST_CREATE_DESTINATION: "0" },
    };
    const fault = [processExec, "--preload", preload, "src/comfy/meridian.ts", path, output];
    const interrupted = Bun.spawnSync(fault, options);
    expect(interrupted.signalCode).toBe("SIGKILL");
    expect(await readdir(root)).not.toContain("dry-run");
    const collision = Bun.spawnSync(fault, {
      env: { ...options.env, TEST_CREATE_DESTINATION: "1" },
    });
    expect(collision.exitCode).toBe(1);
    expect(await readdir(output)).toEqual([]);
    await rm(output, { recursive: true });
    const retry = Bun.spawnSync([processExec, "src/comfy/meridian.ts", path, output], options);
    expect(retry.exitCode, retry.stderr.toString()).toBe(0);
    expect(await readdir(output)).toEqual(["graph.json", "recipe.json"]);
  });
});

function ports(inputs: Record<string, unknown[]> | undefined): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(inputs ?? {}).map(([name, [kind, config]]) => {
      if (kind !== "COMFY_AUTOGROW_V3") return [name, Array.isArray(kind) ? "COMBO" : kind];
      const { template } = config as {
        template: {
          prefix: string;
          min: number;
          max: number;
          input: { required: Record<string, unknown[]> };
        };
      };
      const { prefix, min, max, input } = template;
      return [name, { kind, prefix, min, max, fields: ports(input.required) }];
    }),
  );
}

function signature(entry: NodeSchemas[string]) {
  return {
    required: ports(entry.input.required),
    optional: ports(entry.input.optional),
    output: entry.output,
  };
}
