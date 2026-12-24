import { dlopen } from "bun:ffi";
import { constants } from "node:fs";
import { access, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import official from "../../experiments/meridian/graph.json";
import { comfyClient, graphIssues, type Graph, type NodeSchemas } from "./client.ts";
import snapshot from "./meridian-object-info.json";

// Viggle AI Meridian, recam/h3.py at 9c57d46f. Keep ladder order for ties.
const canvases = [
  [672, 1536, 416, 960],
  [704, 1408, 448, 896],
  [768, 1344, 480, 832],
  [864, 1184, 544, 736],
  [1024, 1024, 640, 640],
  [1184, 864, 736, 544],
  [1344, 768, 832, 480],
  [1408, 704, 896, 448],
  [1536, 672, 960, 416],
] as const;

const menuValue = z.union([z.string(), z.number(), z.boolean()]);
const menu = z.union([
  z
    .tuple([z.array(menuValue)])
    .rest(z.unknown())
    .transform(([choices]) => choices),
  z
    .tuple([z.literal("COMBO"), z.object({ options: z.array(menuValue) })])
    .transform(([, { options }]) => options),
  z
    .tuple([
      z.literal("COMFY_DYNAMICCOMBO_V3"),
      z.object({ options: z.array(z.object({ key: z.string() })) }),
    ])
    .transform(([, { options }]) => options.map(({ key }) => key)),
]);
const absolutePath = z.string().refine((path) => isAbsolute(path) && !path.includes("\0"), {
  message: "Expected an absolute local path",
});
const comfyPath = z
  .string()
  .refine(
    (path) =>
      path.split("/").every((part) => /^[\w. -]+$/.test(part) && ![".", ".."].includes(part)),
    { message: "Expected a relative ComfyUI path without traversal or filename substitutions" },
  );
const shotSettings = z
  .strictObject({
    width: z.int().positive(),
    height: z.int().positive(),
    frames: z.literal([73, 90, 107, 124, 141, 158, 175, 243]),
    plate: comfyPath,
    guide: comfyPath,
    inputDir: absolutePath,
    assetsDir: absolutePath,
    seed: z.int().nonnegative(),
    outputPrefix: comfyPath,
    generationEstimate: z
      .strictObject({
        route: z.string().trim().min(1),
        amountMinor: z.int().nonnegative(),
        currency: z.string().regex(/^[A-Z]{3}$/),
      })
      .optional(),
  })
  .refine(({ plate, guide }) => plate !== guide, {
    path: ["guide"],
    message: "Guide must be distinct from plate",
  });

function chooseCanvas(width: number, height: number) {
  const distance = ([w, h]: (typeof canvases)[number]) =>
    Math.abs(Math.log((w / h) * (height / width)));
  return canvases.reduce((best, row) => (distance(row) < distance(best) ? row : best));
}

async function checkFile(root: string, filename: string) {
  const path = join(root, filename);
  try {
    const file = await stat(path);
    const location = relative(await realpath(root), await realpath(path));
    if (location === ".." || location.startsWith("../")) throw new Error("Outside input root");
    if (file.isFile() && file.size > 0) {
      await access(path, constants.R_OK);
      return file;
    }
  } catch {
    // Report the path rather than a platform-specific filesystem error.
  }
  throw new Error(`Missing, empty, unreadable or out-of-root file: ${path}`);
}

function officialGraphIssues(graph: Graph, expected: Graph) {
  const issues = [];
  for (const [id, node] of Object.entries(graph)) {
    if (!Object.hasOwn(expected, id)) issues.push(`Unapproved node ${id}: ${node.class_type}`);
  }
  for (const [id, approved] of Object.entries(expected)) {
    const node = Object.hasOwn(graph, id) ? graph[id] : undefined;
    if (!node) {
      issues.push(`Missing node ${id}: ${approved.class_type}`);
      continue;
    }
    const { inputs, ...header } = node;
    const { inputs: approvedInputs, ...approvedHeader } = approved;
    if (!isDeepStrictEqual(header, approvedHeader))
      issues.push(`Changed node ${id}: ${node.class_type}`);
    for (const key of Object.keys({ ...inputs, ...approvedInputs })) {
      if (!isDeepStrictEqual(inputs[key], approvedInputs[key])) {
        issues.push(`Missing or unexpected input value or edge ${id}.${key}`);
      }
    }
  }
  return issues;
}

function menuIssue(input: string, value: unknown, kind: unknown, field: unknown) {
  if (kind !== "COMBO" && kind !== "COMFY_DYNAMICCOMBO_V3") return [];
  const choices = menu.safeParse(field);
  if (!choices.success) return [`Missing or invalid menu inventory for ${input}`];
  return choices.data.some((choice) => choice === value)
    ? []
    : [`${input} does not offer ${JSON.stringify(value)}`];
}

function menuIssues(graph: Graph, nodes: NodeSchemas) {
  return Object.values(graph).flatMap(({ class_type: type, inputs }) => {
    const pinned = (snapshot as NodeSchemas)[type]?.input;
    const live = nodes[type]?.input;
    const pinnedFields = { ...pinned?.optional, ...pinned?.required };
    const liveFields = { ...live?.optional, ...live?.required };
    return Object.entries(inputs).flatMap(([key, value]) =>
      menuIssue(`${type}.${key}`, value, pinnedFields[key]?.[0], liveFields[key]),
    );
  });
}

/** Builds the pinned API graph and its dry-run recipe. @throws If shot settings are invalid. */
export function meridianGraph(settings: unknown) {
  const shot = shotSettings.parse(settings);
  const [width, height, conditionWidth, conditionHeight] = chooseCanvas(shot.width, shot.height);
  const outputs = { png: `${shot.outputPrefix}/frames`, mp4: `${shot.outputPrefix}/movie` };
  const graph = {
    ...structuredClone(official),
    png: {
      class_type: "SaveImage",
      inputs: { images: ["dec", 0], filename_prefix: outputs.png },
    },
  };
  graph.vsrc.inputs.file = shot.plate;
  graph.vren.inputs.file = shot.guide;
  Object.assign(graph.ref.inputs, { width, height, length: shot.frames });
  graph.froz.inputs.assets_dir = shot.assetsDir;
  graph.ks.inputs.seed = shot.seed;
  graph.save.inputs.filename_prefix = outputs.mp4;
  const recipe = {
    inputs: {
      inputDir: shot.inputDir,
      plate: shot.plate,
      guide: shot.guide,
      embedding: join(shot.assetsDir, `fixed_embed_${shot.frames}.pt`),
      models: [
        graph.unet.inputs.unet_name,
        graph.teach.inputs.lora_name,
        graph.turbo.inputs.lora_name,
        graph.clip.inputs.clip_name,
        graph.vae.inputs.vae_name,
        graph.avae.inputs.vae_name,
      ],
    },
    condition: { width: conditionWidth, height: conditionHeight },
    target: { width, height },
    frames: shot.frames,
    fps: graph.mk.inputs.fps,
    seed: shot.seed,
    generationCost: shot.generationEstimate
      ? { status: "estimated", ...shot.generationEstimate }
      : { status: "unpriced" },
    outputs,
  };
  return { graph, recipe };
}

/** Checks exact wiring, node schemas and local inputs without executing the graph.
 * @throws If the graph, settings, schemas or local inputs do not match the shot.
 */
export async function checkMeridianGraph(settings: unknown, graph: Graph, nodes?: NodeSchemas) {
  const { graph: expected, recipe } = meridianGraph(settings);
  const issues = [
    ...officialGraphIssues(graph, expected),
    ...graphIssues(nodes ?? snapshot, graph),
    ...(nodes ? menuIssues(graph, nodes) : []),
  ];
  if (issues.length) throw new Error(issues.join("; "));

  const { inputDir, plate, guide } = recipe.inputs;
  const [source, render] = await Promise.all([
    checkFile(inputDir, plate),
    checkFile(inputDir, guide),
    checkFile(expected.froz.inputs.assets_dir, `fixed_embed_${recipe.frames}.pt`),
  ]);
  if (source.dev === render.dev && source.ino === render.ino) {
    throw new Error(`Guide points to the same file as plate: ${guide}`);
  }
  return { ...recipe, checks: { schemas: nodes ? "live" : "snapshot" } };
}

function publishDirectory(staging: string, target: string) {
  const source = Buffer.from(`${staging}\0`);
  const destination = Buffer.from(`${target}\0`);
  if (process.platform === "darwin") {
    const library = dlopen("/usr/lib/libSystem.B.dylib", {
      renamex_np: { args: ["ptr", "ptr", "u32"], returns: "i32" },
    });
    try {
      return library.symbols.renamex_np(source, destination, 0x4 /* RENAME_EXCL */);
    } finally {
      library.close();
    }
  }
  if (process.platform !== "linux") throw new Error("Meridian dry runs require Linux or macOS.");
  const library = dlopen("libc.so.6", {
    renameat2: { args: ["i32", "ptr", "i32", "ptr", "u32"], returns: "i32" },
  });
  try {
    const atFdcwd = -100;
    return library.symbols.renameat2(
      atFdcwd,
      source,
      atFdcwd,
      destination,
      1 /* RENAME_NOREPLACE */,
    );
  } finally {
    library.close();
  }
}

async function dryRun(args: string[]) {
  const [settingsPath, destination] = args;
  if (args.length !== 2 || !settingsPath || !destination) {
    throw new Error("Usage: bun run meridian <settings.json> <new-output-directory>");
  }
  const settings: unknown = await Bun.file(settingsPath).json();
  const { graph } = meridianGraph(settings);
  const url = Bun.env.COMFYUI_URL;
  const recipe = await checkMeridianGraph(
    settings,
    graph,
    url ? await comfyClient(url).nodes() : undefined,
  );
  const target = resolve(destination);
  const staging = await mkdtemp(join(dirname(target), ".meridian-"));
  try {
    for (const [name, data] of Object.entries({ graph, recipe })) {
      await writeFile(join(staging, `${name}.json`), `${JSON.stringify(data, null, 2)}\n`, {
        flag: "wx",
        mode: 0o600,
      });
    }
    if (publishDirectory(staging, target) !== 0) {
      throw new Error(`Could not publish a new dry-run directory: ${destination}`);
    }
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  try {
    await dryRun(process.argv.slice(2));
  } catch (error) {
    console.error(`meridian: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
