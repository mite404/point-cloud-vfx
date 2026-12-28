import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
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
      const path = join(root, "shot.json");
      const output = join(root, "dry-run");
      await Bun.write(path, JSON.stringify({ version: 1, source: "take.mov", meridian: args }));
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
        quality: "turbo",
        steps: 3,
        adapters: [official.teach.inputs.lora_name, official.turbo.inputs.lora_name],
        generationCost: generationEstimate
          ? { status: "estimated", ...generationEstimate }
          : { status: "unpriced" },
        outputs: { png: `${args.outputPrefix}/frames`, mp4: `${args.outputPrefix}/movie` },
      });
      expect((await readdir(output)).sort()).toEqual(["graph.json", "recipe.json"]);
    });
  },
);

const processExec = process.execPath;

test("best derives a teacher-only pass without changing the default turbo graph", async () => {
  const { checkMeridianGraph, meridianGraph } = await import("./meridian.ts");
  await withShot(async (_root, settings) => {
    const turbo = meridianGraph({ ...settings, quality: "turbo" });
    expect(meridianGraph(settings)).toEqual(turbo);
    const best = { ...settings, quality: "best" };
    const expected = structuredClone(turbo.graph);
    Reflect.deleteProperty(expected, "turbo");
    Object.assign(expected.shift.inputs, { model: ["teach", 0], shift_video: 12, shift_audio: 3 });
    expected.ks.inputs.steps = 49;
    expected.shift._meta.title = expect.stringMatching(/teacher/i);
    expected.ks._meta.title = expect.stringMatching(/49/);
    const outputs = {
      png: `${settings.outputPrefix}/frames-best`,
      mp4: `${settings.outputPrefix}/movie-best`,
    };
    expected.png.inputs.filename_prefix = outputs.png;
    expected.save.inputs.filename_prefix = outputs.mp4;

    const { graph } = meridianGraph(best);
    expect(graph).toEqual(expected);
    const nodes = installedInventory(settings);
    nodes.LoraLoaderModelOnly!.input.required!.lora_name = [[official.teach.inputs.lora_name]];
    const recipe = await checkMeridianGraph(best, graph, nodes);
    expect(recipe).toMatchObject({
      quality: "best",
      steps: 49,
      adapters: [official.teach.inputs.lora_name],
      outputs,
    });
    expect(recipe.inputs.models).toEqual(
      turbo.recipe.inputs.models.filter((model) => model !== official.turbo.inputs.lora_name),
    );
  });
});

test.each([
  ["turbo adapter", { turbo: official.turbo }, /Unapproved node turbo/],
  [
    "three steps",
    { ks: { ...official.ks, inputs: { ...official.ks.inputs, seed: shot.seed } } },
    /ks\.steps/,
  ],
] as const)("rejects a best graph with %s", async (_scenario, change, reason) => {
  const { checkMeridianGraph, meridianGraph } = await import("./meridian.ts");
  await withShot(async (_root, settings) => {
    const best = { ...settings, quality: "best" };
    await expect(
      checkMeridianGraph(best, { ...meridianGraph(best).graph, ...change }),
    ).rejects.toThrow(reason);
  });
});

test("rejects an unapproved length and paths that escape ComfyUI's roots", async () => {
  const { meridianGraph } = await import("./meridian.ts");
  await withShot(async (_root, settings) => {
    expect(() => meridianGraph({ ...settings, frames: 74 })).toThrow(/frames/);
    expect(() => meridianGraph({ ...settings, quality: "draft" })).toThrow(/quality/);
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

function installedInventory(settings: typeof shot): NodeSchemas {
  const nodes = structuredClone<NodeSchemas>(snapshot);
  nodes.UNETLoader!.input.required = {
    unet_name: [[official.unet.inputs.unet_name]],
    weight_dtype: [["default"]],
  };
  nodes.CLIPLoader!.input.required = {
    clip_name: [[official.clip.inputs.clip_name]],
    type: [["minimax"]],
  };
  nodes.VAELoader!.input.required = {
    vae_name: [[official.vae.inputs.vae_name, official.avae.inputs.vae_name]],
  };
  nodes.LoraLoaderModelOnly!.input.required!.lora_name = [
    [official.teach.inputs.lora_name, official.turbo.inputs.lora_name],
  ];
  nodes.LoadVideo!.input.required!.file = ["COMBO", { options: [settings.plate, settings.guide] }];
  nodes.MiniMaxH3ReferenceToVideo!.input.required!.ref_image_size = [
    "COMBO",
    { options: ["match", "max"] },
  ];
  nodes.KSampler!.input.required!.sampler_name = [["euler"]];
  nodes.KSampler!.input.required!.scheduler = [["simple"]];
  nodes.SaveVideo!.input.required!.format = [
    "COMFY_DYNAMICCOMBO_V3",
    { options: [{ key: "mp4" }] },
  ];
  nodes.SaveVideo!.input.optional!.codec = [
    "COMFY_DYNAMICCOMBO_V3",
    { options: [{ key: "h264" }] },
  ];
  return nodes;
}

test.each([
  ["fully provisioned", null],
  [
    "missing the official base",
    ["UNETLoader", "unet_name", [[]], /minimax_h3_fl2va_bf16.safetensors/],
  ],
  [
    "exposing the base filename as text",
    ["UNETLoader", "unet_name", ["STRING"], /UNETLoader\.unet_name.*inventory/i],
  ],
  [
    "advertising malformed base inventory",
    [
      "UNETLoader",
      "unet_name",
      ["COMBO", { options: [official.unet.inputs.unet_name, {}] }],
      /UNETLoader\.unet_name.*inventory/i,
    ],
  ],
  [
    "limiting length to 175",
    [
      "MiniMaxH3ReferenceToVideo",
      "length",
      ["INT", { min: 73, max: 175 }],
      /MiniMaxH3ReferenceToVideo\.length.*243/,
    ],
  ],
  [
    "expecting text for LoRA strength",
    ["LoraLoaderModelOnly", "strength_model", ["STRING"], /LoraLoaderModelOnly\.strength_model/],
  ],
  [
    "excluding the embedding directory from its selector",
    [
      "MeridianFrozenPrompt",
      "assets_dir",
      ["COMBO", { options: ["/other/assets"] }],
      /MeridianFrozenPrompt\.assets_dir does not offer/,
    ],
  ],
] as const)("dry run with installed inventory: %s", async (_scenario, change) =>
  withShot(async (root, settings) => {
    const requests: string[] = [];
    const nodes = installedInventory(settings);
    const [, , , problem] = change ?? [];
    if (change) {
      const [node, field, value] = change;
      nodes[node]!.input.required![field] = [...value];
    }
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        requests.push(`${request.method} ${new URL(request.url).pathname}`);
        return Response.json(nodes);
      },
    });
    try {
      const path = join(root, "shot.json");
      const output = join(root, "dry-run");
      await Bun.write(
        path,
        JSON.stringify({ version: 1, source: "take.mov", meridian: { ...settings, frames: 243 } }),
      );
      await Bun.write(join(settings.assetsDir, "fixed_embed_243.pt"), "fixture");
      const child = Bun.spawn([processExec, "run", "meridian", path, output], {
        env: { ...Bun.env, COMFYUI_URL: server.url.href },
        stderr: "pipe",
      });
      const code = await child.exited;
      const stderr = await new Response(child.stderr).text();
      if (problem) {
        expect(code).toBe(1);
        expect(stderr).toMatch(problem);
        expect(stderr.split("; ")).toHaveLength(1);
        expect(await readdir(root)).not.toContain("dry-run");
      } else {
        expect(code, stderr).toBe(0);
        expect(await Bun.file(join(output, "recipe.json")).json()).toMatchObject({
          checks: { schemas: "live" },
          frames: 243,
        });
      }
      expect(requests).toEqual(["GET /object_info"]);
    } finally {
      await server.stop(true);
    }
  }),
);

test("dry runs publish both files together without clobbering another output", async () => {
  await withShot(async (root, settings) => {
    const path = join(root, "shot.json");
    const output = join(root, "dry-run");
    const preload = join(root, "interrupt.ts");
    await Bun.write(path, JSON.stringify({ version: 1, source: "take.mov", meridian: settings }));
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
    expect((await readdir(output)).sort()).toEqual(["graph.json", "recipe.json"]);
  });
});

test("a dry run writes only inside its own shot", async () => {
  await withShot(async (root, settings) => {
    const take = join(root, "take-a");
    const other = join(root, "take-b");
    await mkdir(take);
    await mkdir(other);
    await symlink(other, join(take, "linked"));
    const path = join(take, "shot.json");
    await Bun.write(path, JSON.stringify({ version: 1, source: "take.mov", meridian: settings }));
    await symlink(path, join(other, "shot.json"));
    const dryRun = (manifest: string, output: string) =>
      Bun.spawnSync([processExec, "src/comfy/meridian.ts", manifest, output], {
        env: { ...Bun.env, COMFYUI_URL: "" },
      });
    for (const [manifest, output] of [
      [path, join(other, "dry-run")],
      [path, join(take, "linked/dry-run")],
      [join(other, "shot.json"), join(other, "dry-run")],
    ] as const) {
      const refused = dryRun(manifest, output);
      expect(refused.exitCode, output).toBe(1);
      expect(refused.stderr.toString()).toContain("inside the shot directory");
      expect(await readdir(other)).toEqual(["shot.json"]);
    }
    expect(dryRun(path, join(take, "dry-run")).exitCode).toBe(0);
    expect((await readdir(join(take, "dry-run"))).sort()).toEqual(["graph.json", "recipe.json"]);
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
