import { constants } from "node:fs";
import { access, open, realpath, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { permissions } from "../preflight/permissions.ts";
import { probeCommand } from "../subprocess.ts";

const revision = "0aebdee6384af74868c1ce392719bbe619a405ef";
const entry = "scripts/preprocess/recon_and_seg_single.py";
const launcher = join(import.meta.dir, "vista.py");
const pixelLimit = 255000;
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes).trim();
const envPath = (name: string) => (process.env[name] ? resolve(process.env[name]) : undefined);
const size = z.object({ width: z.int().positive(), height: z.int().positive() });
const frameMap = z.object({
  fps: z.literal(24),
  picture: size,
  frames: z.array(z.object({ outputIndex: z.int().nonnegative() })).nonempty(),
});

/** Optional measured conversion from relative solve units to metres. */
export const solveOptions = z.strictObject({ metersPerUnit: z.number().positive().optional() });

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

async function vistaReady(root: string, python: string) {
  const git = async (...args: string[]) =>
    decode(await probeCommand(["git", "-C", root, ...args], 4000));
  try {
    if ((await git("rev-parse", "HEAD")) !== revision || (await git("status", "--porcelain"))) {
      return `Vista4D must be a clean checkout at ${revision}.`;
    }
    await readable(join(root, entry));
  } catch {
    return `Vista4D checkout or ${entry} is unavailable at ${root}.`;
  }
  try {
    await readable(python, constants.X_OK);
    await probeCommand([python, "-I", "-B", launcher, "--probe", root], 20_000);
    return true;
  } catch {
    return "Vista4D Python could not import Pi3X offline or verify CUDA, FFmpeg and FFprobe.";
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

/** Captures the configured runtime and local file identities without launching any model code. */
export async function solveEnvironmentKey() {
  const root = envPath("VISTA4D_ROOT");
  const python = envPath("VISTA4D_PYTHON");
  const checkpoint = envPath("PI3X_CHECKPOINT");
  const paths = [
    root && join(root, entry),
    python,
    checkpoint,
    checkpoint && join(dirname(checkpoint), "config.json"),
  ];
  const identities = await Promise.all(
    paths.map(async (path) => {
      if (!path) return null;
      const file = await stat(path, { bigint: true }).catch(() => undefined);
      return [
        path,
        ...(file ? [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].map(String) : []),
      ];
    }),
  );
  return [revision, pixelLimit, identities];
}

/** Names the raw files covered by a verified solve's digest. */
export function solveFiles(count: number) {
  return [
    "video.mp4",
    "cameras.npz",
    ...Array.from({ length: count }, (_, i) => `depths/${String(i).padStart(5, "0")}.exr`),
  ];
}

async function validate(mode: string, path: string, shape: string[]) {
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
        ...shape,
        String(pixelLimit),
      ],
      300_000,
    ),
  );
  if (!reply) return {};
  const result = z.object({ error: z.string().optional() }).passthrough().parse(JSON.parse(reply));
  if (result.error) throw new Error(result.error);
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
  await validate("plate", plate, [count, width, height].map(String));
  return { width, height, count };
}

/** Runs the pinned Vista4D script with the exact plate range and no segmentation. @throws On job failure. */
export async function runSolve(
  runtime: Runtime,
  plate: string,
  candidate: string,
  { width, height, count }: Awaited<ReturnType<typeof solvePlate>>,
  metersPerUnit?: number,
) {
  const args = [
    "--video_path",
    plate,
    "--output_folder",
    candidate,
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
  await using log = await open(join(candidate, "solve.log"), "wx", 0o600);
  const child = Bun.spawn(
    [runtime.python, "-I", "-B", "-u", launcher, "--run", runtime.root, ...args],
    {
      cwd: runtime.root,
      stdin: "ignore",
      stdout: log.fd,
      stderr: log.fd,
    },
  );
  const exit = await child.exited;
  await log.sync();
  if (exit !== 0) throw new Error(`Vista4D exited with status ${exit}; see solve.log.`);
}

/** Validates the raw solve and returns the record that callers may publish. @throws On invalid output. */
export async function solveRecord(
  runtime: Runtime,
  candidate: string,
  { width, height, count }: Awaited<ReturnType<typeof solvePlate>>,
  metersPerUnit?: number,
) {
  const geometry = await validate("solve", candidate, [count, width, height].map(String));
  return {
    ...geometry,
    version: 1,
    vistaRevision: revision,
    settings: { model: "Pi3X", checkpoint: runtime.checkpoint, pixelLimit, segKeywords: [] },
    frameCount: count,
    fps: 24,
    plate: { width, height },
    solve: { width, height },
    scale: metersPerUnit === undefined ? { units: "relative" } : { units: "metres", metersPerUnit },
  };
}
