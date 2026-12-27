import { constants } from "node:fs";
import {
  access,
  copyFile,
  mkdir,
  open,
  readFile,
  realpath,
  stat,
  type FileHandle,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { permissions } from "../preflight/permissions.ts";
import { probeCommand } from "../subprocess.ts";

const revision = "0aebdee6384af74868c1ce392719bbe619a405ef";
const entry = "scripts/preprocess/recon_and_seg_single.py";
const segmentation = "utils/recon_and_seg/seg_sam3_official.py";
const launcher = join(import.meta.dir, "vista.py");
const pixelLimit = 255000;
const offline = ["unshare", "--map-current-user", "--net", "--"];
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes).trim();
const envPath = (name: string) => (process.env[name] ? resolve(process.env[name]) : undefined);
const size = z.object({ width: z.int().positive(), height: z.int().positive() });
const row = z.tuple([z.number(), z.number(), z.number()]);
const matrix = z.tuple([row, row, row]);
const identity = JSON.stringify([
  [1, 0, 0],
  [0, 1, 0],
  [0, 0, 1],
]);
const geometryReport = z.strictObject({
  inference: size,
  frames: z.array(
    z.strictObject({
      index: z.int().nonnegative(),
      usableDepthFraction: z.number().min(0.95).max(1),
    }),
  ),
  pixelTransform: z.strictObject({
    crop: size.extend({ x: z.literal(0), y: z.literal(0) }),
    scale: z.tuple([z.literal(1), z.literal(1)]),
    plateToSolve: matrix,
    solveToPlate: matrix,
  }),
});
const frameMap = z.object({
  fps: z.literal(24),
  picture: size,
  frames: z.array(z.object({ outputIndex: z.int().nonnegative() })).nonempty(),
});

const macReceiptFile = "mac-solve.json";
const macReceipt = z.strictObject({
  vistaRevision: z.literal(revision),
  pixelLimit: z.literal(pixelLimit),
  checkpointSha256: z.hash("sha256", { enc: "hex" }),
  plateSha256: z.hash("sha256", { enc: "hex" }),
});

/** Optional measured scale and requested model content identity for a shot. */
export const solveOptions = z.strictObject({
  metersPerUnit: z.number().positive().optional(),
  checkpointSha256: z.hash("sha256", { enc: "hex" }).optional(),
});

/** Versioned, machine-independent settings of the solve implementation. */
export const solveIdentity = [3, revision, pixelLimit] as const;

type Runtime = { root: string; python: string; model: string; checkpoint: string };

function check(label: string, outcome: true | string) {
  return outcome === true
    ? { label, status: "ready" as const }
    : { label, status: "blocked" as const, detail: outcome };
}

async function readable(path: string, mode = constants.R_OK) {
  const file = await stat(path);
  if (!file.isFile() || file.size === 0) throw new Error("Not a nonempty regular file");
  await access(path, mode);
}

async function vistaReady(root: string, python: string, sam3 = false) {
  const script = sam3 ? segmentation : entry;
  const git = async (...args: string[]) =>
    decode(await probeCommand(["git", "-C", root, ...args], 4000));
  try {
    if ((await git("rev-parse", "HEAD")) !== revision || (await git("status", "--porcelain"))) {
      return `Vista4D must be a clean checkout at ${revision}.`;
    }
    await readable(join(root, script));
  } catch {
    return `Vista4D checkout or ${script} is unavailable at ${root}.`;
  }
  try {
    await probeCommand([...offline, "true"], 4000);
  } catch {
    return "Cannot create an offline network namespace. Install util-linux unshare and enable user network namespaces.";
  }
  try {
    await readable(python, constants.X_OK);
    await probeCommand(
      [...offline, python, "-I", "-B", launcher, sam3 ? "--probe-sam3" : "--probe", root],
      20_000,
    );
    return true;
  } catch {
    return `Vista4D Python could not import ${sam3 ? "SAM3" : "Pi3X"} offline or verify CUDA, FFmpeg and FFprobe.`;
  }
}

async function checkpointReady(checkpoint?: string) {
  if (!checkpoint) return "Set PI3X_CHECKPOINT to a local Pi3X/model.safetensors file.";
  const model = dirname(checkpoint);
  if (!model.endsWith("Pi3X")) return "The checkpoint folder name must end in Pi3X.";
  if (checkpoint !== join(model, "model.safetensors")) {
    return "PI3X_CHECKPOINT must point to the local model.safetensors file.";
  }
  try {
    await readable(checkpoint);
    if (!(await realpath(model)).endsWith("Pi3X"))
      return "The checkpoint folder must resolve to Pi3X.";
    return true;
  } catch {
    return `Missing or unreadable Pi3X checkpoint or folder: ${checkpoint}.`;
  }
}

/** Checks permission and the local Pi3X runtime without loading weights or starting inference. */
export async function solvePreflight() {
  const { vistaApproval, pi3xApproval } = await permissions();
  const root = envPath("VISTA4D_ROOT");
  const python = envPath("VISTA4D_PYTHON");
  const checkpoint = envPath("PI3X_CHECKPOINT");
  const checkpointCheck = await checkpointReady(checkpoint);
  const vistaCheck =
    !root || !python
      ? "Vista4D checkout and Python are not configured. Set VISTA4D_ROOT and VISTA4D_PYTHON."
      : vistaApproval === true && pi3xApproval === true && checkpointCheck === true
        ? await vistaReady(root, python)
        : "Vista4D Python was not probed without approvals and a local Pi3X checkpoint.";
  const checks = [
    check("Vista4D permission", vistaApproval),
    check("Pi3X permission", pi3xApproval),
    check("Vista4D environment", vistaCheck),
    check("Pi3X checkpoint", checkpointCheck),
  ];
  const runtime =
    root && python && checkpoint && vistaCheck === true
      ? { root, python, checkpoint, model: dirname(checkpoint) }
      : undefined;
  return { runtime, report: { status: runtime ? "ready" : "blocked", checks } };
}

/** Streams the local checkpoint bytes without loading the model. @throws If the file is unreadable. */
export async function hashCheckpoint(runtime: Runtime) {
  const hash = new Bun.CryptoHasher("sha256");
  await using file = await open(runtime.checkpoint, "r");
  for await (const bytes of file.createReadStream({ autoClose: false })) hash.update(bytes);
  return hash.digest("hex");
}

/** Reads the finished Mac solve named by PI3X_SOLVE, or a reason to refuse it. */
export async function macSolve(metersPerUnit?: number) {
  const folder = envPath("PI3X_SOLVE");
  if (!folder) return undefined;
  const { vistaApproval, pi3xApproval } = await permissions();
  const reasons: string[] = [vistaApproval, pi3xApproval].filter((reason) => reason !== true);
  if (metersPerUnit !== undefined)
    reasons.push("A Mac solve has relative scale. Remove solve.metersPerUnit from shot.json.");
  if (reasons.length) return { reasons };
  try {
    const bytes = await readFile(join(folder, macReceiptFile), "utf8");
    return { folder, receipt: macReceipt.parse(JSON.parse(bytes)) };
  } catch {
    return { reasons: [`No finished Mac solve at ${folder}. ${macReceiptFile} is unusable.`] };
  }
}

/** Copies a Mac solve's raw files into staging, with its receipt as the log. @throws If one is missing. */
export async function copyMacSolve(folder: string, staging: string, count: number) {
  await mkdir(join(staging, "depths"));
  await copyFile(join(folder, macReceiptFile), join(staging, "solve.log"), constants.COPYFILE_EXCL);
  for (const name of solveFiles(count))
    await copyFile(join(folder, name), join(staging, name), constants.COPYFILE_EXCL);
}

/** Checks the approvals and offline runtime needed to generate missing mattes. */
export async function sam3Preflight() {
  const { vistaApproval, sam3Approval } = await permissions();
  const root = envPath("VISTA4D_ROOT");
  const python = envPath("VISTA4D_PYTHON");
  const checkpoint = envPath("SAM3_CHECKPOINT");
  const reasons: string[] = [vistaApproval, sam3Approval].filter((reason) => reason !== true);
  if (!checkpoint) reasons.push("Set SAM3_CHECKPOINT to the approved local checkpoint file.");
  else {
    try {
      await readable(checkpoint);
    } catch {
      reasons.push(`Missing or unreadable SAM3 checkpoint: ${checkpoint}.`);
    }
  }
  if (!root || !python)
    reasons.push("Set VISTA4D_ROOT and VISTA4D_PYTHON to the local SAM3 environment.");
  if (reasons.length || !root || !python || !checkpoint) return { reasons };
  const ready = await vistaReady(root, python, true);
  return ready === true ? { runtime: { root, python, checkpoint } } : { reasons: [ready] };
}

/** Generates raw mattes with the pinned Vista4D SAM3 adapter in an offline network namespace. @throws On job failure. */
export async function runSam3(
  runtime: Pick<Runtime, "root" | "python">,
  owner: FileHandle,
  video: FileHandle,
  staging: FileHandle,
  checkpoint: FileHandle,
  shape: { count: number; width: number; height: number },
  passes: Record<string, string[]>,
) {
  const exit = await Bun.spawn(
    [
      ...offline,
      runtime.python,
      "-I",
      "-B",
      "-u",
      launcher,
      "--run-sam3",
      runtime.root,
      String(process.pid),
      String(shape.count),
      String(shape.width),
      String(shape.height),
      JSON.stringify(passes),
    ],
    {
      cwd: runtime.root,
      stdio: ["ignore", 2, "inherit", video.fd, staging.fd, owner.fd, checkpoint.fd],
    },
  ).exited;
  if (exit !== 0) throw new Error(`Vista4D SAM3 exited with status ${exit}.`);
}

/** Names the raw files covered by a verified solve's digest. */
export function solveFiles(count: number) {
  return [
    "video.mp4",
    "cameras.npz",
    ...Array.from({ length: count }, (_, i) => `depths/${String(i).padStart(5, "0")}.exr`),
  ];
}

async function validate(mode: string, path: string, args: string[]) {
  const reply = decode(
    await probeCommand(
      [
        "uv",
        "run",
        "--locked",
        "--offline",
        "--project",
        join(import.meta.dir, "../.."),
        "python",
        join(import.meta.dir, "validate.py"),
        mode,
        path,
        ...args,
      ],
      300_000,
    ),
  );
  const result: unknown = reply ? JSON.parse(reply) : undefined;
  const failure = z.object({ error: z.string() }).safeParse(result);
  if (failure.success) throw new Error(failure.data.error);
  return result;
}

/** Parses the verified F004 map, then checks decoded plate dimensions, indexing and timing. @throws On mismatch. */
export async function solvePlate(plate: string, map: string) {
  const {
    frames,
    picture: { width, height },
  } = frameMap.parse(JSON.parse(map));
  if (frames.some(({ outputIndex }, i) => outputIndex !== i)) {
    throw new Error("Prepared plate frame map indices are not consecutive.");
  }
  const count = frames.length;
  if ((await validate("plate", plate, [count, width, height].map(String))) !== true) {
    throw new Error("Prepared plate validation did not acknowledge the plate.");
  }
  return { width, height, count };
}

/** Runs the pinned Vista4D script with the exact plate range and no segmentation. @throws On job failure. */
export async function runSolve(
  runtime: Runtime,
  owner: FileHandle,
  plate: FileHandle,
  staging: FileHandle,
  { width, height, count }: Awaited<ReturnType<typeof solvePlate>>,
  metersPerUnit?: number,
) {
  const args = [
    "--video_path",
    "/proc/self/fd/3",
    "--output_folder",
    "/proc/self/fd/4",
    "--recon_method",
    "pi3",
    "--pi3_model_id",
    runtime.model,
    "--num_frames",
    String(count),
    "--width",
    String(width),
    "--height",
    String(height),
    "--pi3_pixel_limit",
    String(pixelLimit),
    "--scene_scale",
    String(metersPerUnit ?? 1),
    "--seg_keywords",
  ];
  await using log = await open(`/proc/self/fd/${staging.fd}/solve.log`, "wx", 0o600);
  const child = Bun.spawn(
    [
      ...offline,
      runtime.python,
      "-I",
      "-B",
      "-u",
      launcher,
      "--run",
      runtime.root,
      String(process.pid),
      ...args,
    ],
    {
      cwd: runtime.root,
      // Keep the owner's flock alive until the solver actually exits, even after runner death.
      stdio: ["ignore", log.fd, log.fd, plate.fd, staging.fd, owner.fd],
    },
  );
  const exit = await child.exited;
  await log.sync();
  if (exit !== 0) throw new Error(`Vista4D exited with status ${exit}; see solve.log.`);
}

/** Validates the raw solve and returns the record that callers may publish. @throws On invalid output. */
export async function solveRecord(
  plate: string,
  candidate: string,
  { width, height, count }: Awaited<ReturnType<typeof solvePlate>>,
  checkpointSha256: string,
  device: "cuda" | "mps",
  metersPerUnit?: number,
) {
  const parsed = geometryReport.safeParse(
    await validate("solve", candidate, [...[count, width, height, pixelLimit].map(String), plate]),
  );
  if (!parsed.success) throw new Error("Solve has incomplete validation evidence.");
  const geometry = parsed.data;
  const { crop, plateToSolve, solveToPlate } = geometry.pixelTransform;
  if (
    geometry.frames.length !== count ||
    geometry.frames.some(({ index }, i) => index !== i) ||
    crop.width !== width ||
    crop.height !== height ||
    JSON.stringify(plateToSolve) !== identity ||
    JSON.stringify(solveToPlate) !== identity
  )
    throw new Error("Solve has inconsistent frame or pixel transform evidence.");
  return {
    ...geometry,
    version: 2,
    vistaRevision: revision,
    settings: { model: "Pi3X", device, checkpointSha256, pixelLimit, segKeywords: [] },
    frameCount: count,
    fps: 24,
    plate: { width, height },
    solve: { width, height },
    scale: metersPerUnit === undefined ? { units: "relative" } : { units: "metres", metersPerUnit },
  };
}
