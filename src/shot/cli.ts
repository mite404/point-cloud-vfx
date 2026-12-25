import { constants } from "node:fs";
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  realpath,
  rename,
  rm,
  type FileHandle,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { z } from "zod";
import { assessCapture, assessmentOverrides, contactSheet } from "../capture/assessment.ts";
import { cloudFiles, cloudOptions, cloudSettings, runCloud } from "../cloud/cloud.ts";
import { checkMeridianInputs } from "../comfy/meridian.ts";
import { conformOptions, conformPlate, validateConformPlate } from "../conform/conform.ts";
import {
  isMatteName,
  maskOptions,
  matteByteLimit,
  matteKinds,
  matteNames,
  processMasks,
} from "../masks/masks.ts";
import { frameFiles, guideOptions, guidePreview, renderGuide } from "../render/guide.ts";
import { runCoverage } from "../scene/coverage.ts";
import { runScene, sceneCacheFiles, sceneOptions } from "../scene/scene.ts";
import {
  hashCheckpoint,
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

const stages = {
  assess: { deps: [], files: ["source"], costCents: 0 },
  prepare: { deps: [], files: ["source"], costCents: 0 },
  solve: { deps: ["prepare"], files: [], costCents: 0 },
  masks: { deps: ["solve"], files: [], costCents: 0 },
  cloud: { deps: ["prepare", "solve", "masks"], files: [], costCents: 0 },
  scene: { deps: ["prepare", "solve", "masks", "cloud"], files: [], costCents: 0 },
  coverage: { deps: ["scene"], files: [], costCents: 0 },
  guide: { deps: ["coverage"], files: ["camera.blend"], costCents: 0 },
  generation: { deps: ["guide"], files: [], costCents: 800 },
  finish: { deps: ["generation"], files: ["grade.json"], costCents: 0 },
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
      }),
    )
    .default({}),
  attempts: z
    .array(
      z.strictObject({
        id: z.uuid(),
        inputHash: hash,
        costCents: z.int().positive(),
        state: z.enum(["unknown", "failed", "succeeded"]),
      }),
    )
    .default([]),
  run: run.optional(),
});
type Manifest = z.infer<typeof manifestSchema>;
type Run = z.infer<typeof run>;
type State = "pending" | "stale" | "verified";
type Entry = {
  inputHash: string;
  inputError?: string;
  state: State;
  output?: string;
  outputHash?: string;
};

const manifestPath = "shot.json";
const managed = ".shot";
const artifact = "result.json";
const defaultTarget: Stage = "finish";
const fixtureVersion = 2;
const assessmentVersion = 4;
const conformVersion = 1;
const masksVersion = 1;
const cloudVersion = 1;
const sceneVersion = 9;
const coverageVersion = 3;
const guideVersion = 2;
const checkpointName = (frame: number) => `${String(frame).padStart(5, "0")}.json`;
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
const directoryFlags = constants.O_DIRECTORY | constants.O_NOFOLLOW;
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
const fdPath = (file: FileHandle, pid: number | "self" = "self") => `/proc/${pid}/fd/${file.fd}`;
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
    ...frameRange(frameCount).flatMap((frame) =>
      [...frameFiles(frame), checkpointName(frame)].map((name) => `frames/${name}`),
    ),
  ],
};
function artifactNames(stage: Stage, conform: Manifest["conform"]) {
  if (stage === "assess") return [artifact, contactSheet];
  return [artifact, ...(conform ? (conformArtifacts[stage]?.(conform) ?? []) : [])];
}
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
  if ((await stageOutputHash(path, stage, manifest.conform)) !== verified.outputHash) return false;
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
  const { deps, files } = stages[name];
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

async function inspect(dir: string, manifest: Manifest) {
  await using _outputs = await checked(dir, managed, true);
  const sourceHash = await inspectSource(dir, manifest);
  const plan = {} as Record<Stage, Entry>;
  for (const name of names) {
    const input = await stageInputHash(dir, manifest, sourceHash, name, plan);
    const verified = manifest.verified[name];
    if (!verified) {
      plan[name] = { ...input, state: "pending" };
      continue;
    }
    const ready =
      !input.inputError &&
      verified.inputHash === input.inputHash &&
      (name !== "guide" || !sceneBlock(manifest, input.inputHash)) &&
      stages[name].deps.every((dep) => plan[dep].state === "verified") &&
      (await verifiedFile(dir, name, manifest));
    plan[name] = {
      ...input,
      state: ready ? "verified" : "stale",
      output: outputPath(name, verified.id),
      outputHash: verified.outputHash,
    };
  }
  return { sourceHash, stages: plan };
}

function ordered(target: Stage): Stage[] {
  return [...new Set([...stages[target].deps.flatMap(ordered), target])];
}

function spendBlock(manifest: Manifest, inputHash: string, costCents: number) {
  if (manifest.attempts.some(({ state }) => state === "unknown")) {
    return "Unknown provider status. Reconcile the recorded attempt before dispatching again.";
  }
  const { approval } = manifest;
  if (!approval) return "Spend approval required.";
  if (approval.inputHash !== inputHash) return "Stale approval. Approve the current input hash.";
  const used = manifest.attempts
    .filter((attempt) => attempt.inputHash === inputHash)
    .reduce((sum, attempt) => sum + attempt.costCents, 0);
  if (used + costCents > approval.ceilingCents) return "Spend ceiling exceeded, including retries.";
}

async function tryLock(fd: number, mode: "exclusive" | "shared", wait = false) {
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
  if (!stages[stage].deps.every((dep) => latest[dep].state === "verified")) {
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
}

async function dispatch(
  root: FileHandle,
  work: string,
  manifest: Manifest,
  active: Run,
  inputHash: string,
  costCents: number,
) {
  const reason = spendBlock(manifest, inputHash, costCents);
  if (reason) throw new ShotStop("blocked", reason);
  await checkCancellation(work, active.id);
  const attempt: Manifest["attempts"][number] = {
    id: active.id,
    inputHash,
    costCents,
    state: "unknown",
  };
  manifest.attempts.push(attempt);
  await save(root, manifest);
  await writeNew(join(work, `dispatch-${active.id}`), JSON.stringify(attempt));
  return attempt;
}

function fixtureResult(attempt: Manifest["attempts"][number]) {
  switch (process.env.SHOT_FIXTURE_RESULT) {
    case "unknown":
      throw new ShotStop(
        "blocked",
        "Unknown provider status. Reconcile the recorded attempt before dispatching again.",
      );
    case "failed":
      attempt.state = "failed";
      throw new Error("Fixture provider failed. Resume to retry within the approval ceiling.");
  }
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

async function stageOutputHash(candidate: string, stage: Stage, conform: Manifest["conform"]) {
  const files = artifactNames(stage, conform);
  const sequences = new Map<string, number>();
  for (const name of files) {
    const slash = name.indexOf("/");
    if (slash === -1) continue;
    const folder = name.slice(0, slash);
    sequences.set(folder, (sequences.get(folder) ?? 0) + 1);
  }
  // The digest requires every expected file. The count rules out additional entries.
  for (const [folder, count] of sequences) {
    await using sequence = await checked(candidate, folder, true);
    if (!sequence || (await readdir(fdPath(sequence))).length !== count) return undefined;
  }
  return outputHash(candidate, files);
}

async function verifyOutput(
  candidate: string,
  stage: Stage,
  conform: Manifest["conform"],
  expected: string,
) {
  if ((await stageOutputHash(candidate, stage, conform)) !== expected)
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

async function approvedSolveRuntime(requested?: string) {
  const { runtime, report } = await solvePreflight();
  if (!runtime) {
    const reasons = report.checks.flatMap((check) =>
      check.status === "blocked" ? [check.detail] : [],
    );
    throw new ShotStop("blocked", reasons.join(" "));
  }
  const checkpointSha256 = await hashCheckpoint(runtime);
  if (requested && requested !== checkpointSha256) {
    throw new ShotStop(
      "blocked",
      "Pi3X checkpoint SHA-256 does not match shot.solve.checkpointSha256.",
    );
  }
  return { runtime, checkpointSha256 };
}

async function writeSolveOutput(
  root: FileHandle,
  staging: FileHandle,
  manifest: Manifest,
  files: string[],
) {
  const { runtime, checkpointSha256 } = await approvedSolveRuntime(
    manifest.solve?.checkpointSha256,
  );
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
  await runSolve(runtime, root, plate, staging, shape, scale);
  if (checkpointSha256 !== (await hashCheckpoint(runtime))) {
    throw new Error("Pi3X checkpoint SHA-256 changed during the solve.");
  }
  const hashes = await artifactHashes(fdPath(staging), files.slice(1), true);
  const record = await solveRecord(input, destination, shape, checkpointSha256, scale);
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
  const scratch = await mkdtemp(join(tmpdir(), "shot-scene-"));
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
    for (const name of artifactNames("scene", manifest.conform)) {
      await using source = await checked(dir, `${bundle}/${name}`);
      if (!source) throw new Error(`Missing coverage input: ${name}`);
      await copyFile(fdPath(source), join(scratch, name), constants.COPYFILE_EXCL);
    }
    if ((await stageOutputHash(scratch, "scene", manifest.conform)) !== scene.outputHash)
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
  const temp = join(cache, "checkpoint.tmp");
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
      await copyFile(fdPath(input), join(frames, name), constants.COPYFILE_EXCL);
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
  const reviewed = manifest.verified.coverage!;
  const source = `${managed}/${outputDir("coverage", reviewed.id)}`;
  const scratch = await mkdtemp(join(tmpdir(), "guide-render-"));
  try {
    await mkdir(join(scratch, "cloud-full"));
    for (const name of artifactNames("coverage", manifest.conform)) {
      await using input = await checked(dir, `${source}/${name}`);
      if (!input) throw new Error(`Missing reviewed guide input: ${name}`);
      await copyFile(fdPath(input), join(scratch, name), constants.COPYFILE_EXCL);
    }
    await verifyOutput(scratch, "coverage", manifest.conform, reviewed.outputHash);
    await cancellation();
    await renderGuide(await realpath(scratch), missing, settings, async (frame) => {
      await saveGuideFrame(scratch, store, inputHash, frame);
      await cancellation();
    });
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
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
  await guidePreview(frames, join(candidate, "preview.mp4"), settings.percentage);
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
  // ponytail: failed staging entries stay untracked; safe reclamation needs an ownership protocol.
  await using staging = await open(temp, directoryFlags);
  const candidate = fdPath(staging);
  const files = artifactNames(stage, manifest.conform);
  const expected = await writeStageOutput(root, staging, manifest, stage, inputHash, files, () =>
    checkCancellation(work, id),
  ).catch((error: unknown) => {
    if (stage !== "solve" || !manifest.conform || error instanceof ShotStop) throw error;
    throw new Error(`${message(error)} Evidence: ${managed}/${basename(temp)}/`, {
      cause: error,
    });
  });
  if (process.env.SHOT_FIXTURE_DELAY === stage) await Bun.sleep(1000);
  await checkCancellation(work, id);
  await verifyOutput(candidate, stage, manifest.conform, expected);
  if ((await realpath(work)) !== join(await realpath(fdPath(root)), managed)) {
    throw new Error("Shot output directory moved during the run.");
  }
  await checkDirectoryEntry(temp, staging);
  await checkStageInputs(root, manifest, stage, inputHash);
  const { costCents } = stages[stage];
  const attempt = costCents
    ? await dispatch(root, work, manifest, active, inputHash, costCents)
    : undefined;
  if (attempt) fixtureResult(attempt);

  const destination = join(work, outputDir(stage, id));
  await staging.sync();
  await rename(temp, destination);
  await checkDirectoryEntry(destination, staging);
  await verifyOutput(candidate, stage, manifest.conform, expected);
  await outputs.sync();
  manifest.verified[stage] = { id, inputHash, outputHash: expected, verifiedAt: now() };
  if (attempt) attempt.state = "succeeded";
  await save(root, manifest);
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
      manifest.verified[stage]?.inputHash === inputHash &&
      (await verifiedFile(fdPath(root), stage, manifest))
    )
      continue;
    active.updatedAt = now();
    await save(root, manifest);
    await checkCancellation(fdPath(outputs), active.id);
    await publishStage(root, outputs, manifest, active, inputHash);
    if (
      ["prepare", "solve", "masks", "cloud", "scene", "coverage", "guide"].includes(stage) &&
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

async function execute(root: FileHandle, manifest: Manifest, target: Stage, resume: boolean) {
  const dir = fdPath(root);
  const plan = await inspect(dir, manifest);
  const queue = ordered(target).filter((stage) => plan.stages[stage].state !== "verified");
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

async function cancel(root: FileHandle, last?: Run) {
  if (last?.state !== "running" || (await tryLock(root.fd, "shared")))
    throw new Error("No active run to cancel.");
  await using outputs = await checked(fdPath(root), managed, true);
  if (!outputs) throw new Error("Shot output directory disappeared.");
  await tryLock(outputs.fd, "exclusive", true);
  const current = (await readManifest(fdPath(root))).run;
  if (current?.id !== last.id || current.state !== "running") {
    throw new Error("Cancellation cutoff passed. No active run to cancel.");
  }
  const file = cancelFile(last.id);
  await using signal = await checked(fdPath(outputs), file);
  if (!signal) {
    await writeNew(join(fdPath(outputs), file), "cancel\n").catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      },
    );
  }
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

/** Runs one shot command and returns its JSON report. @throws On invalid input or an unsuccessful run. */
export async function runShotCommand(args: string[]) {
  const { command, directory, stage } = readArgs(args);
  const requested = resolve(directory);
  await using root = await open(requested, directoryFlags);
  const dir = fdPath(root);
  if ((await realpath(dir)) !== requested)
    throw new Error("Symlink refused in shot directory path.");
  if (["run", "resume"].includes(command))
    return await runCommand(root, command === "resume", stage);
  const manifest = await readManifest(dir);
  if (command === "cancel") {
    await inspect(dir, manifest);
    return await cancel(root, manifest.run);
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
