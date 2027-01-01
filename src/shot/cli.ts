import { constants } from "node:fs";
import {
  copyFile,
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  realpath,
  rename,
  rmdir,
  rm,
  type FileHandle,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, extname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { z } from "zod";
import { assessCapture, assessmentOverrides, contactSheet } from "../capture/assessment.ts";
import { cloudFiles, cloudOptions, cloudSettings, runCloud } from "../cloud/cloud.ts";
import {
  advertisedChoices,
  comfyClient,
  graphIssues,
  InvalidComfyOutput,
  pngDimensions,
  type Graph,
} from "../comfy/client.ts";
import { checkMeridianInputs } from "../comfy/meridian.ts";
import {
  lanczosIssue,
  maxUpscaleBatch,
  upscaleBatchSize,
  upscaleGraph,
  upscaleWorkflow,
} from "../comfy/upscale.ts";
import {
  conformOptions,
  conformPlate,
  conformTrimFrames,
  validateConformPlate,
} from "../conform/conform.ts";
import {
  isMatteName,
  maskOptions,
  matteByteLimit,
  matteKinds,
  matteNames,
  processMasks,
} from "../masks/masks.ts";
import { directoryFlags, fdPath, flockDarwin } from "../publish.ts";
import {
  frameFiles,
  guideClips,
  guideCondition,
  guideOptions,
  renderGuide,
} from "../render/guide.ts";
import { pairFiles, pairLength, pairPlan, writePair } from "../render/pair.ts";
import { runCoverage } from "../scene/coverage.ts";
import { runScene, sceneCacheFiles, sceneOptions } from "../scene/scene.ts";
import {
  copyMacSolve,
  hashCheckpoint,
  macSolve,
  runSam3,
  runSolve,
  sam3Preflight,
  solveFiles,
  solveIdentity,
  solveOptions,
  solvePlate,
  solvePreflight,
  solveRecord,
} from "../solve/solve.ts";
import { shotConfig } from "./config.ts";
import { probeCommand } from "../subprocess.ts";

const stages = {
  assess: { deps: [], files: ["source"] },
  prepare: { deps: [], files: ["source"] },
  solve: { deps: ["prepare"], files: [] },
  masks: { deps: ["solve"], files: [] },
  cloud: { deps: ["prepare", "solve", "masks"], files: [] },
  scene: { deps: ["prepare", "solve", "masks", "cloud"], files: [] },
  coverage: { deps: ["scene"], files: [] },
  guide: { deps: ["coverage"], files: ["camera.blend"] },
  pair: { deps: ["prepare", "guide"], files: [] },
  generation: { deps: ["guide"], files: [] },
  repair: { deps: ["prepare", "solve", "guide"], files: [] },
  upscale: { deps: [], files: [] },
  finish: { deps: ["prepare", "upscale"], files: [] },
} as const;
type Stage = keyof typeof stages;
const names = Object.keys(stages) as Stage[];
const stageName = z.enum(names);
const argsSchema = z.tuple([
  z.enum(["plan", "run", "status", "cancel", "resume"]),
  z.string().min(1),
  z.string().optional(),
]);
const hash = z.hash("sha256", { enc: "hex" });
const run = z.strictObject({
  id: z.uuid(),
  target: stageName,
  stage: stageName,
  state: z.enum(["running", "complete", "cancelled", "failed", "blocked"]),
  startedAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  reason: z.string().optional(),
});
const standIn = z.strictObject({
  guide: z.string().min(1).optional(),
  width: z.int().min(1).max(4096),
  height: z.int().min(1).max(4096),
  frameCount: z.int().min(1).max(10_000),
});
const gradeSettings = z.strictObject({
  brightness: z.number().min(-1).max(1).default(0),
  contrast: z.number().min(0).max(2).default(1),
  saturation: z.number().min(0).max(3).default(1),
  grain: z.int().min(0).max(100).default(0),
  redistort: z.boolean().default(false),
});
const finishNotes = z.strictObject({
  origin: z.strictObject({ stage: z.enum(["generation", "repair"]), outputHash: hash }).optional(),
  // External frames have no output to trace, so their approval names the plate they were made for.
  plateInputHash: hash.optional(),
  standIns: z.array(z.string().trim().min(1).max(500)).max(32),
  generatedRegions: z.array(z.string().trim().min(1).max(500)).max(32),
  aiAssistance: z.array(z.string().trim().min(1).max(500)).max(32),
});
const defectList = z
  .array(
    z.strictObject({
      id: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
      type: z.string().trim().min(1).max(100),
      likelyStage: stageName,
      firstFrame: z.int().nonnegative(),
      lastFrame: z.int().nonnegative(),
      matte: z.string().min(1),
      feather: z.int().min(0).max(256),
      decision: z.enum(["accept", "decline"]),
    }),
  )
  .min(1)
  .max(32);
const manifestSchema = z.strictObject({
  ...shotConfig.shape,
  sourceHash: hash.optional(),
  assessmentOverrides: assessmentOverrides.optional(),
  conform: conformOptions.optional(),
  solve: solveOptions.optional(),
  masks: maskOptions.optional(),
  cloud: cloudOptions.optional(),
  scene: sceneOptions.optional(),
  guide: guideOptions.optional(),
  pair: z.strictObject({ padTail: z.boolean().default(false) }).optional(),
  standIn: standIn.optional(),
  repair: defectList.optional(),
  finishNotes: finishNotes.optional(),
  sceneApproval: z
    .strictObject({ inputHash: hash, approvedBy: z.string().trim().min(1) })
    .optional(),
  approval: z.strictObject({ inputHash: hash, ceilingCents: z.int().nonnegative() }).optional(),
  verified: z
    .partialRecord(
      stageName,
      z.strictObject({
        inputHash: hash,
        outputHash: hash,
        id: z.uuid(),
        verifiedAt: z.iso.datetime(),
        sourceHash: hash.optional(),
      }),
    )
    .default({}),
  attempts: z
    .array(
      z.strictObject({
        id: z.uuid(),
        inputHash: hash,
        costCents: z.int().nonnegative(),
        state: z.enum([
          "unknown",
          "failed",
          "completed",
          "invalid-output",
          "succeeded",
          "cancelled",
        ]),
        address: z.string().optional(),
        failureReason: z.string().max(1024).optional(),
        promptId: z
          .string()
          .regex(/^[\w-]+$/)
          .optional(),
        progress: z.enum(["queued", "running", "fetching"]).optional(),
        runId: z.uuid().optional(),
        cancelRequested: z.literal(true).optional(),
        stage: z.literal("upscale").optional(),
        promptSha256: hash.optional(),
        batchOutput: z
          .strictObject({
            directory: z.string().regex(/^upscale-batch-[a-zA-Z0-9]+$/),
            sha256: hash,
          })
          .optional(),
      }),
    )
    .default([]),
  run: run.optional(),
});
type Manifest = z.infer<typeof manifestSchema>;
type Attempt = Manifest["attempts"][number];
type ComfyClient = ReturnType<typeof comfyClient>;
const videoDimensions = z.object({
  width: z.int().min(1).max(4096),
  height: z.int().min(1).max(4096),
});
type Dimensions = z.infer<typeof videoDimensions>;
const deliveryDimensions = z.object({ width: z.int().positive(), height: z.int().positive() });
const upscaleCount = z.int().min(1).max(10_000);
const upscalePair = z.object({
  stage: z.literal("pair"),
  plate: deliveryDimensions,
  frameCount: upscaleCount,
  inputFrameCount: upscaleCount,
  target: videoDimensions.extend({
    content: videoDimensions.extend({ x: z.int().nonnegative(), y: z.int().nonnegative() }),
  }),
});
type UpscalePlan = {
  address: string;
  plate: Dimensions;
  canvas: Dimensions;
  crop: z.infer<typeof upscalePair>["target"]["content"];
  frames: { path: string; sha256: string }[];
  batchSize: number;
  model?: string;
  modelSha256?: string;
};
type GenerationPlan = {
  label: "stand-in";
  address: string;
  graph: Graph;
  upload: { node: string; input: string };
  save: { node: string; input: string };
  inputs: [{ path: string; sha256: string; dimensions: Dimensions }];
  output: { width: number; height: number; frameCount: number };
  costCents: 0;
  ceilingCents: 0;
};
type Run = z.infer<typeof run>;
type State = "pending" | "stale" | "verified";
type Entry = {
  inputHash: string;
  inputError?: string;
  state: State;
  output?: string;
  outputHash?: string;
  dryRun?: GenerationPlan;
  repair?: RepairPlan;
  upscale?: UpscalePlan;
  grade?: z.infer<typeof gradeSettings>;
};
type RepairPlan = {
  guide: Dimensions;
  canvas: Dimensions;
  fit: ReturnType<typeof standInFit>;
  mattes: { frame: number; id: string; path: string; sha256: string }[];
};

const manifestPath = "shot.json";
const managed = ".shot";
const artifact = "result.json";
const defaultTarget: Stage = "finish";
const fixtureVersion = 2;
const assessmentVersion = 6;
const cutAssessment = z.object({
  verdict: z.literal("new-trim-required"),
  findings: z.object({
    cuts: z.object({
      ranges: z
        .array(z.object({ start: z.int().nonnegative(), end: z.int().nonnegative() }))
        .min(1),
    }),
  }),
  overrides: assessmentOverrides,
});
const conformVersion = 1;
const masksVersion = 1;
const cloudVersion = 1;
const sceneVersion = 9;
const coverageVersion = 3;
const guideVersion = 7;
const pairVersion = 3;
const checkpointName = (frame: number) => `${String(frame).padStart(5, "0")}.json`;
const generationFrame = (frame: number) => `frames/${String(frame).padStart(5, "0")}.png`;
const plateFrame = (index: number) => `${String(index).padStart(5, "0")}.png`;
const upscaleFolders = (model?: string) => (model ? ["control", "frames"] : ["control"]);
const upscalePngs = (folders: string[], start: number, count: number) =>
  folders.flatMap((folder) =>
    Array.from({ length: count }, (_, index) => `${folder}/${plateFrame(start + index)}`),
  );
const upscaleFiles = (count: number, batchSize: number, model?: string) => [
  artifact,
  "workflow.json",
  ...Array.from(
    { length: Math.ceil(count / batchSize) },
    (_, i) => `prompts/${checkpointName(i * batchSize)}`,
  ),
  ...upscalePngs(upscaleFolders(model), 0, count),
];
const standInUploadLimit = 100 * 1024 * 1024;
const standInPixelLimit = 96 * 1024 * 1024;
// A checkpoint names its approval and frame, so files restored from elsewhere never match.
const checkpointRecord = (inputHash: string, frame: number, hashes: string[]) =>
  `${JSON.stringify({ inputHash, frame, hashes })}\n`;
const frameRange = (count: number) => Array.from({ length: count }, (_, i) => i + 1);
const matteFolder = "mattes";
const maskShape = z.object({
  frameCount: z.int().positive(),
  plate: z.object({ width: z.int().positive(), height: z.int().positive() }),
});
const managedPath = /^(?:\.shot(?:\/|[-]|$)|shot\.json(?:\/|$))/;
const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const now = () => new Date().toISOString();
const digest = (bytes: string | Uint8Array) =>
  new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
const fixtureBytes = (stage: Stage, inputHash: string) =>
  `${JSON.stringify({ stage, inputHash })}\n`;
const message = (error: unknown) =>
  error instanceof z.ZodError
    ? error.issues
        .map((issue) => `${issue.path.join(".") || "manifest"}: ${issue.message}`)
        .join("; ")
    : error instanceof Error
      ? error.message
      : String(error);
const outputDir = (stage: Stage, id: string) => `${stage}-${id}`;
const outputPath = (stage: Stage, id: string) => `${managed}/${outputDir(stage, id)}/${artifact}`;
const matteOutputs = [...matteKinds, "overlays"];
const sceneBundle = (count: number) => ["camera.blend", "plate.mov", ...sceneCacheFiles(count)];
const conformArtifacts: Partial<
  Record<Stage, (conform: NonNullable<Manifest["conform"]>) => string[]>
> = {
  prepare: (conform) => [
    "plate.mov",
    contactSheet,
    ...(conform.lens ? ["lens.npz"] : []),
    ...(conform.track ? ["track"] : []),
  ],
  solve: ({ frameCount }) => ["solve.log", ...solveFiles(frameCount)],
  masks: ({ frameCount }) =>
    matteOutputs.flatMap((kind) => matteNames(frameCount).map((name) => `${kind}/${name}`)),
  cloud: ({ frameCount }) => cloudFiles(frameCount),
  scene: ({ frameCount }) => sceneBundle(frameCount),
  coverage: ({ frameCount }) => ["coverage.png", ...sceneBundle(frameCount)],
  guide: ({ frameCount }) => [
    "preview.mp4",
    guideCondition,
    ...frameRange(frameCount).flatMap((frame) =>
      [...frameFiles(frame), checkpointName(frame)].map((name) => `frames/${name}`),
    ),
  ],
  pair: () => [...pairFiles],
  finish: () => ["preview-master.mov", "preview-review.mp4"],
};
function artifactNames(stage: Stage, manifest: Manifest) {
  const { conform, standIn } = manifest;
  if (stage === "assess") return [artifact, contactSheet];
  if (stage === "generation" && standIn)
    return [artifact, ...frameRange(standIn.frameCount).map(generationFrame)];
  if (stage === "repair" && standIn)
    return [artifact, ...frameRange(standIn.frameCount).map((n) => `frames/${plateFrame(n - 1)}`)];
  return [artifact, ...(conform ? (conformArtifacts[stage]?.(conform) ?? []) : [])];
}
const isStandIn = (stage: Stage, manifest: Manifest) =>
  stage === "generation" && Boolean(manifest.standIn);
const outputDigest = (hashes: string[]) =>
  hashes.length === 1 ? hashes[0]! : digest(JSON.stringify(hashes));
const cancelFile = (id: string) => `cancel-${id}`;

class SourceUnavailable extends Error {}

class ShotStop extends Error {
  constructor(
    readonly state: "cancelled" | "blocked",
    reason: string,
  ) {
    super(reason);
  }
}

function missingPath(error: NodeJS.ErrnoException, path: string) {
  if (error.code === "ENOENT") return undefined;
  if (["ELOOP", "ENOTDIR"].includes(error.code ?? "")) {
    throw new Error(`Symlink or unexpected file type refused: ${path}`);
  }
  throw error;
}

async function checked(dir: string, path: string, directory = false) {
  const parts = path.split("/");
  if (parts.some((part) => !part || part === "." || part === ".." || /[\\\0:]/.test(part))) {
    throw new Error(`Unsafe shot path: ${path}`);
  }
  return descend(dir, 0);

  async function descend(parent: string, index: number): Promise<FileHandle | undefined> {
    const last = index === parts.length - 1;
    const flags = last ? (directory ? directoryFlags : readFlags) : directoryFlags;
    const file = await open(join(parent, parts[index]!), flags).catch(
      (error: NodeJS.ErrnoException) => missingPath(error, path),
    );
    if (!file) return undefined;
    if (!last) {
      await using ancestor = file;
      return await descend(fdPath(ancestor), index + 1);
    }
    return directory ? file : regularFile(file, path);
  }
}

async function regularFile(file: FileHandle, path: string) {
  if ((await file.stat()).isFile()) return file;
  await file.close();
  throw new Error(`Unexpected file type: ${path}`);
}

async function fileHash(file: FileHandle) {
  const hasher = new Bun.CryptoHasher("sha256");
  for await (const bytes of file.createReadStream({ autoClose: false, start: 0 }))
    hasher.update(bytes);
  return hasher.digest("hex");
}

async function readManifest(dir: string) {
  await using file = await checked(dir, manifestPath);
  if (!file) throw new Error(`Missing ${manifestPath}`);
  return manifestSchema.parse(JSON.parse(await file.readFile("utf8")));
}

async function writeNew(path: string, bytes: string | Uint8Array) {
  await using file = await open(path, "wx", 0o600);
  await file.writeFile(bytes);
  await file.sync();
}

async function save(root: FileHandle, manifest: Manifest) {
  const dir = fdPath(root);
  const temp = join(dir, `.shot-manifest-${crypto.randomUUID()}`);
  await writeNew(temp, `${JSON.stringify(manifest, null, 2)}\n`);
  await rename(temp, join(dir, manifestPath));
  await root.sync();
}

async function verifiedFile(dir: string, stage: Stage, manifest: Manifest) {
  const verified = manifest.verified[stage];
  if (!verified) return false;
  await using output = await checked(dir, `${managed}/${outputDir(stage, verified.id)}`, true);
  if (!output) return false;
  const path = fdPath(output);
  if ((await stageOutputHash(path, stage, manifest)) !== verified.outputHash) return false;
  if (stage !== "guide" || !manifest.conform) return true;
  return await currentGuideReference(path, manifest.verified.coverage);
}

async function currentGuideReference(path: string, coverage: Manifest["verified"]["coverage"]) {
  if (!coverage) return false;
  await using file = await checked(path, artifact);
  const record =
    file &&
    (await file
      .readFile("utf8")
      .then(JSON.parse)
      .catch(() => undefined));
  return (
    record?.reviewedCoverage === outputPath("coverage", coverage.id) &&
    record.reviewedHash === coverage.outputHash
  );
}

async function inspectSource(dir: string, manifest: Manifest) {
  if (managedPath.test(manifest.source)) {
    throw new Error("Source cannot be a managed shot path.");
  }
  await using source = await checked(dir, manifest.source);
  if (!source) throw new SourceUnavailable(`Source not found: ${manifest.source}`);
  const sourceHash = await fileHash(source);
  if ((manifest.sourceHash ?? sourceHash) !== sourceHash) {
    throw new SourceUnavailable("Source changed. Start a new shot for a replacement take.");
  }
  return sourceHash;
}

function dependencyHash(stage: Stage, entry: Entry) {
  // A pending fixture is predictable. An actual plate replaces this prediction after publication.
  return entry.state === "verified"
    ? entry.outputHash
    : digest(fixtureBytes(stage, entry.inputHash));
}

async function openTrack(dir: string, path: string) {
  if (managedPath.test(path)) throw new Error("Track cannot be a managed shot path.");
  return checked(dir, path);
}

function prepareHash(
  sourceHash: string,
  conform: NonNullable<Manifest["conform"]>,
  trackHash?: string,
) {
  return digest(JSON.stringify(["conform", conformVersion, sourceHash, conform, trackHash]));
}

async function inspectConformInputs(
  dir: string,
  sourceHash: string,
  conform: NonNullable<Manifest["conform"]>,
) {
  await using track = conform.track ? await openTrack(dir, conform.track) : undefined;
  return {
    inputHash: prepareHash(sourceHash, conform, track ? await fileHash(track) : undefined),
    inputError: conform.track && !track ? `Track not found: ${conform.track}` : undefined,
  };
}

type MatteSnapshot = { dir: string; byteLimit: number };

async function snapshotMatte(file: FileHandle, path: string, { dir, byteLimit }: MatteSnapshot) {
  const tooLarge = () => new Error(`${path}: exceeds the encoded size limit of ${byteLimit} bytes`);
  if ((await file.stat()).size > byteLimit) throw tooLarge();
  await using output = await open(join(dir, path), "wx", 0o600);
  const hash = new Bun.CryptoHasher("sha256");
  let size = 0;
  for await (const bytes of file.createReadStream({ autoClose: false, start: 0 })) {
    size += bytes.length;
    if (size > byteLimit) throw tooLarge();
    await output.writeFile(bytes);
    hash.update(bytes);
  }
  await output.sync();
  return hash.digest("hex");
}

async function matteLayer(dir: string, folder: string, count: number, snapshot?: MatteSnapshot) {
  await using opened = await checked(dir, folder, true);
  const inputs: [string, string][] = [];
  if (!opened) return inputs;
  if (snapshot) await mkdir(join(snapshot.dir, folder), { recursive: true, mode: 0o700 });
  for (const name of (await readdir(fdPath(opened))).sort()) {
    const path = `${folder}/${name}`;
    if (!isMatteName(name, count)) throw new Error(`Unknown mask filename or frame: ${path}`);
    await using file = await checked(fdPath(opened), name).catch((error: unknown) => {
      throw new Error(`${path}: ${message(error)}`, { cause: error });
    });
    if (!file) throw new Error(`Missing mask: ${path}`);
    inputs.push([
      name,
      snapshot ? await snapshotMatte(file, path, snapshot) : await fileHash(file),
    ]);
  }
  return inputs;
}

async function matteInputs(dir: string, count: number, snapshot?: MatteSnapshot) {
  const layers = [];
  for (const kind of matteKinds) {
    layers.push({
      kind,
      inputs: await matteLayer(dir, `${matteFolder}/${kind}`, count, snapshot),
    });
  }
  return layers;
}

function masksHash(solveHash: string | undefined, manifest: Manifest, layers: unknown) {
  return digest(JSON.stringify(["masks", masksVersion, solveHash, manifest.masks, layers]));
}

async function inspectMatteInputs(dir: string, count: number, manifest: Manifest, solve: Entry) {
  const solveHash = dependencyHash("solve", solve);
  try {
    return { inputHash: masksHash(solveHash, manifest, await matteInputs(dir, count)) };
  } catch (error) {
    const inputError = message(error);
    return { inputHash: masksHash(solveHash, manifest, inputError), inputError };
  }
}

function coverageHash(sceneHash: string | undefined, cameraHash: string | undefined) {
  return digest(JSON.stringify(["coverage", coverageVersion, sceneHash, cameraHash]));
}

function sceneBlock(manifest: Manifest, inputHash: string) {
  if (!manifest.conform) return;
  if (!manifest.sceneApproval)
    return "Scene approval required. Review coverage before running guide.";
  if (manifest.sceneApproval.inputHash !== inputHash)
    return "Stale scene approval. Review coverage and approve the current guide input hash.";
}

async function reviewHash(
  dir: string,
  name: "coverage" | "guide",
  plan: Record<Stage, Entry>,
  manifest: Manifest,
) {
  if (name === "coverage") {
    await using camera = await checked(dir, "camera.blend");
    return coverageHash(dependencyHash("scene", plan.scene), camera && (await fileHash(camera)));
  }
  return digest(
    JSON.stringify([
      "guide",
      guideVersion,
      plan.coverage.inputHash,
      dependencyHash("coverage", plan.coverage),
      guideOptions.parse(manifest.guide ?? {}),
    ]),
  );
}

function generationGuidePath(manifest: Manifest, guide: Entry) {
  const clip = manifest.standIn!.guide;
  if (clip && managedPath.test(clip)) throw new Error("Stand-in guide cannot be a managed path.");
  const path =
    clip ??
    (manifest.conform && guide.state === "verified"
      ? `${managed}/${outputDir("guide", manifest.verified.guide!.id)}/${guideCondition}`
      : undefined);
  if (!path) throw new Error("Verify the guide first or set standIn.guide to a local clip.");
  if (![".mp4", ".mov", ".mkv", ".webm"].includes(extname(path).toLowerCase()))
    throw new Error("Stand-in guide must be an MP4, MOV, Matroska or WebM clip.");
  return path;
}

async function generationInput(dir: string, path: string) {
  await using input = await checked(dir, path);
  const bytes = (await input?.stat())?.size;
  if (!input || !bytes || bytes > standInUploadLimit)
    throw new Error(`Missing, empty or oversized guide clip: ${path}`);
  const sha256 = await fileHash(input);
  return { path, sha256, dimensions: videoDimensions.parse((await squareVideoInfo(input)).size) };
}

async function squareVideoInfo(file: FileHandle, countFrames = false) {
  const probe = await probeGuide(fdPath(file, process.pid), [
    ...(countFrames ? ["-count_frames"] : []),
    "-show_entries",
    "stream=width,height,sample_aspect_ratio,nb_read_frames:stream_side_data=rotation",
  ]);
  const {
    streams: [stream],
  } = z
    .object({
      streams: z.tuple([
        deliveryDimensions.extend({
          nb_read_frames: z.string().optional(),
          sample_aspect_ratio: z.enum(["1:1", "N/A"]).optional(),
          side_data_list: z.array(z.object({ rotation: z.literal(0).optional() })).optional(),
        }),
      ]),
    })
    .parse(probe);
  return {
    size: deliveryDimensions.parse(stream),
    frameCount: countFrames ? upscaleCount.parse(Number(stream.nb_read_frames)) : undefined,
  };
}

async function probeGuide(path: string, fields: string[]) {
  const bytes = await probeCommand(
    [
      "ffprobe",
      "-v",
      "error",
      "-threads",
      "1",
      "-max_alloc",
      "134217728",
      "-protocol_whitelist",
      "file",
      "-format_whitelist",
      "mov,matroska,webm",
      "-select_streams",
      "v:0",
      ...fields,
      "-of",
      "json",
      path,
    ],
    15_000,
  );
  return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
}

function standInFit(source: Dimensions, { width, height }: Dimensions) {
  const scale = Math.min(width / source.width, height / source.height);
  const w = Math.max(1, Math.round(source.width * scale));
  const h = Math.max(1, Math.round(source.height * scale));
  return { x: Math.floor((width - w) / 2), y: Math.floor((height - h) / 2), width: w, height: h };
}

function standInGraph(
  source: Dimensions,
  canvas: Dimensions,
): Pick<GenerationPlan, "graph" | "upload" | "save"> {
  const { width, height } = canvas;
  const { x: left, y: top, width: fittedWidth, height: fittedHeight } = standInFit(source, canvas);
  const upload = { node: "1", input: "file" };
  const save = { node: "5", input: "filename_prefix" };
  const graph: Graph = {
    [upload.node]: { class_type: "LoadVideo", inputs: { [upload.input]: "$guide" } },
    "2": { class_type: "GetVideoComponents", inputs: { video: [upload.node, 0] } },
    "3": {
      class_type: "ImageScale",
      inputs: {
        image: ["2", 0],
        width: fittedWidth,
        height: fittedHeight,
        upscale_method: "bilinear",
        crop: "disabled",
      },
    },
    "4": {
      class_type: "ImagePadForOutpaint",
      inputs: {
        image: ["3", 0],
        left,
        top,
        right: width - fittedWidth - left,
        bottom: height - fittedHeight - top,
        feathering: 0,
      },
    },
    [save.node]: { class_type: "SaveImage", inputs: { images: ["4", 0], [save.input]: "$prefix" } },
  };
  return { graph, upload, save };
}

async function inspectGeneration(
  dir: string,
  manifest: Manifest,
  guide: Entry,
  endpoint = Bun.env.COMFYUI_URL ?? "",
) {
  const settings = manifest.standIn!;
  const dependency = dependencyHash("guide", guide);
  try {
    const { width, height, frameCount } = settings;
    const address = comfyClient(endpoint).address;
    const input = await generationInput(dir, generationGuidePath(manifest, guide));
    const dryRun: GenerationPlan = {
      label: "stand-in",
      address,
      ...standInGraph(input.dimensions, { width, height }),
      inputs: [input],
      output: { width, height, frameCount },
      costCents: 0,
      ceilingCents: 0,
    };
    return { inputHash: digest(JSON.stringify([dependency, dryRun])), dryRun };
  } catch (error) {
    const inputError = message(error);
    return { inputHash: digest(JSON.stringify([dependency, settings, inputError])), inputError };
  }
}

function inspectPair(manifest: Manifest, plan: Record<Stage, Entry>) {
  const padTail = manifest.pair?.padTail ?? false;
  const inputHash = digest(
    JSON.stringify([
      "pair",
      pairVersion,
      padTail,
      stages.pair.deps.map((dep) => dependencyHash(dep, plan[dep])),
    ]),
  );
  if (!manifest.conform) return { inputHash, inputError: "Pair requires a conformed plate." };
  try {
    pairLength(manifest.conform.frameCount, padTail);
    return { inputHash };
  } catch (error) {
    return { inputHash, inputError: message(error) };
  }
}

async function readUpscalePair(dir: string, manifest: Manifest, pair: Entry) {
  const explicit = manifest.upscale?.pairRecord;
  if (!explicit && manifest.verified.pair && pair.state !== "verified")
    throw new Error(
      "Upscale pair record is stale. Supply the pair record used for the approved frames.",
    );
  const path = explicit ?? pair.output;
  if (!path) return;
  await using file = await checked(dir, path);
  if (!file) throw new Error(`Missing pair framing record: ${path}`);
  return upscalePair.parse(JSON.parse(await file.readFile("utf8")));
}

async function upscalePlate(dir: string, manifest: Manifest, prepare: Entry, knownCount?: number) {
  if (manifest.conform && prepare.state !== "verified")
    throw new Error("Upscale requires a verified plate or a pair framing record.");
  const path = manifest.conform ? join(prepare.output!, "../plate.mov") : manifest.source;
  await using file = await checked(dir, path);
  if (!file) throw new Error(`Missing upscale plate: ${path}`);
  const { size, frameCount } = await squareVideoInfo(file, knownCount === undefined);
  return { plate: size, deliveryCount: knownCount ?? frameCount! };
}

async function approvedFrame(sequence: string, name: string) {
  await using file = await checked(sequence, name);
  if (!file) throw new Error(`Missing approved frame: ${name}`);
  const header = Buffer.alloc(33);
  const { bytesRead } = await file.read(header, 0, header.length, 0);
  const size = videoDimensions.safeParse(pngDimensions(header.subarray(0, bytesRead)));
  if (!size.success) throw new Error(`Invalid PNG or unsupported dimensions: ${name}`);
  if ((await file.stat()).size > 64 * 1024 + 4 * size.data.width * size.data.height)
    throw new Error(`Approved frame is too large: ${name}`);
  return { size: size.data, sha256: await fileHash(file) };
}

async function repairMattes(dir: string, defects: z.infer<typeof defectList>, canvas: Dimensions) {
  if (new Set(defects.map(({ id }) => id)).size !== defects.length)
    throw new Error("Repair defect IDs must be unique.");
  const mattes = [];
  for (const { id, firstFrame, lastFrame, matte, decision } of defects) {
    if (managedPath.test(matte)) throw new Error(`Repair ${id}: matte must be artist-owned.`);
    if (decision === "decline") continue;
    await using folder = await checked(dir, matte, true);
    if (!folder) throw new Error(`Repair ${id}: missing matte folder ${matte}.`);
    for (let frame = firstFrame; frame <= lastFrame; frame++) {
      const name = plateFrame(frame);
      const { size, sha256 } = await approvedFrame(fdPath(folder), name);
      if (size.width !== canvas.width || size.height !== canvas.height)
        throw new Error(`Repair ${id}: matte ${name} must match the native canvas.`);
      mattes.push({ frame, id, path: `${matte}/${name}`, sha256 });
    }
  }
  return mattes;
}

async function publishedGeneration(dir: string, manifest: Manifest, guide: Entry) {
  const verified = manifest.verified.generation;
  if (!manifest.standIn || !verified) return;
  if (manifest.standIn.guide)
    throw new Error(
      "Approved generation must use the current verified shot guide, not standIn.guide.",
    );
  // Replay the published plan for provenance only. Dispatch still requires the live plan.
  const attempt = manifest.attempts.findLast(
    (job) => !job.stage && job.state === "succeeded" && job.inputHash === verified.inputHash,
  );
  if (attempt?.address) {
    const saved = await inspectGeneration(dir, manifest, guide, attempt.address);
    if (
      saved.dryRun &&
      saved.inputHash === verified.inputHash &&
      (await verifiedFile(dir, "generation", manifest))
    ) {
      return { plan: saved.dryRun, verified };
    }
  }
}

function repairCanvas({ conform, standIn }: Manifest) {
  if (!conform || !standIn || standIn.guide || standIn.frameCount !== conform.frameCount)
    throw new Error(
      "Repair requires conformed plate indexes and native frames from the verified guide (no standIn.guide override).",
    );
  return { width: standIn.width, height: standIn.height, frameCount: conform.frameCount };
}

async function inspectRepair(dir: string, manifest: Manifest, stagesPlan: Record<Stage, Entry>) {
  const dependencies = stages.repair.deps.map((dep) => dependencyHash(dep, stagesPlan[dep]));
  const defects = manifest.repair;
  const inputs = ["repair", 3, dependencies, defects];
  try {
    const { frameCount, ...canvas } = repairCanvas(manifest);
    if (!defects) throw new Error("Set the repair defect list in shot.json.");
    if (!verifiedDependencies("repair", manifest, stagesPlan))
      throw new Error(
        "Repair requires verified prepare, solve and guide outputs. Run those stages separately.",
      );
    const invalid = defects.find(
      ({ firstFrame, lastFrame }) => firstFrame > lastFrame || lastFrame >= frameCount,
    );
    if (invalid) throw new Error(`Repair ${invalid.id}: invalid inclusive frame range.`);
    const generation = await publishedGeneration(dir, manifest, stagesPlan.guide);
    if (!generation)
      throw new Error(
        "Repair requires verified generation output from the current guide and canvas.",
      );
    const guide = generation.plan.inputs[0].dimensions;
    const fit = standInFit(guide, canvas);
    const mattes = await repairMattes(dir, defects, canvas);
    const repair = { canvas, guide, fit, mattes };
    return {
      repair,
      inputHash: digest(JSON.stringify([...inputs, generation.verified.outputHash, repair])),
    };
  } catch (error) {
    const inputError = message(error);
    return { inputError, inputHash: digest(JSON.stringify([...inputs, inputError])) };
  }
}

async function upscaleFrameNames(
  sequenceDir: string,
  deliveryCount: number,
  paddedCount = deliveryCount,
) {
  const entries = (await readdir(sequenceDir)).sort();
  const count = upscaleCount.parse(entries.length);
  if (entries.some((entry, index) => entry !== plateFrame(index)))
    throw new Error(
      "Upscale expects consecutive zero-based PNG names (00000.png, 00001.png, ...).",
    );
  if (![deliveryCount, paddedCount].includes(count))
    throw new Error(
      `Expected ${deliveryCount} approved frames${paddedCount !== deliveryCount ? ` or ${paddedCount} with recorded holds` : ""}; found ${count}.`,
    );
  return entries.slice(0, deliveryCount);
}

async function upscaleSequence(
  dir: string,
  folder: string,
  framing: Pick<z.infer<typeof upscalePair>, "target" | "frameCount"> | undefined,
  deliveryCount: number,
) {
  if (managedPath.test(folder)) throw new Error("Upscale frames must use an external shot folder.");
  await using sequence = await checked(dir, folder, true);
  if (!sequence) throw new Error(`Missing approved frame folder: ${folder}`);
  const sequenceDir = fdPath(sequence);
  const frames: UpscalePlan["frames"] = [];
  let canvas = framing && videoDimensions.parse(framing.target);
  for (const name of await upscaleFrameNames(sequenceDir, deliveryCount, framing?.frameCount)) {
    const { size, sha256 } = await approvedFrame(sequenceDir, name);
    canvas ??= size;
    if (size.width !== canvas.width || size.height !== canvas.height)
      throw new Error(`Approved frame ${name} does not match the expected canvas.`);
    frames.push({ path: `${folder}/${name}`, sha256 });
  }
  return { frames, canvas: canvas! };
}

function checkUpscalePair(pair: z.infer<typeof upscalePair>, plate: Dimensions, count?: number) {
  if (pair.plate.width !== plate.width || pair.plate.height !== plate.height)
    throw new Error("Pair record dimensions do not match the current plate.");
  if (
    pair.frameCount < pair.inputFrameCount ||
    (count !== undefined && pair.inputFrameCount !== count)
  )
    throw new Error("Pair record count does not match the current plate.");
  const { width, height, content } = pair.target;
  if (content.x + content.width > width || content.y + content.height > height)
    throw new Error("Recorded content rectangle lies outside the approved frame canvas.");
}

async function openUpscaleModel(model: string) {
  const root = process.env.COMFYUI_UPSCALE_MODELS;
  if (!root) throw new Error(`Set COMFYUI_UPSCALE_MODELS to verify the local checkpoint ${model}.`);
  const file = await checked(resolve(root), model);
  if (!file) throw new Error(`Missing local upscale checkpoint ${model}.`);
  return file;
}

async function upscaleModelHash(model?: string) {
  if (!model) return;
  await using file = await openUpscaleModel(model);
  return await fileHash(file);
}

async function localUpscaleSource(dir: string, manifest: Manifest, plan: Record<Stage, Entry>) {
  const origin = manifest.finishNotes?.origin;
  if (!origin) return;
  if (origin.stage === "generation") {
    const saved = await publishedGeneration(dir, manifest, plan.guide);
    if (saved && saved.verified.outputHash === origin.outputHash) {
      const canvas = saved.plan.output;
      return {
        origin,
        canvas,
        frameCount: canvas.frameCount,
        fit: standInFit(saved.plan.inputs[0].dimensions, canvas),
        output: outputPath("generation", saved.verified.id),
      };
    }
  } else if (plan.repair.state === "verified" && plan.repair.outputHash === origin.outputHash) {
    const { canvas, fit } = plan.repair.repair!;
    return {
      origin,
      canvas,
      fit,
      frameCount: manifest.standIn!.frameCount,
      output: plan.repair.output!,
    };
  }
  throw new Error(
    "Derived sequence approval is stale. Verify the current guide and approve its new output.",
  );
}

async function upscaleFraming(dir: string, manifest: Manifest, plan: Record<Stage, Entry>) {
  const local = await localUpscaleSource(dir, manifest, plan);
  if (local) {
    const { plate, deliveryCount } = await upscalePlate(
      dir,
      manifest,
      plan.prepare,
      manifest.conform?.frameCount,
    );
    if (local.frameCount !== deliveryCount)
      throw new Error("The approved local sequence must cover exactly the conformed plate.");
    return {
      local,
      plate,
      deliveryCount,
      framing: { frameCount: deliveryCount, target: { ...local.canvas, content: local.fit } },
    };
  }
  const framing = await readUpscalePair(dir, manifest, plan.pair);
  const knownCount = manifest.conform?.frameCount ?? framing?.inputFrameCount;
  const { plate, deliveryCount } = await upscalePlate(dir, manifest, plan.prepare, knownCount);
  if (framing) checkUpscalePair(framing, plate, deliveryCount);
  return { plate, deliveryCount, framing };
}

function upscaleInputHash(sourceHash: string, upscale: UpscalePlan) {
  return digest(JSON.stringify(["upscale", 3, sourceHash, upscale]));
}

function upscaleClient(requiredAddress?: string) {
  const client = comfyClient(process.env.COMFYUI_URL || "http://127.0.0.1:8188");
  if (requiredAddress && requiredAddress !== client.address)
    throw new ShotStop(
      "blocked",
      "Set COMFYUI_URL to the recorded upscale address to run it again.",
    );
  return client;
}

function publishedUpscale(manifest: Manifest, sourceHash: string, upscale: UpscalePlan) {
  const verified = manifest.verified.upscale;
  if (!verified) return;
  const firstBatch = digest(JSON.stringify([verified.inputHash, 0]));
  const attempt = manifest.attempts.findLast(
    (job) => job.stage === "upscale" && job.inputHash === firstBatch && job.state === "completed",
  );
  if (!attempt?.address) return;
  const saved = { ...upscale, address: comfyClient(attempt.address).address };
  if (upscaleInputHash(sourceHash, saved) === verified.inputHash)
    return { inputHash: verified.inputHash, upscale: saved };
}

async function inspectUpscale(
  dir: string,
  manifest: Manifest,
  sourceHash: string,
  plan: Record<Stage, Entry>,
) {
  try {
    const config = manifest.upscale;
    if (!config) throw new Error("Configure upscale.frames with an approved PNG sequence.");
    const { address } = upscaleClient();
    const { plate, deliveryCount, framing, local } = await upscaleFraming(dir, manifest, plan);
    const { canvas, frames } = await upscaleSequence(dir, config.frames, framing, deliveryCount);
    if (local) await checkApprovedFrameCopies(dir, local.origin.stage, local.output, frames);
    const crop = framing?.target.content ?? { ...canvas, x: 0, y: 0 };
    const modelSha256 = await upscaleModelHash(config.model);
    const upscale: UpscalePlan = {
      address,
      plate,
      canvas,
      crop,
      frames,
      batchSize: upscaleBatchSize(plate, crop, !!config.model),
      model: config.model,
      modelSha256,
    };
    if (!process.env.COMFYUI_URL) {
      const saved = publishedUpscale(manifest, sourceHash, upscale);
      if (saved) return saved;
    }
    return {
      inputHash: upscaleInputHash(sourceHash, upscale),
      upscale,
    };
  } catch (error) {
    return { inputHash: digest("unavailable upscale input"), inputError: message(error) };
  }
}

function checkFinishOrigin(manifest: Manifest, { prepare, upscale }: Record<Stage, Entry>) {
  const notes = manifest.finishNotes;
  if (!notes) throw new Error("Declare finishNotes before publishing a preview.");
  if (!notes.origin && (manifest.standIn || manifest.verified.guide))
    throw new Error("Approve the current derived sequence in finishNotes.origin.");
  if (!notes.origin && notes.plateInputHash !== prepare.inputHash)
    throw new Error(
      "Approve the external frames against the current plate: check them, then copy stages.prepare.inputHash into finishNotes.plateInputHash.",
    );
  if (notes.origin && upscale.inputError) throw new Error(upscale.inputError);
}

async function checkApprovedFrameCopies(
  dir: string,
  stage: "generation" | "repair",
  output: string,
  frames: UpscalePlan["frames"],
) {
  for (const [index, { sha256 }] of frames.entries()) {
    const name =
      stage === "generation" ? generationFrame(index + 1) : `frames/${plateFrame(index)}`;
    await using frame = await checked(dir, join(output, "..", name));
    if (!frame || (await fileHash(frame)) !== sha256)
      throw new Error(
        `Approved PNG at index ${index} does not match the declared ${stage} output.`,
      );
  }
}

async function inspectFinish(dir: string, manifest: Manifest, plan: Record<Stage, Entry>) {
  try {
    if (!manifest.conform) throw new Error("Finish requires a conformed plate.");
    checkFinishOrigin(manifest, plan);
    await using file = await checked(dir, "grade.json");
    if (!file) throw new Error("Create grade.json (use {} for a neutral grade).");
    if ((await file.stat()).size > 4096) throw new Error("grade.json exceeds 4096 bytes.");
    const bytes = await file.readFile("utf8");
    const grade = gradeSettings.parse(JSON.parse(bytes));
    if (grade.redistort && !manifest.conform.lens)
      throw new Error("Redistortion requires the conform lens map.");
    const deps = stages.finish.deps.map((stage) => dependencyHash(stage, plan[stage]));
    const inputHash = digest(
      JSON.stringify([
        "finish",
        3,
        deps,
        bytes,
        manifest.finishNotes,
        manifest.standIn,
        manifest.repair,
        manifest.finishNotes?.origin && plan.guide.outputHash,
        rejectedFinishAttempts(manifest),
      ]),
    );
    return { inputHash, grade };
  } catch (error) {
    return {
      inputHash: digest("unavailable finish input"),
      inputError: `Finish: ${message(error)}`,
    };
  }
}

async function stageInputHash(
  dir: string,
  manifest: Manifest,
  sourceHash: string,
  name: Stage,
  plan: Record<Stage, Entry>,
): Promise<Pick<Entry, "inputHash" | "inputError">> {
  const { conform } = manifest;
  if (!conform) return fixtureInputHash(dir, manifest, sourceHash, name, plan);
  if (name === "prepare") {
    return inspectConformInputs(dir, sourceHash, conform);
  }
  if (name === "solve") {
    return {
      inputHash: digest(
        JSON.stringify([
          "solve",
          solveIdentity,
          dependencyHash("prepare", plan.prepare),
          manifest.solve,
        ]),
      ),
    };
  }
  if (name === "masks") return inspectMatteInputs(dir, conform.frameCount, manifest, plan.solve);
  if (name === "coverage" || name === "guide")
    return { inputHash: await reviewHash(dir, name, plan, manifest) };
  const bundles: Partial<Record<Stage, [number, unknown]>> = {
    cloud: [cloudVersion, cloudSettings(manifest.cloud)],
    scene: [sceneVersion, manifest.scene ?? {}],
  };
  const bundle = bundles[name];
  if (bundle) {
    const [version, settings] = bundle;
    return {
      inputHash: digest(
        JSON.stringify([
          name,
          version,
          stages[name].deps.map((dep) => dependencyHash(dep, plan[dep])),
          settings,
        ]),
      ),
    };
  }
  return fixtureInputHash(dir, manifest, sourceHash, name, plan);
}

async function inspectMeridianInputs(settings: Manifest["meridian"]) {
  if (!settings) return { inputs: [] };
  try {
    const hashes = [];
    for (const path of await checkMeridianInputs(settings)) {
      await using file = await open(path);
      hashes.push(await fileHash(file));
    }
    return { inputs: [settings, hashes] };
  } catch (error) {
    const inputError = message(error);
    return { inputs: [settings, inputError], inputError };
  }
}

async function fixtureInputHash(
  dir: string,
  manifest: Manifest,
  sourceHash: string,
  name: Stage,
  plan: Record<Stage, Entry>,
) {
  const { files } = stages[name];
  const deps = stageDependencies(name, manifest);
  const inputs = await Promise.all(
    files.map(async (file) => {
      if (file === "source") return sourceHash;
      await using input = await checked(dir, file);
      return input ? await fileHash(input) : null;
    }),
  );
  const { inputs: meridian, inputError } = await inspectMeridianInputs(
    name === "generation" ? manifest.meridian : undefined,
  );
  const inputHash = digest(
    JSON.stringify([
      name === "assess" ? assessmentVersion : fixtureVersion,
      name,
      deps.map((dep) => dependencyHash(dep, plan[dep])),
      inputs,
      ...(name === "assess" ? [manifest.assessmentOverrides ?? []] : []),
      ...meridian,
    ]),
  );
  return { inputHash, inputError };
}

async function inspect(dir: string, manifest: Manifest, selected: Stage[] = names) {
  await using _outputs = await checked(dir, managed, true);
  const sourceHash = await inspectSource(dir, manifest);
  const plan = {} as Record<Stage, Entry>;
  for (const name of selected) {
    const input = await inspectStage(dir, manifest, sourceHash, name, plan);
    const verified = manifest.verified[name];
    if (!verified) {
      plan[name] = { ...input, state: "pending" };
      continue;
    }
    const ready =
      currentStage(manifest, name, input, verified.inputHash) &&
      verifiedDependencies(name, manifest, plan) &&
      (await verifiedFile(dir, name, manifest));
    plan[name] = {
      ...input,
      state: ready ? "verified" : "stale",
      output: outputPath(name, verified.id),
      outputHash: verified.outputHash,
    };
  }
  return {
    sourceHash,
    stages: plan,
    delivery:
      selected.includes("finish") && plan.finish.state === "verified" ? "preview" : undefined,
  };
}

async function inspectStage(
  dir: string,
  manifest: Manifest,
  sourceHash: string,
  stage: Stage,
  plan: Record<Stage, Entry>,
) {
  if (stage === "pair") return inspectPair(manifest, plan);
  if (stage === "repair") return inspectRepair(dir, manifest, plan);
  if (stage === "upscale") return inspectUpscale(dir, manifest, sourceHash, plan);
  if (stage === "finish") return inspectFinish(dir, manifest, plan);
  if (isStandIn(stage, manifest)) return inspectGeneration(dir, manifest, plan.guide);
  return stageInputHash(dir, manifest, sourceHash, stage, plan);
}

function currentStage(
  manifest: Manifest,
  stage: Stage,
  input: Pick<Entry, "inputHash" | "inputError">,
  verifiedHash: string | undefined,
) {
  return (
    !input.inputError &&
    !generationDisabled(manifest, stage) &&
    verifiedHash === input.inputHash &&
    (stage !== "guide" || !sceneBlock(manifest, input.inputHash))
  );
}

function generationDisabled(manifest: Manifest, stage: Stage) {
  return stage === "generation" && !manifest.standIn;
}

function stageDependencies(stage: Stage, manifest: Manifest): readonly Stage[] {
  if (stage === "generation" && manifest.conform && manifest.meridian && !manifest.standIn)
    return ["pair"];
  return stages[stage].deps;
}

function verifiedDependencies(stage: Stage, manifest: Manifest, plan: Record<Stage, Entry>) {
  return stageDependencies(stage, manifest).every((dep) => plan[dep].state === "verified");
}

function ordered(target: Stage, manifest: Manifest): Stage[] {
  return [
    ...new Set([
      ...stageDependencies(target, manifest).flatMap((dep) => ordered(dep, manifest)),
      target,
    ]),
  ];
}

function spendBlock(manifest: Manifest, inputHash: string, costCents: number) {
  if (manifest.attempts.some(({ state }) => state === "unknown")) {
    return "Unknown provider status. Reconcile the recorded attempt before dispatching again.";
  }
  const { approval } = manifest;
  if (!approval) return "Spend approval required.";
  if (approval.inputHash !== inputHash) return "Stale approval. Approve the current input hash.";
  if (manifest.standIn && approval.ceilingCents !== 0)
    return "Stale approval. The stand-in plan requires a ceiling of zero cents.";
  const used = manifest.attempts
    .filter((attempt) => attempt.inputHash === inputHash)
    .reduce((sum, attempt) => sum + attempt.costCents, 0);
  if (used + costCents > approval.ceilingCents) return "Spend ceiling exceeded, including retries.";
}

async function tryLock(fd: number, mode: "exclusive" | "shared", wait = false) {
  if (process.platform === "darwin") return flockDarwin(fd, mode, wait);
  // The parent retains the same open file description after flock exits, even across SIGKILL.
  const timing = wait ? [] : ["--nonblock"];
  const result = await Bun.spawn(
    ["flock", `--${mode}`, ...timing, "--conflict-exit-code", "75", "3"],
    {
      stdio: ["ignore", "ignore", "inherit", fd],
    },
  ).exited;
  if (result !== 0 && result !== 75) throw new Error("Cannot lock the shot directory with flock.");
  return result === 0;
}

async function checkCancellation(work: string, id: string) {
  await using signal = await checked(work, cancelFile(id));
  if (signal)
    throw new ShotStop("cancelled", "Run cancelled. Use resume to continue from verified outputs.");
}

async function checkStageInputs(
  root: FileHandle,
  manifest: Manifest,
  stage: Stage,
  inputHash: string,
) {
  const { stages: latest } = await inspect(fdPath(root), manifest);
  if (!verifiedDependencies(stage, manifest, latest)) {
    throw new ShotStop(
      "blocked",
      "Stage dependencies lost verification. Use resume to rebuild them.",
    );
  }
  const { inputError } = latest[stage];
  if (inputError) throw new ShotStop("blocked", inputError);
  if (latest[stage].inputHash !== inputHash) {
    throw new ShotStop(
      "blocked",
      "Stage inputs changed during the run. Use resume with the current inputs.",
    );
  }
  return latest[stage];
}

async function dispatch(
  root: FileHandle,
  work: string,
  manifest: Manifest,
  active: Run,
  inputHash: string,
  costCents: number,
  address?: string,
  batch?: { id: string; promptSha256: string },
) {
  const upscale = active.stage === "upscale";
  const reason = upscale ? undefined : spendBlock(manifest, inputHash, costCents);
  if (reason) throw new ShotStop("blocked", reason);
  await checkCancellation(work, active.id);
  const attempt: Attempt = {
    id: active.id,
    inputHash,
    costCents,
    state: "unknown",
    ...(address ? { address } : {}),
    ...(batch ? { ...batch, stage: "upscale", runId: active.id } : {}),
  };
  manifest.attempts.push(attempt);
  await save(root, manifest);
  await writeNew(join(work, `dispatch-${attempt.id}`), JSON.stringify(attempt));
  return attempt;
}

async function artifactHashes(candidate: string, files: string[], sync: boolean) {
  const hashes = [];
  for (const name of files) {
    await using file = await checked(candidate, name);
    if (!file) return undefined;
    if (sync) await file.sync();
    hashes.push(await fileHash(file));
  }
  return hashes;
}

async function outputHash(candidate: string, files: string[], sync = false) {
  const hashes = await artifactHashes(candidate, files, sync);
  return hashes && outputDigest(hashes);
}

function sequenceFileCounts(files: string[]) {
  const sequences = new Map<string, number>();
  for (const name of files) {
    const slash = name.indexOf("/");
    if (slash === -1) continue;
    const folder = name.slice(0, slash);
    sequences.set(folder, (sequences.get(folder) ?? 0) + 1);
  }
  return sequences;
}

async function stageOutputHash(candidate: string, stage: Stage, manifest: Manifest) {
  const files = await stageFiles(candidate, stage, manifest);
  if (!files) return undefined;
  // The digest requires every expected file. The count rules out additional entries.
  for (const [folder, count] of sequenceFileCounts(files)) {
    await using sequence = await checked(candidate, folder, true);
    if (!sequence || (await readdir(fdPath(sequence))).length !== count) return undefined;
  }
  return outputHash(candidate, files);
}

async function stageFiles(candidate: string, stage: Stage, manifest: Manifest) {
  return stage === "upscale"
    ? publishedUpscaleFiles(candidate, manifest.upscale?.model)
    : artifactNames(stage, manifest);
}

async function publishedUpscaleFiles(candidate: string, model?: string) {
  await using result = await checked(candidate, artifact);
  if (!result) return;
  try {
    const { frameCount, batchSize } = z
      .object({ frameCount: upscaleCount, batchSize: z.int().min(1).max(maxUpscaleBatch) })
      .parse(JSON.parse(await result.readFile("utf8")));
    return upscaleFiles(frameCount, batchSize, model);
  } catch {
    return;
  }
}

async function verifyOutput(candidate: string, stage: Stage, manifest: Manifest, expected: string) {
  if ((await stageOutputHash(candidate, stage, manifest)) !== expected)
    throw new Error("Output validation failed.");
}

async function assessSource(root: FileHandle, manifest: Manifest) {
  await using source = await checked(fdPath(root), manifest.source);
  if (!source || (await fileHash(source)) !== manifest.sourceHash) {
    throw new SourceUnavailable("Source changed. Start a new shot for a replacement take.");
  }
  const { report, jpeg } = await assessCapture(fdPath(source, process.pid));
  if ((await fileHash(source)) !== manifest.sourceHash) {
    throw new SourceUnavailable(
      "Source changed during assessment. Restore it or start a new shot.",
    );
  }
  const bytes = `${JSON.stringify({ ...report, overrides: manifest.assessmentOverrides ?? [] }, null, 2)}\n`;
  return [bytes, jpeg];
}

async function snapshotTrack(dir: string, candidate: string, path?: string) {
  if (!path) return undefined;
  await using track = await openTrack(dir, path);
  if (!track) throw new ShotStop("blocked", `Track not found: ${path}`);
  const bytes = await track.readFile();
  await writeNew(join(candidate, "track"), bytes);
  return digest(bytes);
}

async function validateConformOutput(
  source: FileHandle,
  candidate: string,
  conform: NonNullable<Manifest["conform"]>,
) {
  await using plate = await checked(candidate, "plate.mov");
  await using mapping = await checked(candidate, artifact);
  if (!plate || !mapping) throw new Error("Conform did not produce a plate and frame map.");
  await validateConformPlate(
    fdPath(source, process.pid),
    fdPath(plate, process.pid),
    fdPath(mapping, process.pid),
    conform,
  );
}

async function writeConformOutput(
  root: FileHandle,
  staging: FileHandle,
  manifest: Manifest,
  conform: NonNullable<Manifest["conform"]>,
  inputHash: string,
  files: string[],
) {
  const candidate = fdPath(staging);
  const dir = fdPath(root);
  await using source = await checked(dir, manifest.source);
  if (!source) throw new SourceUnavailable(`Source not found: ${manifest.source}`);
  const sourceHash = await fileHash(source);
  if (sourceHash !== manifest.sourceHash) {
    throw new SourceUnavailable("Source changed. Start a new shot for a replacement take.");
  }
  const trackHash = await snapshotTrack(dir, candidate, conform.track);
  if (prepareHash(sourceHash, conform, trackHash) !== inputHash) {
    throw new ShotStop(
      "blocked",
      "Track changed during the run. Use resume with the current inputs.",
    );
  }
  await conformPlate(fdPath(source, process.pid), fdPath(staging, process.pid), conform);
  const expected = await outputHash(candidate, files, true);
  if (!expected) throw new Error("Conform did not produce all plate artifacts.");
  await validateConformOutput(source, candidate, conform);
  if ((await fileHash(source)) !== sourceHash) {
    throw new SourceUnavailable("Source changed during conform. Restore it or start a new shot.");
  }
  return expected;
}

async function approvedSolve(options: Manifest["solve"]) {
  const mac = await macSolve(options?.metersPerUnit);
  if (mac?.reasons) throw new ShotStop("blocked", mac.reasons.join(" "));
  const solver = mac ?? (await approvedSolveRuntime());
  const requested = options?.checkpointSha256;
  if (requested && requested !== solver.receipt.checkpointSha256) {
    throw new ShotStop(
      "blocked",
      "Pi3X checkpoint SHA-256 does not match shot.solve.checkpointSha256.",
    );
  }
  return solver;
}

async function approvedSolveRuntime() {
  const { runtime, report } = await solvePreflight();
  if (!runtime) {
    const reasons = report.checks.flatMap((check) =>
      check.status === "blocked" ? [check.detail] : [],
    );
    throw new ShotStop("blocked", reasons.join(" "));
  }
  return { runtime, receipt: { checkpointSha256: await hashCheckpoint(runtime) } };
}

async function produceSolve(
  solver: Awaited<ReturnType<typeof approvedSolve>>,
  root: FileHandle,
  plate: FileHandle,
  staging: FileHandle,
  shape: Awaited<ReturnType<typeof solvePlate>>,
  scale?: number,
) {
  if ("folder" in solver) {
    if (solver.receipt.plateSha256 !== (await fileHash(plate))) {
      throw new ShotStop("blocked", "The Mac solve used a different prepared plate.");
    }
    await copyMacSolve(solver.folder, fdPath(staging), shape.count);
    return "mps";
  }
  await runSolve(solver.runtime, root, plate, staging, shape, scale);
  if (solver.receipt.checkpointSha256 !== (await hashCheckpoint(solver.runtime))) {
    throw new Error("Pi3X checkpoint SHA-256 changed during the solve.");
  }
  return "cuda";
}

async function writeSolveOutput(
  root: FileHandle,
  staging: FileHandle,
  manifest: Manifest,
  files: string[],
) {
  const solver = await approvedSolve(manifest.solve);
  const { checkpointSha256 } = solver.receipt;
  const prepared = manifest.verified.prepare;
  if (!prepared || !(await verifiedFile(fdPath(root), "prepare", manifest))) {
    throw new ShotStop(
      "blocked",
      "Solve requires a verified prepared plate. Use resume to rebuild it.",
    );
  }
  const directory = `${managed}/${outputDir("prepare", prepared.id)}`;
  await using plate = await checked(fdPath(root), `${directory}/plate.mov`);
  await using map = await checked(fdPath(root), `${directory}/${artifact}`);
  if (!plate || !map) throw new Error("The prepared plate or its frame map is missing.");
  const input = fdPath(plate, process.pid);
  const destination = fdPath(staging, process.pid);
  const shape = await solvePlate(input, await map.readFile("utf8"));
  const scale = manifest.solve?.metersPerUnit;
  const device = await produceSolve(solver, root, plate, staging, shape, scale);
  const hashes = await artifactHashes(fdPath(staging), files.slice(1), true);
  const record = await solveRecord(input, destination, shape, checkpointSha256, device, scale);
  if (!hashes) throw new Error("Solve did not produce all expected artifacts.");
  const bytes = `${JSON.stringify(record, null, 2)}\n`;
  await writeNew(join(fdPath(staging), artifact), bytes);
  return outputDigest([digest(bytes), ...hashes]);
}

async function generateMissingMattes(
  root: FileHandle,
  staging: FileHandle,
  solved: string,
  picture: string,
  shape: { count: number; width: number; height: number },
  layers: Awaited<ReturnType<typeof matteInputs>>,
  manifest: Manifest,
) {
  const incomplete = layers.filter(({ inputs }) => inputs.length !== shape.count);
  if (!incomplete.length) return null;
  if (layers.some(({ inputs }) => inputs.length))
    await processMasks("validate", fdPath(staging, process.pid), picture, shape);
  const { runtime, reasons } = await sam3Preflight();
  if (!runtime) {
    const missing = incomplete.map(({ kind, inputs }) => {
      const present = new Set(inputs.map(([name]) => name));
      const firstMissing = matteNames(shape.count).find((name) => !present.has(name));
      return `${matteFolder}/${kind}/${firstMissing}`;
    });
    throw new ShotStop(
      "blocked",
      `Missing mattes (first per layer): ${missing.join(", ")}. ${reasons.join(" ")}`,
    );
  }
  const passes = Object.fromEntries(
    incomplete.map(({ kind }) => [
      kind,
      kind === "sky" ? ["sky"] : (manifest.masks?.keywords ?? ["person"]),
    ]),
  );
  await using video = await checked(fdPath(root), `${solved}/video.mp4`);
  await using checkpoint = await checked("/", (await realpath(runtime.checkpoint)).slice(1));
  if (!video || !checkpoint) throw new Error("The solve video or SAM3 checkpoint is missing.");
  const checkpointSha256 = await fileHash(checkpoint);
  await runSam3(runtime, root, video, staging, checkpoint, shape, passes);
  if ((await fileHash(checkpoint)) !== checkpointSha256)
    throw new Error("SAM3 checkpoint changed during mask generation.");
  return { checkpointSha256, passes };
}

async function writeMasksOutput(
  root: FileHandle,
  staging: FileHandle,
  manifest: Manifest,
  count: number,
  inputHash: string,
  files: string[],
) {
  const dir = fdPath(root);
  const candidate = fdPath(staging);
  const { prepare, solve } = manifest.verified;
  if (!prepare || !solve || !(await verifiedFile(dir, "solve", manifest))) {
    throw new ShotStop("blocked", "Masks require a verified solve. Use resume to rebuild it.");
  }
  const prepared = `${managed}/${outputDir("prepare", prepare.id)}`;
  const solved = `${managed}/${outputDir("solve", solve.id)}`;
  await using plate = await checked(dir, `${prepared}/plate.mov`);
  await using record = await checked(dir, `${solved}/${artifact}`);
  if (!plate || !record) throw new Error("The verified plate or solve record is missing.");
  const { frameCount, plate: size } = maskShape.parse(JSON.parse(await record.readFile("utf8")));
  if (frameCount !== count) throw new Error("Solve and masks frame counts do not match.");
  const shape = { count, ...size };
  const layers = await matteInputs(dir, count, {
    dir: candidate,
    byteLimit: matteByteLimit(shape),
  });
  if (masksHash(solve.outputHash, manifest, layers) !== inputHash) {
    throw new ShotStop(
      "blocked",
      "Mattes changed during the run. Use resume with the current inputs.",
    );
  }
  const destination = fdPath(staging, process.pid);
  const picture = fdPath(plate, process.pid);
  const generation = await generateMissingMattes(
    root,
    staging,
    solved,
    picture,
    shape,
    layers,
    manifest,
  );
  await processMasks("compose", destination, picture, shape, generation);
  await rm(join(candidate, matteFolder), { recursive: true, force: true });
  await rm(join(candidate, "generated"), { recursive: true, force: true });
  const expected = await outputHash(candidate, files, true);
  if (!expected) throw new Error("Masks did not produce all expected artifacts.");
  return expected;
}

async function writeCloudOutput(
  root: FileHandle,
  staging: FileHandle,
  manifest: Manifest,
  files: string[],
) {
  const dir = fdPath(root);
  const { prepare, solve, masks } = manifest.verified;
  if (!prepare || !solve || !masks) throw new Error("Cloud requires a plate, solve and masks.");
  await using plate = await checked(
    dir,
    `${managed}/${outputDir("prepare", prepare.id)}/plate.mov`,
  );
  await using depth = await checked(dir, `${managed}/${outputDir("solve", solve.id)}`, true);
  await using mattes = await checked(dir, `${managed}/${outputDir("masks", masks.id)}`, true);
  if (!plate || !depth || !mattes) throw new Error("Cloud inputs are missing.");
  await runCloud(
    fdPath(plate, process.pid),
    fdPath(depth, process.pid),
    fdPath(mattes, process.pid),
    fdPath(staging, process.pid),
    cloudSettings(manifest.cloud),
  );
  const expected = await outputHash(fdPath(staging), files, true);
  if (!expected) throw new Error("Cloud did not produce all expected artifacts.");
  await using subject = await checked(fdPath(staging), "subject", true);
  await subject?.sync();
  return expected;
}

async function writeSceneOutput(
  root: FileHandle,
  staging: FileHandle,
  manifest: Manifest,
  count: number,
  files: string[],
) {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), "shot-scene-")));
  try {
    await mkdir(join(scratch, "subject"));
    for (const [stage, inputs] of [
      ["prepare", [["plate.mov", "plate.mov"]]],
      [
        "solve",
        [
          [artifact, "solve.json"],
          ["cameras.npz", "cameras.npz"],
        ],
      ],
      [
        "masks",
        Array.from({ length: count }, (_, i) => {
          const name = `subject/${String(i).padStart(5, "0")}.png`;
          return [name, name] as const;
        }),
      ],
      [
        "cloud",
        [[artifact, "cloud.json"], ...cloudFiles(count).map((name) => [name, name] as const)],
      ],
    ] as const) {
      const verified = manifest.verified[stage];
      if (!verified) throw new Error(`Scene requires a verified ${stage}.`);
      const directory = `${managed}/${outputDir(stage, verified.id)}`;
      for (const [name, target] of inputs) {
        await using input = await checked(fdPath(root), `${directory}/${name}`);
        if (!input) throw new Error(`Missing scene input: ${stage}/${name}`);
        await copyFile(fdPath(input), join(scratch, target), constants.COPYFILE_EXCL);
      }
    }
    await runScene(scratch, fdPath(staging), count, manifest.scene);
    const expected = await outputHash(fdPath(staging), files, true);
    if (!expected) throw new Error("Scene did not produce a Blender bundle.");
    return expected;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

async function writeCoverageOutput(
  root: FileHandle,
  staging: FileHandle,
  manifest: Manifest,
  count: number,
  inputHash: string,
  files: string[],
) {
  const scene = manifest.verified.scene;
  if (!scene) throw new Error("Coverage requires a verified scene.");
  const dir = fdPath(root);
  const bundle = `${managed}/${outputDir("scene", scene.id)}`;
  const candidate = fdPath(staging);
  const scratch = await mkdtemp(join(candidate, "coverage-inputs-"));
  try {
    await mkdir(join(scratch, "cloud-full"));
    for (const name of artifactNames("scene", manifest)) {
      await using source = await checked(dir, `${bundle}/${name}`);
      if (!source) throw new Error(`Missing coverage input: ${name}`);
      await copyFile(fdPath(source), join(scratch, name), constants.COPYFILE_EXCL);
    }
    if ((await stageOutputHash(scratch, "scene", manifest)) !== scene.outputHash)
      throw new ShotStop("blocked", "Scene changed during coverage. Rebuild the verified scene.");
    await using artist = await checked(dir, "camera.blend");
    let cameraHash: string | undefined;
    if (artist) {
      const path = join(scratch, "camera.blend");
      await copyFile(fdPath(artist), path);
      await using copy = await checked(scratch, "camera.blend");
      cameraHash = await fileHash(copy!);
    }
    if (coverageHash(scene.outputHash, cameraHash) !== inputHash)
      throw new ShotStop("blocked", "Working scene changed during coverage. Run coverage again.");
    await runCoverage(await realpath(scratch), fdPath(staging, process.pid), count);
    for (const name of ["camera.blend", "plate.mov", "cloud-full"])
      await rename(join(scratch, name), join(candidate, name));
    const expected = await outputHash(candidate, files, true);
    if (!expected) throw new Error("Coverage did not produce a complete reviewed bundle.");
    await using cache = await checked(candidate, "cloud-full", true);
    await cache?.sync();
    return expected;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

async function guideCheckpoint(cache: string, inputHash: string, frame: number) {
  await using record = await checked(cache, checkpointName(frame));
  if (!record || (await record.stat()).size > 1024) return;
  const bytes = await record.readFile("utf8");
  const names = frameFiles(frame);
  const hashes = await artifactHashes(cache, names, false);
  if (hashes && bytes === checkpointRecord(inputHash, frame, hashes)) return hashes;
}

async function saveGuideFrame(
  scratch: string,
  store: FileHandle,
  inputHash: string,
  frame: number,
) {
  const cache = fdPath(store);
  const names = frameFiles(frame);
  const record = checkpointName(frame);
  await rm(join(cache, record), { force: true });
  for (const name of names) {
    const destination = join(cache, name);
    await rm(destination, { force: true });
    await copyFile(join(scratch, name), destination, constants.COPYFILE_EXCL);
    await rm(join(scratch, name));
  }
  const hashes = await artifactHashes(cache, names, true);
  if (!hashes) throw new Error(`Guide frame ${frame} is incomplete.`);
  const temp = join(cache, `${record}.tmp`);
  await rm(temp, { force: true });
  await writeNew(temp, checkpointRecord(inputHash, frame, hashes));
  await rename(temp, join(cache, record));
  await store.sync();
}

async function copyGuideFrames(cache: string, frames: string, inputHash: string, count: number) {
  await mkdir(frames);
  for (const frame of frameRange(count)) {
    const hashes = await guideCheckpoint(cache, inputHash, frame);
    if (!hashes) throw new Error(`Guide frame ${frame} lost verification.`);
    const names = frameFiles(frame);
    for (const name of names) {
      await using input = await checked(cache, name);
      if (!input) throw new Error(`Missing guide frame file: ${name}`);
      await copyFile(
        fdPath(input),
        join(frames, name),
        constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE,
      );
    }
    if (JSON.stringify(await artifactHashes(frames, names, true)) !== JSON.stringify(hashes))
      throw new Error(`Guide frame ${frame} changed during publication.`);
    await writeNew(join(frames, checkpointName(frame)), checkpointRecord(inputHash, frame, hashes));
  }
}

async function renderMissingGuideFrames(
  dir: string,
  manifest: Manifest,
  store: FileHandle,
  inputHash: string,
  missing: number[],
  settings: Parameters<typeof renderGuide>[2],
  cancellation: () => Promise<void>,
) {
  const scratch = await mkdtemp(join(tmpdir(), "guide-render-"));
  try {
    await snapshotSceneBundle(dir, manifest, scratch, "coverage");
    await cancellation();
    await renderGuide(await realpath(scratch), missing, settings, async (frame) => {
      await saveGuideFrame(scratch, store, inputHash, frame);
      await cancellation();
    });
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

async function snapshotSceneBundle(
  dir: string,
  manifest: Manifest,
  scratch: string,
  stage: "scene" | "coverage",
) {
  const reviewed = manifest.verified[stage]!;
  const source = `${managed}/${outputDir(stage, reviewed.id)}`;
  await mkdir(join(scratch, "cloud-full"));
  for (const name of artifactNames(stage, manifest)) {
    await using input = await checked(dir, `${source}/${name}`);
    if (!input) throw new Error(`Missing reviewed guide input: ${name}`);
    await copyFile(
      fdPath(input),
      join(scratch, name),
      constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE,
    );
  }
  await verifyOutput(scratch, stage, manifest, reviewed.outputHash);
}

async function writeGuideOutput(
  root: FileHandle,
  staging: FileHandle,
  manifest: Manifest,
  count: number,
  inputHash: string,
  files: string[],
  cancellation: () => Promise<void>,
) {
  const dir = fdPath(root);
  const reviewed = manifest.verified.coverage;
  if (!reviewed) throw new Error("Guide requires verified coverage.");
  const settings = guideOptions.parse(manifest.guide ?? {});
  const scene = manifest.verified.scene!;
  await using sceneRecord = await checked(dir, outputPath("scene", scene.id));
  const provenance = z
    .object({
      plate: maskShape.shape.plate,
      geometry: z.string().nullable(),
      scale: z.object({ units: z.enum(["relative", "metres"]) }),
    })
    .parse(JSON.parse(await sceneRecord!.readFile("utf8")));
  await using outputs = await checked(dir, managed, true);
  if (!outputs) throw new Error("Missing shot outputs directory.");
  const cacheName = `guide-frames-${inputHash}`;
  await mkdir(join(fdPath(outputs), cacheName), { recursive: true, mode: 0o700 });
  await using store = await open(join(fdPath(outputs), cacheName), directoryFlags);
  await outputs.sync();
  const cache = fdPath(store);
  const missing = [];
  for (const frame of frameRange(count))
    if (!(await guideCheckpoint(cache, inputHash, frame))) missing.push(frame);
  if (missing.length)
    await renderMissingGuideFrames(
      dir,
      manifest,
      store,
      inputHash,
      missing,
      { ...settings, plate: provenance.plate },
      cancellation,
    );
  const candidate = fdPath(staging, process.pid);
  const frames = join(candidate, "frames");
  await copyGuideFrames(cache, frames, inputHash, count);
  await cancellation();
  await guideClips(frames, candidate, settings.percentage);
  await using image = await checked(frames, frameFiles(1)[0]!);
  const header = Buffer.alloc(24);
  await image!.read(header);
  const radiusCheck: unknown = await Bun.file(join(frames, "00001-radius.json")).json();
  await writeNew(
    join(candidate, artifact),
    `${JSON.stringify(
      {
        stage: "guide",
        inputHash,
        approvedBy: manifest.sceneApproval!.approvedBy,
        reviewedCoverage: outputPath("coverage", reviewed.id),
        reviewedHash: reviewed.outputHash,
        geometry: provenance.geometry,
        depthUnits: provenance.scale.units,
        ...settings,
        frameCount: count,
        width: header.readUInt32BE(16),
        height: header.readUInt32BE(20),
        pixelAspect: [1, 1],
        fps: 24,
        radiusCheck,
      },
      null,
      2,
    )}\n`,
  );
  const expected = await outputHash(candidate, files, true);
  if (!expected) throw new Error("Guide did not produce all expected artifacts.");
  await using folder = await checked(candidate, "frames", true);
  await folder!.sync();
  return expected;
}

async function snapshotStageFiles(
  root: string,
  manifest: Manifest,
  stage: Stage,
  destination: (name: string) => string | undefined,
) {
  const verified = manifest.verified[stage];
  if (!verified) throw new Error(`Missing verified ${stage}.`);
  await using bundle = await checked(root, `${managed}/${outputDir(stage, verified.id)}`, true);
  if (!bundle) throw new Error(`Missing verified ${stage} directory.`);
  const hashes = [];
  const files = await stageFiles(fdPath(bundle), stage, manifest);
  if (!files) throw new Error(`Missing verified ${stage} file list.`);
  for (const name of files) {
    await using input = await checked(fdPath(bundle), name);
    if (!input) throw new Error(`Missing verified input ${stage}/${name}.`);
    const path = destination(name);
    if (path) {
      await copyFile(fdPath(input), path, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
      await using copy = await open(path, readFlags);
      hashes.push(await fileHash(copy));
    } else hashes.push(await fileHash(input));
  }
  if (outputDigest(hashes) !== verified.outputHash)
    throw new ShotStop("blocked", `Verified ${stage} changed during snapshot.`);
}

async function encodePreview(
  scratch: string,
  destination: string,
  selected: string,
  encoding: "srgb" | "bt709",
  grade: Entry["grade"],
) {
  const output = await probeCommand(
    [
      "uv",
      "run",
      "--locked",
      "--offline",
      "--project",
      join(import.meta.dir, "../.."),
      "python",
      "-B",
      join(import.meta.dir, "../finish/export.py"),
      scratch,
      destination,
      join(scratch, selected),
      encoding,
      JSON.stringify(grade),
    ],
    300_000,
  );
  const result = z
    .looseObject({ error: z.string().optional() })
    .parse(JSON.parse(new TextDecoder().decode(output)));
  if (result.error) throw new Error(`Finish: ${result.error}`);
  return result;
}

function rejectedFinishAttempts(manifest: Manifest) {
  return manifest.attempts
    .filter(({ state, stage }) => {
      const rejected = state === "failed" || state === "invalid-output";
      return rejected && (stage === "upscale" || manifest.finishNotes?.origin !== undefined);
    })
    .map(({ id, stage = "generation", state, promptId, failureReason }) => ({
      stage,
      attemptId: id,
      state,
      promptId,
      reason: failureReason,
      evidence:
        state === "invalid-output"
          ? `${managed}/${stage === "upscale" ? upscaleFailureName(id) : failureName(id)}`
          : undefined,
    }));
}

function finishDisclosures(manifest: Manifest) {
  const { origin, standIns, generatedRegions, aiAssistance } = manifest.finishNotes!;
  const generated = origin && manifest.verified.generation;
  return {
    origin,
    standIns: generated
      ? ["Local ComfyUI generation without model inference", ...standIns]
      : standIns,
    generatedRegions: generated
      ? [
          `Guide content across frames 0–${manifest.standIn!.frameCount - 1} used the local stand-in`,
          ...generatedRegions,
        ]
      : generatedRegions,
    aiAssistance: manifest.upscale?.model
      ? [`Upscale model: ${manifest.upscale.model}`, ...aiAssistance]
      : aiAssistance,
    guide: origin && manifest.verified.guide,
    generation: generated,
    repair: origin?.stage === "repair" ? manifest.verified.repair : undefined,
    rejectedAttempts: rejectedFinishAttempts(manifest),
  };
}

async function writeFinishOutput(
  root: FileHandle,
  staging: FileHandle,
  manifest: Manifest,
  { inputHash, grade }: Entry,
  files: string[],
  cancellation: () => Promise<void>,
) {
  const dir = fdPath(root);
  const candidate = fdPath(staging, process.pid);
  const scratch = await mkdtemp(join(candidate, "finish-inputs-"));
  const selected = manifest.upscale?.model ? "frames" : "control";
  try {
    await mkdir(join(scratch, selected));
    const prepare = {
      [artifact]: "prepare.json",
      "plate.mov": "plate.mov",
      "lens.npz": "lens.npz",
    } as Record<string, string>;
    await snapshotStageFiles(
      dir,
      manifest,
      "prepare",
      (name) => prepare[name] && join(scratch, prepare[name]),
    );
    await snapshotStageFiles(dir, manifest, "upscale", (name) => {
      if (name === artifact) return join(scratch, "upscale.json");
      if (name.startsWith(`${selected}/`)) return join(scratch, name);
    });
    await cancellation();
    const encoding = manifest.finishNotes!.origin ? "srgb" : "bt709";
    const result = await encodePreview(scratch, candidate, selected, encoding, grade);
    await writeNew(
      join(candidate, artifact),
      `${JSON.stringify(
        {
          stage: "finish",
          status: "preview",
          inputHash,
          ...result,
          grade,
          sourceSha256: manifest.sourceHash,
          ...finishDisclosures(manifest),
          settings: {
            conform: manifest.conform,
            standIn: manifest.standIn,
            repair: manifest.repair,
            selected,
          },
          upscale: await Bun.file(join(scratch, "upscale.json")).json(),
          inputs: { prepare: manifest.verified.prepare, upscale: manifest.verified.upscale },
        },
        null,
        2,
      )}\n`,
    );
    const expected = await outputHash(candidate, files, true);
    if (!expected) throw new Error("Finish did not produce both preview files and the report.");
    return expected;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

async function readPairFrameMap(scratch: string, count: number) {
  const plateRecord = z
    .object({
      fps: z.literal(24),
      picture: maskShape.shape.plate,
      frames: z.array(z.object({ outputIndex: z.int(), sourceIndex: z.int(), sourcePts: z.int() })),
    })
    .parse(await Bun.file(join(scratch, "prepare.json")).json());
  if (
    plateRecord.frames.length !== count ||
    plateRecord.frames.some(({ outputIndex }, index) => outputIndex !== index)
  )
    throw new Error("Conform frame map does not cover each plate index in order.");
  const guideRecord = maskShape.shape.plate
    .extend({ frameCount: z.literal(count), fps: z.literal(24) })
    .parse(await Bun.file(join(scratch, "guide.json")).json());
  const guideFrames = [];
  for (const { outputIndex } of plateRecord.frames) {
    const path = join(scratch, "frames", frameFiles(outputIndex + 1)[0]!);
    await using image = await open(path, readFlags);
    const header = Buffer.alloc(24);
    if (
      (await image.read(header)).bytesRead !== header.length ||
      header.readUInt32BE(16) !== guideRecord.width ||
      header.readUInt32BE(20) !== guideRecord.height
    )
      throw new Error(`Unexpected guide size for plate index ${outputIndex}.`);
    guideFrames.push(path);
  }
  return { plateRecord, guideFrames };
}

async function writePairOutput(
  root: FileHandle,
  staging: FileHandle,
  manifest: Manifest,
  count: number,
  inputHash: string,
  files: string[],
  cancellation: () => Promise<void>,
) {
  const candidate = fdPath(staging, process.pid);
  const scratch = await mkdtemp(join(candidate, "pair-inputs-"));
  try {
    await mkdir(join(scratch, "frames"));
    for (const stage of stages.pair.deps) {
      await snapshotStageFiles(fdPath(root), manifest, stage, (name) => {
        if (name === artifact) return join(scratch, `${stage}.json`);
        if (name === "plate.mov" || name.endsWith("-colour.png")) return join(scratch, name);
      });
      await cancellation();
    }
    const { plateRecord, guideFrames } = await readPairFrameMap(scratch, count);
    const { width, height } = plateRecord.picture;
    const plan = pairPlan(width, height, count, manifest.pair?.padTail ?? false);
    const decodedSha256 = await writePair(
      join(scratch, "plate.mov"),
      { pattern: join(scratch, "frames/%05d-colour.png"), frames: guideFrames },
      candidate,
      plan,
    );
    await cancellation();
    const frames = Array.from({ length: plan.frameCount }, (_, outputIndex) => {
      const plateIndex = Math.min(outputIndex, count - 1);
      const { sourceIndex, sourcePts } = plateRecord.frames[plateIndex]!;
      return { outputIndex, plateIndex, sourceIndex, sourcePts };
    });
    await writeNew(
      join(candidate, artifact),
      `${JSON.stringify({ stage: "pair", inputHash, ...plan, frames, decodedSha256 }, null, 2)}\n`,
    );
    const expected = await outputHash(candidate, files, true);
    if (!expected) throw new Error("Pair did not produce all expected artifacts.");
    return expected;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

async function writeRepairOutput(
  root: FileHandle,
  staging: FileHandle,
  manifest: Manifest,
  { inputHash, repair }: Entry,
  files: string[],
  cancellation: () => Promise<void>,
) {
  const dir = fdPath(root);
  const candidate = fdPath(staging, process.pid);
  const scratch = await mkdtemp(join(candidate, "repair-inputs-"));
  const { mattes, canvas, guide, fit } = repair!;
  const frames = new Set(mattes.map(({ frame }) => frame));
  const depths = new Set(
    [...frames].map((frame) => `depths/${plateFrame(frame).replace(/png$/, "exr")}`),
  );
  const geometry = new Set(
    [...frames].flatMap((frame) =>
      frameFiles(frame + 1)
        .filter((name) => /-(repair\.exr|camera\.json)$/.test(name))
        .map((name) => `frames/${name}`),
    ),
  );
  try {
    const outputFrames = join(candidate, "frames");
    await mkdir(outputFrames);
    await snapshotStageFiles(dir, manifest, "generation", (name) => {
      if (name !== artifact)
        return join(outputFrames, plateFrame(Number(basename(name, ".png")) - 1));
    });
    if (frames.size) {
      const selections = {
        prepare: (name: string) => (name === "plate.mov" ? join(scratch, name) : undefined),
        solve: (name: string) =>
          name === artifact
            ? join(scratch, "solve.json")
            : name === "cameras.npz" || depths.has(name)
              ? join(scratch, basename(name))
              : undefined,
        guide: (name: string) => (geometry.has(name) ? join(scratch, basename(name)) : undefined),
      };
      for (const stage of ["prepare", "solve", "guide"] as const) {
        await cancellation();
        await snapshotStageFiles(dir, manifest, stage, selections[stage]);
      }
      for (const { id, frame, path, sha256 } of mattes) {
        await using matte = await checked(dir, path);
        if (
          !matte ||
          (await snapshotMatte(matte, `${id}-${plateFrame(frame)}`, {
            dir: scratch,
            byteLimit: 64 * 1024 + 4 * canvas.width * canvas.height,
          })) !== sha256
        )
          throw new ShotStop("blocked", `Repair matte changed: ${path}`);
      }
    }
    const plan = { guide, canvas, fit, scene: manifest.scene ?? {}, defects: manifest.repair };
    await writeNew(join(scratch, "plan.json"), JSON.stringify(plan));
    await cancellation();
    const bytes = await probeCommand(
      [
        "uv",
        "run",
        "--locked",
        "--offline",
        "--directory",
        join(import.meta.dir, "../.."),
        "python",
        "-B",
        "-m",
        "src.repair.repair",
        scratch,
      ],
      300_000,
    );
    const result = z
      .looseObject({ error: z.string().optional() })
      .parse(JSON.parse(new TextDecoder().decode(bytes)));
    if (result.error) throw new ShotStop("blocked", `Repair: ${result.error}`);
    await writeNew(
      join(candidate, artifact),
      `${JSON.stringify(
        {
          stage: "repair",
          inputHash,
          ...result,
          canvas,
          fit,
          defects: manifest.repair,
          native: manifest.verified.generation,
        },
        null,
        2,
      )}\n`,
    );
    const expected = await outputHash(candidate, files, true);
    if (!expected) throw new Error("Repair did not produce all expected artifacts.");
    await using folder = await checked(candidate, "frames", true);
    await folder!.sync();
    return expected;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

function unknownComfy(reason: string) {
  return new ShotStop(
    "blocked",
    `Unknown provider status. ${reason} The runner will not submit a replacement. Inspect the recorded attempt and make an operator decision if it cannot be recovered.`,
  );
}

// FFmpeg's showinfo log → each decoded frame's time in seconds and size.
async function* decodedFrames(log: Readable) {
  let tick = NaN;
  for await (const line of createInterface({ input: log })) {
    const base = /^\[Parsed_showinfo_\d+ @ [^\]]+\] config in time_base: (\d+)\/(\d+)/.exec(line);
    if (base) tick = +base[1]! / +base[2]!;
    const frame =
      /^\[Parsed_showinfo_\d+ @ [^\]]+\]\s+n:\s*\d+ pts:\s*(\S+) .*\bs:(\d+)x(\d+)\b/.exec(line);
    if (frame) yield { time: +frame[1]! * tick, width: +frame[2]!, height: +frame[3]! };
  }
}

async function countGuideFrames(log: Readable, source: Dimensions, frameCount: number) {
  let seen = 0;
  let start = 0;
  for await (const { time, width, height } of decodedFrames(log)) {
    if (seen === 0) start = time;
    // Matroska rounds each timestamp to a millisecond, so two can differ by one.
    if (!(Math.abs(time - start - seen / 24) < 0.0015))
      throw new ShotStop("blocked", `Guide clip must play at 24 fps; frame ${seen + 1} is off.`);
    if (++seen > frameCount)
      throw new ShotStop("blocked", `Guide clip has more than ${frameCount} frames.`);
    if (width !== source.width || height !== source.height)
      throw new ShotStop("blocked", "Guide clip frame dimensions change within the video.");
  }
  return seen;
}

async function validateGuideSnapshot(path: string, plan: GenerationPlan) {
  const { frameCount, width, height } = plan.output;
  const source = plan.inputs[0].dimensions;
  if (Math.max(source.width * source.height, width * height) * frameCount > standInPixelLimit)
    throw new ShotStop("blocked", "Stand-in exceeds the decoded pixel budget.");
  const signal = AbortSignal.timeout(15_000);
  const decoder = Bun.spawn(
    [
      "ffmpeg",
      "-hide_banner",
      "-nostats",
      "-v",
      "info",
      "-max_error_rate",
      "0",
      "-threads",
      "1",
      "-filter_threads",
      "1",
      "-max_alloc",
      "134217728",
      "-protocol_whitelist",
      "file",
      "-format_whitelist",
      "mov,matroska,webm",
      "-noautorotate",
      "-i",
      path,
      "-map",
      "0:v:0",
      "-vf",
      "showinfo=checksum=0",
      "-fps_mode",
      "passthrough",
      "-frames:v",
      String(frameCount + 1),
      "-f",
      "null",
      "-",
    ],
    { stdin: "ignore", stdout: "ignore", stderr: "pipe", signal, killSignal: "SIGKILL" },
  );
  let seen: number;
  try {
    seen = await countGuideFrames(Readable.from(decoder.stderr), source, frameCount);
    const exit = await decoder.exited;
    if (signal.aborted) throw new Error("FFmpeg timed out checking guide frames.");
    if (exit !== 0) throw new Error(`FFmpeg could not check guide frames (exit ${exit}).`);
  } finally {
    if (decoder.exitCode === null) decoder.kill("SIGKILL");
    await decoder.exited;
  }
  if (seen !== frameCount)
    throw new ShotStop("blocked", `Guide clip frame count is ${seen}; expected ${frameCount}.`);
}

async function submitGeneration(
  root: FileHandle,
  work: string,
  staging: FileHandle,
  manifest: Manifest,
  active: Run,
  inputHash: string,
  plan: GenerationPlan,
  client: ComfyClient,
) {
  const reason = spendBlock(manifest, inputHash, plan.costCents);
  if (reason) throw new ShotStop("blocked", reason);
  const { path, sha256 } = plan.inputs[0];
  const prefix = `shot-${active.id}`;
  const filename = `${prefix}${extname(path).toLowerCase()}`;
  const graph = structuredClone(plan.graph);
  graph[plan.upload.node]!.inputs[plan.upload.input] = filename;
  graph[plan.save.node]!.inputs[plan.save.input] = prefix;
  const issues = graphIssues(await client.nodes(), graph);
  if (issues.length) throw new ShotStop("blocked", issues.join("; "));
  const candidate = fdPath(staging);
  await using input = await checked(fdPath(root), path);
  if (!input) throw new ShotStop("blocked", `Missing guide clip: ${path}`);
  try {
    if (
      (await snapshotMatte(input, "guide-input", {
        dir: candidate,
        byteLimit: standInUploadLimit,
      })) !== sha256
    )
      throw new ShotStop("blocked", "Guide clip changed after approval.");
    await validateGuideSnapshot(join(fdPath(staging, process.pid), "guide-input"), plan);
    await checkStageInputs(root, manifest, "generation", inputHash);
    await checkCancellation(work, active.id);
    await client.upload(Bun.file(join(candidate, "guide-input")), filename);
  } finally {
    await rm(join(candidate, "guide-input"), { force: true });
  }
  await checkStageInputs(root, manifest, "generation", inputHash);
  const attempt = await dispatch(
    root,
    work,
    manifest,
    active,
    inputHash,
    plan.costCents,
    plan.address,
  );
  return await submitComfy(root, manifest, attempt, client, graph);
}

function recordComfyFailure(attempt: Attempt, reason: string) {
  attempt.state = "failed";
  attempt.failureReason = reason.slice(0, 1024);
}

async function submitComfy(
  root: FileHandle,
  manifest: Manifest,
  attempt: Attempt,
  client: ComfyClient,
  graph: Graph,
) {
  const reply = await client.submit(graph, attempt.id).catch((error: unknown) => {
    throw unknownComfy(`No prompt ID was recorded for ${attempt.id}: ${message(error)}.`);
  });
  if (reply.rejected !== undefined) {
    recordComfyFailure(attempt, reply.rejected);
    throw new Error(`ComfyUI rejected the prompt: ${reply.rejected}`);
  }
  attempt.promptId = reply.promptId;
  await save(root, manifest);
  return attempt;
}

async function recordComfyCancellation(
  root: FileHandle,
  work: string,
  manifest: Manifest,
  attempt: Attempt,
  runId: string,
) {
  let changed = false;
  if (!attempt.cancelRequested) {
    for (const id of new Set([attempt.runId ?? attempt.id, runId])) {
      await using signal = await checked(work, cancelFile(id));
      if (signal) {
        attempt.cancelRequested = true;
        changed = true;
        break;
      }
    }
  }
  if (attempt.runId !== runId || changed) {
    attempt.runId = runId;
    await save(root, manifest);
  }
}

function generationCancelled(attempt: Attempt, state: string, stopped?: "queued" | "running") {
  return (
    attempt.cancelRequested &&
    (state === "interrupted" || (state === "missing" && stopped === "queued"))
  );
}

function requireComfyProgress(
  attempt: Attempt,
  job: Awaited<ReturnType<ComfyClient["job"]>>,
  stopped?: "queued" | "running",
) {
  const { promptId } = attempt;
  if (generationCancelled(attempt, job.state, stopped)) {
    attempt.state = "cancelled";
    throw new ShotStop(
      "cancelled",
      `ComfyUI job ${promptId} cancelled or already ended. No result was published.`,
    );
  }
  if (job.state === "missing")
    throw unknownComfy(`Prompt ${promptId} is absent from queue and history.`);
  if (job.state === "failed" || job.state === "interrupted") {
    const reason = job.state === "failed" ? job.reason : "It was interrupted in ComfyUI.";
    recordComfyFailure(attempt, reason);
    throw new Error(`ComfyUI prompt ${promptId} failed: ${reason}`);
  }
  return job;
}

async function recordComfyProgress(
  root: FileHandle,
  manifest: Manifest,
  active: Run,
  attempt: Attempt,
  progress: Attempt["progress"],
) {
  const finished = progress === "fetching" && attempt.state === "unknown";
  if (attempt.progress === progress && !finished) return;
  attempt.progress = progress;
  const cancelCollection = finished && attempt.cancelRequested;
  if (finished) {
    attempt.state = "completed";
    delete attempt.cancelRequested;
  }
  active.updatedAt = now();
  await save(root, manifest);
  if (cancelCollection)
    throw new ShotStop(
      "cancelled",
      "Frame collection cancelled. Resume to fetch the completed prompt.",
    );
}

async function collectComfy(
  root: FileHandle,
  work: string,
  manifest: Manifest,
  active: Run,
  attempt: Attempt,
  client: ComfyClient,
) {
  const { promptId } = attempt;
  if (!promptId) throw unknownComfy(`No prompt ID was recorded for ${attempt.id}.`);
  let stopped: "queued" | "running" | undefined;
  let deadline = Date.now() + 10 * 60_000;
  while (Date.now() < deadline) {
    if (attempt.state === "unknown")
      await recordComfyCancellation(root, work, manifest, attempt, active.id);
    if (attempt.cancelRequested) deadline = Math.min(deadline, Date.now() + 15_000);
    const status = await client.job(promptId, attempt.id).catch((error: unknown) => {
      throw unknownComfy(`Resume prompt ${promptId}: ${message(error)}.`);
    });
    const job = requireComfyProgress(attempt, status, stopped);
    await recordComfyProgress(
      root,
      manifest,
      active,
      attempt,
      job.state === "complete" ? "fetching" : job.state,
    );
    if (job.state === "complete") return job.outputs;
    if (attempt.cancelRequested && stopped !== job.state) {
      await client.stopJob(promptId, job.state).catch((error: unknown) => {
        throw unknownComfy(
          `Cancellation could not be confirmed for ${promptId}: ${message(error)}.`,
        );
      });
      stopped = job.state;
    }
    await Bun.sleep(150);
  }
  throw unknownComfy(`Timed out waiting for ${promptId}. Use resume to check the same prompt.`);
}

const failureName = (id: string) => `generation-failure-${id}.json`;
const upscaleFailureName = (id: string) => `upscale-failure-${id}.json`;
class GenerationEvidenceError extends Error {}

function invalidOutput(id: string) {
  return new ShotStop(
    "blocked",
    `ComfyUI returned invalid frames. See ${managed}/${failureName(id)}. Correct the plan and approve it again.`,
  );
}

function recoverableAttempt(attempts: Attempt[], inputHash: string, address: string) {
  const openAttempt = attempts.find(({ state }) => state === "unknown");
  if (openAttempt && (openAttempt.inputHash !== inputHash || openAttempt.address !== address))
    throw unknownComfy(
      "Restore the original graph, inputs and address to recover the recorded job.",
    );
  const recorded =
    openAttempt ??
    attempts.findLast((attempt) => attempt.inputHash === inputHash && attempt.address === address);
  if (recorded?.state === "invalid-output") throw invalidOutput(recorded.id);
  if (recorded && ["unknown", "completed", "succeeded"].includes(recorded.state)) return recorded;
}

async function validatePngSequence(
  staging: FileHandle,
  folder = "frames",
  start = 1,
  count?: number,
) {
  const signal = AbortSignal.timeout(60_000);
  const decoder = Bun.spawn(
    [
      "ffmpeg",
      "-v",
      "error",
      "-max_error_rate",
      "0",
      "-err_detect",
      "explode+crccheck",
      "-threads",
      "1",
      "-protocol_whitelist",
      "file",
      "-start_number",
      String(start),
      "-f",
      "image2",
      "-c:v",
      "png",
      "-i",
      join(fdPath(staging, process.pid), folder, "%05d.png"),
      ...(count === undefined ? [] : ["-frames:v", String(count)]),
      "-f",
      "null",
      "-",
    ],
    { signal, killSignal: "SIGKILL", stdout: "ignore", stderr: "ignore" },
  );
  const exit = await decoder.exited;
  if (signal.aborted) throw new Error("FFmpeg timed out checking ComfyUI frames.");
  // FFmpeg reserves 69 for exceeding -max_error_rate during decoding.
  if (exit === 69) throw new InvalidComfyOutput("ComfyUI returned corrupt PNG frames.");
  if (exit !== 0) throw new Error(`FFmpeg could not check ComfyUI frames (exit ${exit}).`);
}

type FrameEvidence = {
  downloaded: number;
  frames: { index: number; bytes: number; sha256: string }[];
};

async function saveGenerationFailure(
  workDir: FileHandle,
  attempt: Attempt,
  plan: GenerationPlan,
  reason: string,
  history: unknown,
  captured: FrameEvidence,
) {
  const images = z.object({ images: z.custom<unknown[]>(Array.isArray) }).safeParse(history)
    .data?.images;
  const evidence = {
    attemptId: attempt.id,
    promptId: attempt.promptId,
    outputNode: plan.save.node,
    outputPrefix: `shot-${attempt.id}`,
    reason,
    expected: plan.output,
    reported: images?.length,
    filenames: images
      ?.slice(0, 8)
      .map(
        (item) =>
          z.object({ filename: z.string() }).safeParse(item).data?.filename.slice(0, 128) ?? null,
      ),
    ...captured,
  };
  const path = join(fdPath(workDir), failureName(attempt.id));
  const temp = `${path}.tmp`;
  try {
    await rm(temp, { force: true });
    await writeNew(temp, `${JSON.stringify(evidence, null, 2)}\n`);
    await rename(temp, path);
    await workDir.sync();
  } catch (cause) {
    throw new GenerationEvidenceError(
      `${reason} Could not save failure evidence: ${message(cause)}`,
      { cause },
    );
  }
  attempt.state = "invalid-output";
}

async function writeGeneration(
  root: FileHandle,
  workDir: FileHandle,
  staging: FileHandle,
  manifest: Manifest,
  active: Run,
  entry: Entry,
  files: string[],
) {
  const plan = entry.dryRun!;
  const { inputHash } = entry;
  const work = fdPath(workDir);
  const client = comfyClient(plan.address);
  const attempt =
    recoverableAttempt(manifest.attempts, inputHash, plan.address) ??
    (await submitGeneration(root, work, staging, manifest, active, inputHash, plan, client));
  // The evidence is saved before the attempt's state, so a crash between them leaves only the file.
  await using failure = await checked(work, failureName(attempt.id));
  if (failure) {
    attempt.state = "invalid-output";
    throw invalidOutput(attempt.id);
  }
  const outputs = await collectComfy(root, work, manifest, active, attempt, client);
  await checkCancellation(work, active.id);
  const candidate = fdPath(staging);
  await mkdir(join(candidate, "frames"), { mode: 0o700 });
  const history = outputs[plan.save.node];
  const captured: FrameEvidence = { downloaded: 0, frames: [] };
  try {
    await client.frames(history, `shot-${attempt.id}`, plan.output, async (index, png) => {
      await checkCancellation(work, active.id);
      await writeNew(join(candidate, generationFrame(index)), png);
      captured.downloaded++;
      if (captured.frames.length < 8)
        captured.frames.push({ index, bytes: png.length, sha256: digest(png) });
    });
    await validatePngSequence(staging);
  } catch (error) {
    if (error instanceof InvalidComfyOutput)
      await saveGenerationFailure(workDir, attempt, plan, error.message, history, captured);
    throw error;
  }
  await writeNew(
    join(candidate, artifact),
    `${JSON.stringify(
      {
        stage: "generation",
        label: plan.label,
        inputHash,
        clientId: attempt.id,
        promptId: attempt.promptId,
        output: plan.output,
      },
      null,
      2,
    )}\n`,
  );
  const expected = await outputHash(candidate, files, true);
  if (!expected) throw new Error("ComfyUI did not produce all generation artifacts.");
  await using frames = await checked(candidate, "frames", true);
  await frames!.sync();
  return { expected, attempt };
}

async function uploadApprovedFrame(
  client: ComfyClient,
  dir: string,
  frame: UpscalePlan["frames"][number],
  name: string,
  canvas: Dimensions,
) {
  const { path, sha256 } = frame;
  await using file = await checked(dir, path);
  const size = (await file?.stat())?.size;
  if (!file || !size || size > 64 * 1024 + 4 * canvas.width * canvas.height)
    throw new ShotStop("blocked", `Approved frame changed: ${path}`);
  const bytes = Buffer.alloc(size);
  const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
  if (bytesRead !== bytes.length || digest(bytes) !== sha256)
    throw new ShotStop("blocked", `Approved frame changed: ${path}`);
  await client.upload(new Blob([bytes], { type: "image/png" }), name);
}

async function upscaleBatchAttempt(
  root: FileHandle,
  work: string,
  manifest: Manifest,
  active: Run,
  client: ComfyClient,
  nodes: Awaited<ReturnType<ComfyClient["nodes"]>>,
  batch: UpscalePlan["frames"],
  plan: UpscalePlan,
  batchHash: string,
) {
  const recorded = manifest.attempts.findLast(
    (attempt) => attempt.stage === "upscale" && attempt.inputHash === batchHash,
  );
  if (recorded?.state === "completed") {
    // The evidence is saved before the state, so a crash between them leaves only the file.
    await using failure = await checked(work, upscaleFailureName(recorded.id));
    if (failure) recorded.state = "invalid-output";
  }
  if (recorded && ["unknown", "completed"].includes(recorded.state)) return recorded;
  if (manifest.attempts.some((attempt) => attempt.state === "unknown"))
    throw unknownComfy(
      "Restore the original stage, inputs and address to recover the recorded job.",
    );
  const id = crypto.randomUUID();
  const prefix = `shot-${id}`;
  const uploads = batch.map((frame) => ({ ...frame, name: `${prefix}-${basename(frame.path)}` }));
  const graph = upscaleGraph(
    uploads.map(({ name }) => name),
    prefix,
    plan.canvas,
    plan.crop,
    plan.plate,
    pinnedUpscaleName(plan),
  );
  const issues = graphIssues(nodes, graph);
  if (issues.length) throw new ShotStop("blocked", issues.join("; "));
  for (const frame of uploads) {
    await checkCancellation(work, active.id);
    await uploadApprovedFrame(client, fdPath(root), frame, frame.name, plan.canvas);
  }
  const bytes = JSON.stringify({ request: { prompt: graph, client_id: id }, uploads });
  await writeNew(join(work, `upscale-prompt-${id}.json`), bytes);
  const attempt = await dispatch(root, work, manifest, active, batchHash, 0, plan.address, {
    id,
    promptSha256: digest(bytes),
  });
  return submitComfy(root, manifest, attempt, client, graph);
}

function pinnedUpscaleName({ model, modelSha256 }: UpscalePlan) {
  if (model) return `shot-upscale-${modelSha256!}${extname(model)}`;
}

async function pinUpscaleModel(plan: UpscalePlan) {
  const name = pinnedUpscaleName(plan);
  if (!name) return;
  const root = resolve(process.env.COMFYUI_UPSCALE_MODELS!);
  const existing = await checked(root, name);
  if (existing) {
    await using file = existing;
    if ((await fileHash(file)) !== plan.modelSha256)
      throw new Error(`Pinned checkpoint ${name} has changed.`);
    return name;
  }
  await using source = await openUpscaleModel(plan.model!);
  const temp = await mkdtemp(join(root, ".shot-upscale-"));
  try {
    const copy = join(temp, "checkpoint");
    await copyFile(fdPath(source), copy, constants.COPYFILE_EXCL);
    await using snapshot = await open(copy, "r");
    if ((await fileHash(snapshot)) !== plan.modelSha256)
      throw new Error("Upscale checkpoint changed during staging.");
    await snapshot.sync();
    await link(copy, join(root, name)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
    await using pinned = await checked(root, name);
    if (!pinned || (await fileHash(pinned)) !== plan.modelSha256)
      throw new Error(`Pinned checkpoint ${name} has changed.`);
    return name;
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

async function upscaleNodes(client: ComfyClient, model?: string) {
  const nodes = await client.nodes();
  const inventory = nodes.UpscaleModelLoader?.input;
  const models = advertisedChoices(
    inventory?.required?.model_name ?? inventory?.optional?.model_name,
  );
  if (model && !models.includes(model))
    throw new ShotStop("blocked", `ComfyUI does not list the local upscale model ${model}.`);
  const lanczos = lanczosIssue(nodes);
  if (lanczos) throw new ShotStop("blocked", lanczos);
  return nodes;
}

async function collectUpscaleBatch(
  root: FileHandle,
  work: string,
  staging: FileHandle,
  manifest: Manifest,
  active: Run,
  client: ComfyClient,
  attempt: Attempt,
  plan: UpscalePlan,
  start: number,
  count: number,
) {
  const outputs = await collectComfy(root, work, manifest, active, attempt, client);
  try {
    for (const folder of upscaleFolders(plan.model)) {
      await client.frames(
        outputs[folder],
        `shot-${attempt.id}-${folder}`,
        { ...plan.plate, frameCount: count },
        async (index, png) => {
          await checkCancellation(work, active.id);
          await writeNew(join(fdPath(staging), folder, plateFrame(start + index - 1)), png);
        },
      );
      await validatePngSequence(staging, folder, start, count);
    }
  } catch (error) {
    if (!(error instanceof InvalidComfyOutput)) throw error;
    const evidence = upscaleFailureName(attempt.id);
    await writeNew(
      join(work, evidence),
      JSON.stringify({ promptId: attempt.promptId, start, count, reason: error.message }),
    );
    attempt.state = "invalid-output";
    await save(root, manifest);
    throw new ShotStop(
      "blocked",
      `Invalid upscale batch at plate index ${start}. See ${managed}/${evidence}. Use resume to retry this batch.`,
    );
  }
}

async function publishUpscalePrompt(
  work: string,
  candidate: string,
  attempt: Attempt,
  start: number,
  nodes: Awaited<ReturnType<ComfyClient["nodes"]>>,
) {
  const name = `upscale-prompt-${attempt.id}.json`;
  await using journal = await checked(work, name);
  if (!journal) throw new Error(`Missing recorded upscale prompt: ${name}`);
  const bytes = await journal.readFile("utf8");
  if (digest(bytes) !== attempt.promptSha256)
    throw new Error(`Recorded upscale prompt was changed: ${name}`);
  await writeNew(join(candidate, "prompts", checkpointName(start)), bytes);
  if (start === 0) {
    const { request } = JSON.parse(bytes) as { request: { prompt: Graph } };
    await writeNew(
      join(candidate, "workflow.json"),
      JSON.stringify(upscaleWorkflow(request.prompt, nodes), null, 2),
    );
  }
}

async function checkpointUpscaleBatch(
  root: FileHandle,
  work: string,
  manifest: Manifest,
  active: Run,
  client: ComfyClient,
  attempt: Attempt,
  plan: UpscalePlan,
  start: number,
  count: number,
) {
  const temp = await mkdtemp(join(work, "upscale-batch-"));
  await using batch = await open(temp, directoryFlags);
  const path = fdPath(batch);
  const folders = upscaleFolders(plan.model);
  for (const folder of folders) await mkdir(join(path, folder), { mode: 0o700 });
  await collectUpscaleBatch(
    root,
    work,
    batch,
    manifest,
    active,
    client,
    attempt,
    plan,
    start,
    count,
  );
  const sha256 = await outputHash(path, upscalePngs(folders, start, count), true);
  if (!sha256) throw new Error("Cannot checkpoint incomplete upscale batch.");
  for (const folder of folders) {
    await using sequence = await checked(path, folder, true);
    await sequence!.sync();
  }
  await batch.sync();
  await using parent = await open(`${work}/.`, directoryFlags);
  await parent.sync();
  attempt.batchOutput = { directory: basename(temp), sha256 };
  await save(root, manifest);
  return attempt.batchOutput;
}

// Copies a saved batch into the candidate. Returns false and removes the copies if it was damaged.
async function restoreUpscaleBatch(
  work: string,
  candidate: string,
  checkpoint: NonNullable<Attempt["batchOutput"]>,
  files: string[],
) {
  await using batch = await checked(work, checkpoint.directory, true);
  for (const name of batch ? files : []) {
    await using file = await checked(fdPath(batch!), name);
    if (!file) break;
    await copyFile(
      fdPath(file),
      join(candidate, name),
      constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL,
    );
  }
  if ((await outputHash(candidate, files)) === checkpoint.sha256) return true;
  await Promise.all(files.map((name) => rm(join(candidate, name), { force: true })));
  return false;
}

async function writeUpscale(
  root: FileHandle,
  work: string,
  staging: FileHandle,
  manifest: Manifest,
  active: Run,
  { inputHash, upscale }: Entry,
) {
  const plan = upscale!;
  const { address, plate, crop, frames, model, batchSize } = plan;
  const candidate = fdPath(staging);
  const client = upscaleClient(address);
  const checkpoint = await pinUpscaleModel(plan);
  const nodes = await upscaleNodes(client, checkpoint);
  const folders = upscaleFolders(model);
  for (const folder of [...folders, "prompts"])
    await mkdir(join(candidate, folder), { mode: 0o700 });
  const promptIds = [];
  for (let start = 0; start < frames.length; start += batchSize) {
    const batch = frames.slice(start, start + batchSize);
    const batchHash = digest(JSON.stringify([inputHash, start]));
    const attempt = await upscaleBatchAttempt(
      root,
      work,
      manifest,
      active,
      client,
      nodes,
      batch,
      plan,
      batchHash,
    );
    const files = upscalePngs(folders, start, batch.length);
    const restore = (saved: NonNullable<Attempt["batchOutput"]>) =>
      restoreUpscaleBatch(work, candidate, saved, files);
    if (!attempt.batchOutput || !(await restore(attempt.batchOutput))) {
      const saved = await checkpointUpscaleBatch(
        root,
        work,
        manifest,
        active,
        client,
        attempt,
        plan,
        start,
        batch.length,
      );
      if (!(await restore(saved)))
        throw new Error(`Upscale batch ${saved.directory} changed while it was copied.`);
    }
    await publishUpscalePrompt(work, candidate, attempt, start, nodes);
    promptIds.push(attempt.promptId);
  }
  for (const folder of [...folders, "prompts"]) {
    await using sequence = await checked(candidate, folder, true);
    await sequence!.sync();
  }
  await writeNew(
    join(candidate, artifact),
    `${JSON.stringify(
      {
        stage: "upscale",
        inputHash,
        plate,
        crop,
        model,
        modelSha256: plan.modelSha256,
        checkpoint,
        frameCount: frames.length,
        batchSize,
        promptIds,
      },
      null,
      2,
    )}\n`,
  );
  const expected = await outputHash(candidate, upscaleFiles(frames.length, batchSize, model), true);
  if (!expected) throw new Error("ComfyUI did not produce all upscale artifacts.");
  return expected;
}

async function writeStageOutput(
  root: FileHandle,
  staging: FileHandle,
  manifest: Manifest,
  stage: Stage,
  inputHash: string,
  files: string[],
  cancellation: () => Promise<void>,
) {
  const { conform } = manifest;
  if (conform) {
    const writers: Partial<Record<Stage, () => Promise<string>>> = {
      prepare: () => writeConformOutput(root, staging, manifest, conform, inputHash, files),
      solve: () => writeSolveOutput(root, staging, manifest, files),
      masks: () => writeMasksOutput(root, staging, manifest, conform.frameCount, inputHash, files),
      cloud: () => writeCloudOutput(root, staging, manifest, files),
      scene: () => writeSceneOutput(root, staging, manifest, conform.frameCount, files),
      coverage: () =>
        writeCoverageOutput(root, staging, manifest, conform.frameCount, inputHash, files),
      guide: () =>
        writeGuideOutput(
          root,
          staging,
          manifest,
          conform.frameCount,
          inputHash,
          files,
          cancellation,
        ),
      pair: () =>
        writePairOutput(
          root,
          staging,
          manifest,
          conform.frameCount,
          inputHash,
          files,
          cancellation,
        ),
      finish: async () =>
        writeFinishOutput(
          root,
          staging,
          manifest,
          await checkStageInputs(root, manifest, stage, inputHash),
          files,
          cancellation,
        ),
    };
    const write = writers[stage];
    if (write) return write();
  }
  const bytes =
    stage === "assess" ? await assessSource(root, manifest) : [fixtureBytes(stage, inputHash)];
  for (const [index, name] of files.entries()) {
    await writeNew(join(fdPath(staging), name), bytes[index]!);
  }
  return outputDigest(bytes.map(digest))!;
}

async function checkDirectoryEntry(path: string, opened: FileHandle) {
  const pinned = await opened.stat({ bigint: true });
  const entry = await lstat(path, { bigint: true });
  if (!entry.isDirectory() || entry.dev !== pinned.dev || entry.ino !== pinned.ino) {
    throw new Error("Stage directory changed during publication. Use resume to retry.");
  }
}

async function discardGeneration(temp: string, staging: FileHandle) {
  const candidate = fdPath(staging);
  await rm(join(candidate, "frames"), { recursive: true, force: true });
  await rm(join(candidate, artifact), { force: true });
  await checkDirectoryEntry(temp, staging);
  await rmdir(temp);
}

async function publishStage(
  root: FileHandle,
  outputs: FileHandle,
  manifest: Manifest,
  active: Run,
  inputHash: string,
) {
  const { stage, id } = active;
  const work = fdPath(outputs);
  const temp = await mkdtemp(join(work, "tmp-"));
  // ponytail: retain failed non-generation staging for inspection.
  await using staging = await open(temp, directoryFlags);
  const candidate = fdPath(staging);
  const files = artifactNames(stage, manifest);
  const cancellation = () => checkCancellation(work, id);
  const generation = isStandIn(stage, manifest)
    ? await writeGeneration(
        root,
        outputs,
        staging,
        manifest,
        active,
        await checkStageInputs(root, manifest, stage, inputHash),
        files,
      ).catch(async (error: unknown) => {
        if (!(error instanceof GenerationEvidenceError))
          await discardGeneration(temp, staging).catch(() => {});
        throw error;
      })
    : undefined;
  const expected =
    generation?.expected ??
    (stage === "upscale"
      ? await writeUpscale(
          root,
          work,
          staging,
          manifest,
          active,
          await checkStageInputs(root, manifest, stage, inputHash),
        )
      : stage === "repair"
        ? await writeRepairOutput(
            root,
            staging,
            manifest,
            await checkStageInputs(root, manifest, stage, inputHash),
            files,
            cancellation,
          )
        : await writeStageOutput(
            root,
            staging,
            manifest,
            stage,
            inputHash,
            files,
            cancellation,
          ).catch((error: unknown) => {
            if (stage !== "solve" || !manifest.conform || error instanceof ShotStop) throw error;
            throw new Error(`${message(error)} Evidence: ${managed}/${basename(temp)}/`, {
              cause: error,
            });
          }));
  if (process.env.SHOT_FIXTURE_DELAY === stage) await Bun.sleep(1000);
  await checkCancellation(work, id);
  await verifyOutput(candidate, stage, manifest, expected);
  if ((await realpath(work)) !== join(await realpath(fdPath(root)), managed)) {
    throw new Error("Shot output directory moved during the run.");
  }
  await checkDirectoryEntry(temp, staging);
  await checkStageInputs(root, manifest, stage, inputHash);
  const destination = join(work, outputDir(stage, id));
  await staging.sync();
  await rename(temp, destination);
  await checkDirectoryEntry(destination, staging);
  await verifyOutput(candidate, stage, manifest, expected);
  await outputs.sync();
  recordStageVerification(manifest, stage, id, inputHash, expected);
  if (generation) generation.attempt.state = "succeeded";
  await save(root, manifest);
}

function recordStageVerification(
  manifest: Manifest,
  stage: Stage,
  id: string,
  inputHash: string,
  outputHash: string,
) {
  manifest.verified[stage] = {
    id,
    inputHash,
    outputHash,
    verifiedAt: now(),
    sourceHash: stage === "assess" ? manifest.sourceHash : undefined,
  };
}

function checkReviewGate(manifest: Manifest, target: Stage, stage: Stage, inputHash: string) {
  if (stage === "coverage" && manifest.conform && target !== "coverage")
    throw new ShotStop("blocked", "Coverage is stale or missing. Run coverage before guide.");
  if (stage === "guide") {
    const reason = sceneBlock(manifest, inputHash);
    if (reason) throw new ShotStop("blocked", reason);
  }
}

async function runStages(
  root: FileHandle,
  outputs: FileHandle,
  manifest: Manifest,
  active: Run,
  queue: Stage[],
  plan: Record<Stage, Entry>,
) {
  for (const stage of queue) {
    const { inputHash } = plan[stage];
    active.stage = stage;
    checkReviewGate(manifest, active.target, stage, inputHash);
    // Earlier stages may have repaired their artifacts without changing this input hash.
    if (
      currentStage(manifest, stage, plan[stage], manifest.verified[stage]?.inputHash) &&
      (await verifiedFile(fdPath(root), stage, manifest))
    )
      continue;
    active.updatedAt = now();
    await save(root, manifest);
    await checkCancellation(fdPath(outputs), active.id);
    await publishStage(root, outputs, manifest, active, inputHash);
    if (
      ["prepare", "solve", "masks", "cloud", "scene", "coverage", "guide", "upscale"].includes(
        stage,
      ) &&
      manifest.conform &&
      stage !== queue.at(-1)
    ) {
      plan = (await inspect(fdPath(root), manifest)).stages;
    }
  }
  await checkCancellation(fdPath(outputs), active.id);
}

async function verifyTarget(root: FileHandle, manifest: Manifest, target: Stage) {
  if (process.env.SHOT_FIXTURE_DELAY === "verification") await Bun.sleep(1000);
  const plan = await inspect(fdPath(root), manifest);
  if (plan.stages[target].state !== "verified") {
    throw new ShotStop("blocked", "Target lost verification before completion. Use resume.");
  }
  return plan;
}

async function complete(root: FileHandle, manifest: Manifest, active: Run, outputs?: FileHandle) {
  const plan = await verifyTarget(root, manifest, active.target).finally(async () => {
    if (!outputs) return;
    // Taking the lock closes cancellation admission until the terminal record is saved.
    await tryLock(outputs.fd, "exclusive", true);
    await checkCancellation(fdPath(outputs), active.id);
  });
  active.state = "complete";
  delete active.reason;
  active.updatedAt = now();
  await save(root, manifest);
  return plan;
}

async function failRun(
  root: FileHandle,
  manifest: Manifest,
  active: Run,
  error: unknown,
): Promise<never> {
  active.state = error instanceof ShotStop ? error.state : "failed";
  active.reason = message(error);
  active.updatedAt = now();
  await save(root, manifest);
  throw error;
}

function newRun(target: Stage, stage: Stage): Run {
  const timestamp = now();
  return {
    id: crypto.randomUUID(),
    target,
    stage,
    state: "running",
    startedAt: timestamp,
    updatedAt: timestamp,
  };
}

async function completeCached(
  root: FileHandle,
  manifest: Manifest,
  target: Stage,
  resume: boolean,
) {
  if (!resume) manifest.run = newRun(target, target);
  const last = manifest.run;
  if (last?.target !== target || last.state === "complete") return;
  await using outputs =
    last.state === "running" ? await checked(fdPath(root), managed, true) : undefined;
  return await complete(root, manifest, last, outputs).catch((error: unknown) =>
    failRun(root, manifest, last, error),
  );
}

function checkGenerationTarget(manifest: Manifest, target: Stage) {
  if (!generationDisabled(manifest, target)) return;
  const detail = manifest.meridian ? "Meridian is dry-run only. " : "";
  throw new ShotStop("blocked", `${detail}Configure standIn for local generation.`);
}

async function cutsInTrim(
  dir: string,
  manifest: Manifest,
  sourceHash: string,
  ranges: z.infer<typeof cutAssessment>["findings"]["cuts"]["ranges"],
) {
  if (!manifest.conform) return ranges;
  await using source = await checked(dir, manifest.source);
  if (!source || (await fileHash(source)) !== sourceHash) {
    throw new SourceUnavailable("Source changed. Start a new shot for a replacement take.");
  }
  const [first, last] = await conformTrimFrames(fdPath(source, process.pid), manifest.conform);
  if ((await fileHash(source)) !== sourceHash) {
    throw new SourceUnavailable("Source changed. Start a new shot for a replacement take.");
  }
  return ranges.filter(({ end }) => first < end && end <= last);
}

async function verifiedAssessmentBytes(
  dir: string,
  { id, outputHash }: NonNullable<Manifest["verified"]["assess"]>,
) {
  const folder = `${managed}/${outputDir("assess", id)}`;
  await using result = await checked(dir, `${folder}/${artifact}`);
  await using sheet = await checked(dir, `${folder}/${contactSheet}`);
  const bytes = await result?.readFile();
  if (bytes && sheet && outputDigest([digest(bytes), await fileHash(sheet)]) === outputHash) {
    return bytes;
  }
}

async function captureBlock(
  dir: string,
  manifest: Manifest,
  target: Stage,
  { sourceHash, stages }: Awaited<ReturnType<typeof inspect>>,
) {
  const verified = manifest.verified.assess;
  if (target === "assess" || !verified) return;
  if (verified.sourceHash !== undefined && verified.sourceHash !== sourceHash) return;
  const bytes = await verifiedAssessmentBytes(dir, verified);
  if (!bytes) {
    return `Assessment evidence is missing or damaged. Run assess before resuming ${target}.`;
  }
  const cut = cutAssessment.safeParse(JSON.parse(bytes.toString()));
  if (!cut.success) return;
  const { findings, overrides } = cut.data;

  // Acknowledging other findings cannot invalidate a cut on the same footage.
  const { inputHash } = await fixtureInputHash(
    dir,
    { ...manifest, assessmentOverrides: overrides },
    sourceHash,
    "assess",
    stages,
  );
  if (inputHash !== verified.inputHash) {
    return `Assessment is out of date. Run assess before resuming ${target}.`;
  }
  const ranges = await cutsInTrim(dir, manifest, sourceHash, findings.cuts.ranges);
  if (!ranges.length) return;
  const frames = ranges.map(({ start, end }) => `${start}-${end}`).join(", ");
  return `Detected a cut at frames ${frames}. Pick a new trim and use resume.`;
}

function targetInputBlock(target: Stage, { inputError }: Entry) {
  if ((target === "pair" || target === "repair" || target === "finish") && inputError) {
    return `${inputError} Correct the input and use resume.`;
  }
}

async function execute(root: FileHandle, manifest: Manifest, target: Stage, resume: boolean) {
  const dir = fdPath(root);
  const plan = await inspect(dir, manifest);
  const cut = await captureBlock(dir, manifest, target, plan).catch((error: unknown) => {
    manifest.run = newRun(target, target);
    return failRun(
      root,
      manifest,
      manifest.run,
      new Error(`${message(error)} Correct the input and use resume.`, { cause: error }),
    );
  });
  const block = cut ?? targetInputBlock(target, plan.stages[target]);
  if (block) {
    manifest.run = newRun(target, target);
    return failRun(root, manifest, manifest.run, new ShotStop("blocked", block));
  }
  checkGenerationTarget(manifest, target);
  const queue = ordered(target, manifest).filter(
    (stage) => plan.stages[stage].state !== "verified",
  );
  const first = queue[0];
  if (!first) {
    const completed = await completeCached(root, manifest, target, resume);
    return { ...(completed ?? plan), target };
  }

  await mkdir(join(dir, managed), { recursive: true, mode: 0o700 });
  await using outputs = await checked(dir, managed, true);
  if (!outputs) throw new Error("Shot output directory disappeared.");
  const active = newRun(target, first);
  manifest.run = active;
  manifest.sourceHash = plan.sourceHash;

  try {
    await runStages(root, outputs, manifest, active, queue, plan.stages);
    return { ...(await complete(root, manifest, active, outputs)), target };
  } catch (error) {
    return await failRun(root, manifest, active, error);
  }
}

function readArgs(args: string[]) {
  const parsed = argsSchema.safeParse(args);
  const usage = "Usage: bun run shot <plan|run|status|cancel|resume> <shot-dir> [stage]";
  if (!parsed.success) throw new Error(usage);
  const [command, directory, arg] = parsed.data;
  if (arg === undefined) return { command, directory };
  if (["status", "cancel"].includes(command)) throw new Error(usage);
  const stage = stageName.safeParse(arg);
  if (!stage.success) throw new Error(`Unknown stage: ${arg}`);
  return { command, directory, stage: stage.data };
}

async function lockWriter(fd: number) {
  if (await tryLock(fd, "exclusive")) return;
  if (!(await tryLock(fd, "shared"))) throw new Error("Another run owns this shot.");
  // A shared probe can succeed alongside observers, but never alongside an active writer.
  await tryLock(fd, "exclusive", true);
}

async function runCommand(root: FileHandle, resume: boolean, stage?: Stage) {
  await lockWriter(root.fd);
  const manifest = await readManifest(fdPath(root));
  if (!resume && manifest.run?.state === "running") {
    throw new Error("Run interrupted. Use resume to continue from verified outputs.");
  }
  const target = resume ? manifest.run?.target : undefined;
  return execute(root, manifest, stage ?? target ?? defaultTarget, resume);
}

function pendingComfyAttempt(manifest: Manifest) {
  return manifest.attempts.find(({ state, address }) => state === "unknown" && address);
}

async function cancelDisconnected(root: FileHandle) {
  if (!(await tryLock(root.fd, "exclusive"))) throw new Error("Another run owns this shot.");
  const dir = fdPath(root);
  const manifest = await readManifest(dir);
  const attempt = pendingComfyAttempt(manifest);
  if (!attempt) throw new Error("No active run to cancel.");
  const prior = manifest.run;
  const { stage = "generation" } = attempt;
  const active = prior?.id === (attempt.runId ?? attempt.id) ? prior : newRun(stage, stage);
  manifest.run = active;
  attempt.cancelRequested = true;
  await save(root, manifest);
  try {
    await collectComfy(
      root,
      join(dir, managed),
      manifest,
      active,
      attempt,
      comfyClient(attempt.address!),
    );
  } catch (error) {
    if (!(error instanceof ShotStop) || error.state !== "cancelled")
      return failRun(root, manifest, active, error);
    active.state = "cancelled";
    active.reason = error.message;
    active.updatedAt = now();
    await save(root, manifest);
    return { cancelled: attempt.id, promptId: attempt.promptId };
  }
  throw new Error("ComfyUI did not confirm cancellation.");
}

async function requestCancellation(outputs: FileHandle, id: string) {
  const file = cancelFile(id);
  await using signal = await checked(fdPath(outputs), file);
  if (!signal) {
    await writeNew(join(fdPath(outputs), file), "cancel\n").catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      },
    );
    await outputs.sync();
  }
}

async function cancel(root: FileHandle, manifest: Manifest) {
  const last = manifest.run;
  if (last?.state !== "running" || (await tryLock(root.fd, "shared"))) {
    if (!pendingComfyAttempt(manifest)) throw new Error("No active run to cancel.");
    return cancelDisconnected(root);
  }
  await using outputs = await checked(fdPath(root), managed, true);
  if (!outputs) throw new Error("Shot output directory disappeared.");
  await tryLock(outputs.fd, "exclusive", true);
  const current = (await readManifest(fdPath(root))).run;
  if (current?.id !== last.id || current.state !== "running") {
    throw new Error("Cancellation cutoff passed. No active run to cancel.");
  }
  await requestCancellation(outputs, last.id);
  return { cancellationRequested: last.id };
}

async function reportSnapshot(root: FileHandle, manifest: Manifest) {
  if (manifest.run?.state !== "running") return { manifest, run: manifest.run };
  await using lock = await open(`${fdPath(root)}/.`, directoryFlags);
  if (!(await tryLock(lock.fd, "shared"))) return { manifest, run: manifest.run };
  const latest = await readManifest(fdPath(lock));
  const last = latest.run;
  return {
    manifest: latest,
    run:
      last?.state === "running"
        ? { ...last, state: "interrupted", reason: "Process exited. Use resume." }
        : last,
  };
}

async function inspectForReport(dir: string, manifest: Manifest, status: boolean) {
  try {
    return await inspect(dir, manifest);
  } catch (error) {
    if (!status || !(error instanceof SourceUnavailable)) throw error;
    const stages = Object.fromEntries(
      names.map((name) => {
        const published = manifest.verified[name];
        return [
          name,
          published
            ? {
                state: "stale",
                output: outputPath(name, published.id),
                outputHash: published.outputHash,
              }
            : { state: "pending" },
        ];
      }),
    );
    return { sourceHash: manifest.sourceHash, inputError: error.message, stages };
  }
}

async function report(root: FileHandle, manifest: Manifest, status: boolean, target?: Stage) {
  const { manifest: current, run } = await reportSnapshot(root, manifest);
  const plan = await inspectForReport(fdPath(root), current, status);
  const selected = status ? run?.target : target;
  return { ...plan, target: selected ?? defaultTarget, run, attempts: current.attempts };
}

async function openShot(directory: string) {
  const requested = resolve(directory);
  const root = await open(requested, directoryFlags);
  try {
    if ((await realpath(fdPath(root))) !== requested)
      throw new Error("Symlink refused in shot directory path.");
    return root;
  } catch (error) {
    await root.close();
    throw error;
  }
}

async function readVista4dShot(root: FileHandle) {
  const dir = fdPath(root);
  if (!(await tryLock(root.fd, "shared"))) throw new Error("Another run owns this shot.");
  const manifest = await readManifest(dir);
  if (manifest.conform?.frameCount !== 49) throw new Error("Vista4D requires exactly 49 frames.");
  const settings = manifest.vista4d;
  if (!settings) throw new Error("Missing vista4d settings in the shot manifest.");
  const plan = await inspect(dir, manifest, ordered("guide", manifest));
  if (plan.stages.guide.state !== "verified") {
    throw new Error(
      "Vista4D needs an approved, verified guide and all input masks. Run the shot pipeline first.",
    );
  }
  return { manifest, settings };
}

async function vista4dReference(dir: string, scene: string, manifest: Manifest) {
  const built = `${managed}/${outputDir("scene", manifest.verified.scene!.id)}/camera.blend`;
  await using baseline = await checked(dir, built);
  if (!baseline) throw new Error("Missing the verified unedited scene.");
  await using reviewed = await open(join(scene, "camera.blend"), readFlags);
  if ((await fileHash(baseline)) === (await fileHash(reviewed))) return;
  const reference = join(scene, "reference");
  await mkdir(reference);
  await snapshotSceneBundle(dir, manifest, reference, "scene");
  return reference;
}

/** Reads the verified 49-frame shot under a shared lock and opens its approved inputs for export.
 * @throws On a stale or incomplete shot, an active writer, or a failed export. */
export async function withVista4dInputs(
  shot: string,
  consume: (inputs: {
    settings: NonNullable<Manifest["vista4d"]>;
    calibration: Manifest["scene"];
    plateRaster: z.infer<typeof maskShape.shape.plate>;
    scene: string;
    reference?: string;
    plate: string;
    guide: string;
    masks: string;
  }) => Promise<void>,
) {
  await using root = await openShot(shot);
  const dir = fdPath(root);
  const { manifest, settings } = await readVista4dShot(root);
  const bundle = (stage: Stage) => `${managed}/${outputDir(stage, manifest.verified[stage]!.id)}`;
  const input = async (path: string, directory = false) => {
    const file = await checked(dir, path, directory);
    if (!file) throw new Error(`Missing Vista4D input: ${path}`);
    return file;
  };
  await using plate = await input(`${bundle("prepare")}/plate.mov`);
  await using sceneRecord = await input(`${bundle("scene")}/${artifact}`);
  await using guide = await input(bundle("guide"), true);
  await using masks = await input(`${bundle("masks")}/subject`, true);
  const scene = await realpath(await mkdtemp(join(tmpdir(), "vista4d-scene-")));
  try {
    await snapshotSceneBundle(dir, manifest, scene, "coverage");
    await consume({
      settings,
      calibration: manifest.scene,
      plateRaster: maskShape.parse(JSON.parse(await sceneRecord.readFile("utf8"))).plate,
      scene,
      reference: await vista4dReference(dir, scene, manifest),
      plate: fdPath(plate, process.pid),
      guide: fdPath(guide, process.pid),
      masks: fdPath(masks, process.pid),
    });
    for (const stage of ["prepare", "masks", "guide"] as const) {
      if (!(await verifiedFile(dir, stage, manifest))) {
        throw new Error(`Vista4D ${stage} inputs changed during export.`);
      }
    }
  } finally {
    await rm(scene, { recursive: true, force: true });
  }
}

/** Runs one shot command and returns its JSON report. @throws On invalid input or an unsuccessful run. */
export async function runShotCommand(args: string[]) {
  const { command, directory, stage } = readArgs(args);
  await using root = await openShot(directory);
  const dir = fdPath(root);
  if (["run", "resume"].includes(command))
    return await runCommand(root, command === "resume", stage);
  const manifest = await readManifest(dir);
  if (command === "cancel") {
    return await cancel(root, manifest);
  }
  return await report(root, manifest, command === "status", stage);
}

if (import.meta.main) {
  try {
    console.log(JSON.stringify(await runShotCommand(process.argv.slice(2)), null, 2));
  } catch (error) {
    console.error(`shot: ${message(error)}`);
    process.exitCode = 1;
  }
}
