import { constants } from "node:fs";
import { access, realpath, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "zod";
import meridian from "../experiments/meridian/graph.json";
import { comfyClient, graphIssues, type NodeSchemas } from "../src/comfy/client.ts";
import { readinessReport, type Facts, type Frames } from "../src/preflight/report.ts";
import { probeCommand } from "../src/subprocess.ts";

const approvalPath = ".amp/in/preflight-approvals.json";
const approval = z.object({
  licenseBasis: z.string().trim().min(1),
  intendedUse: z.string().trim().min(1),
});
const approvalFile = z.record(z.string(), z.unknown());
const models = {
  vistaApproval: "vista4d",
  pi3xApproval: "pi3x",
  sam3Approval: "sam3",
  h3Approval: "minimax-h3",
} as const;
const modelInputs = new Set(["unet_name", "clip_name", "vae_name", "lora_name"]);
const generationLoaderInputs = Object.values(meridian)
  .filter(({ inputs }) => Object.keys(inputs).some((input) => modelInputs.has(input)))
  .flatMap(({ class_type: loader, inputs }) =>
    Object.entries(inputs).map(([input, value]) => ({ loader, input, value })),
  );
const finishing = {
  source: { class_type: "LoadImage", inputs: { image: "" } },
  model: { class_type: "UpscaleModelLoader", inputs: { model_name: "" } },
  upscale: {
    class_type: "ImageUpscaleWithModel",
    inputs: { upscale_model: ["model", 0], image: ["source", 0] },
  },
  fit: {
    class_type: "ImageScale",
    inputs: {
      image: ["upscale", 0],
      upscale_method: "lanczos",
      width: 1920,
      height: 1080,
      crop: "center",
    },
  },
  save: { class_type: "SaveImage", inputs: { images: ["fit", 0], filename_prefix: "" } },
};
const menuChoices = z.union([
  z
    .tuple([z.array(z.string())])
    .rest(z.unknown())
    .transform(([names]) => names),
  z
    .tuple([z.literal("COMBO"), z.object({ options: z.array(z.string()) })])
    .transform(([, { options }]) => options),
]);
type ComfyStage = "generation" | "finishing";

function reason(error: unknown) {
  return error instanceof z.ZodError
    ? "Unexpected data from the probe."
    : error instanceof Error
      ? error.message
      : "Probe failed.";
}

async function outcome(run: () => Promise<unknown>): Promise<true | string> {
  try {
    await run();
    return true;
  } catch (error) {
    return reason(error);
  }
}

async function permissions() {
  let approvals: Record<string, unknown> = {};
  try {
    await probeCommand(["git", "check-ignore", "--quiet", "--", approvalPath], 2000);
    if ((await realpath(approvalPath)) === resolve(approvalPath)) {
      approvals = approvalFile.parse(await Bun.file(approvalPath).json());
    }
  } catch {
    // A missing, tracked or unreadable file grants no permission.
  }
  const sam = approval.extend({ checkpointAccess: z.literal(true) });
  return {
    vistaApproval:
      approval.safeParse(approvals[models.vistaApproval]).success || "No Vista4D approval.",
    pi3xApproval: approval.safeParse(approvals[models.pi3xApproval]).success || "No Pi3X approval.",
    sam3Approval:
      sam.safeParse(approvals[models.sam3Approval]).success ||
      "No SAM3 approval with checkpoint access.",
    h3Approval:
      approval.safeParse(approvals[models.h3Approval]).success || "No MiniMax H3 approval.",
  };
}

async function blender() {
  const session = `preflight-${crypto.randomUUID()}`;
  const call = (operation: string) =>
    probeCommand(["ba", "--session", session, operation, "--json", "-"], 5000, new Blob(["{}"]));
  try {
    const reply: unknown = JSON.parse(new TextDecoder().decode(await call("session.info")));
    z.object({ blender_version: z.string().min(1) }).parse(reply);
  } finally {
    await call("session.shutdown").catch(() => {});
  }
}

async function vistaEnvironment() {
  const { VISTA4D_ROOT, VISTA4D_PYTHON } = process.env;
  if (!VISTA4D_ROOT || !VISTA4D_PYTHON)
    throw new Error("Vista4D checkout and Python are not configured.");
  const entry = join(VISTA4D_ROOT, "utils/recon_and_seg/recon_pi3.py");
  if (!(await Bun.file(entry).exists()))
    throw new Error("Vista4D Pi3X reconstruction code was not found.");
  await probeCommand(
    [
      VISTA4D_PYTHON,
      "-I",
      "-B",
      "-c",
      `import os, sys

def offline(event, args):
    if event.startswith('socket.') or event in ('subprocess.Popen', 'os.system', 'os.exec', 'os.posix_spawn'):
        raise RuntimeError('Vista4D preflight imports must run offline')

sys.addaudithook(offline)
os.environ['HF_HUB_OFFLINE'] = '1'
os.environ['TRANSFORMERS_OFFLINE'] = '1'
sys.path.insert(0, sys.argv[1])
import torch, torchvision, cv2, numpy, PIL, OpenEXR, pi3, sam3, diffsynth
from utils.recon_and_seg import recon_pi3, seg_sam3_official
if not torch.cuda.is_available():
    raise SystemExit(1)`,
      resolve(VISTA4D_ROOT),
    ],
    8000,
  );
}

async function localAsset(path: string | undefined, label: string): Promise<true | string> {
  if (!path) return `No local path configured for ${label}.`;
  try {
    const file = await stat(path);
    if (file.isFile() && file.size > 0) {
      await access(path, constants.R_OK);
      return true;
    }
  } catch {
    // Missing and unreadable files both leave readiness unverified.
  }
  return `Missing, empty or unreadable ${label}: ${path}.`;
}

function advertisedChoices(input: unknown) {
  const choices = menuChoices.safeParse(input);
  return choices.success ? choices.data : [];
}

function loaderIssues(nodes: NodeSchemas) {
  const issues = new Set<string>();
  for (const { loader, input, value } of generationLoaderInputs) {
    const schema = nodes[loader];
    if (!schema) continue;
    const field = schema.input.required?.[input] ?? schema.input.optional?.[input];
    if (!field) issues.add(`Missing input ${loader}.${input}`);
    else if (typeof value === "string" && !advertisedChoices(field).includes(value)) {
      issues.add(`${loader}.${input} does not offer ${value}`);
    }
  }
  return [...issues].sort();
}

function generationResult(nodes: NodeSchemas): true | string {
  return [...graphIssues(nodes, meridian), ...loaderIssues(nodes)].join("; ") || true;
}

function finishingResult(nodes: NodeSchemas): true | string {
  const issues = graphIssues(nodes, finishing);
  if (issues.length) return issues.join("; ");
  return (
    advertisedChoices(
      nodes.UpscaleModelLoader?.input.required?.model_name ??
        nodes.UpscaleModelLoader?.input.optional?.model_name,
    ).some(Boolean) || "ComfyUI lists no local upscale model."
  );
}

async function preflight(frames: Frames, selected?: ComfyStage) {
  const facts: Facts = await permissions();
  const assets = process.env.MERIDIAN_ASSETS_DIR;
  const embedding = `fixed_embed_${frames}.pt`;
  const local = Promise.all([
    outcome(() => probeCommand(["ffmpeg", "-version"], 3000)),
    outcome(() => probeCommand(["ffprobe", "-version"], 3000)),
    outcome(blender),
    outcome(vistaEnvironment),
    localAsset(assets ? join(assets, embedding) : undefined, embedding),
    localAsset(process.env.PI3X_CHECKPOINT, "Pi3X checkpoint"),
    localAsset(process.env.SAM3_CHECKPOINT, "SAM3 checkpoint"),
  ]);
  let comfy: ReturnType<typeof comfyClient> | undefined;
  let nodes: NodeSchemas | undefined;
  const comfyCheck = await outcome(async () => {
    const client = comfyClient(process.env.COMFYUI_URL ?? "http://127.0.0.1:8188");
    comfy = client;
    const [info, memory] = await Promise.allSettled([client.nodes(), client.freeCudaBytes()]);
    if (memory.status === "fulfilled") facts.freeCudaBytes = memory.value;
    if (info.status === "rejected") throw info.reason;
    nodes = info.value;
    facts.generationNodes = generationResult(nodes);
    facts.finishingNodes = finishingResult(nodes);
  });
  if (comfyCheck !== true) facts.generationNodes = facts.finishingNodes = comfyCheck;
  [
    facts.ffmpeg,
    facts.ffprobe,
    facts.blender,
    facts.vistaEnvironment,
    facts.meridianAssets,
    facts.pi3xCheckpoint,
    facts.sam3Checkpoint,
  ] = await local;

  const timestamp = new Date().toISOString();
  const report = readinessReport(facts, timestamp, frames);
  const scope = selected ? [report.stages[selected]] : Object.values(report.stages);
  const canProbe = scope.every(({ checks }) =>
    checks.every((check) => check.id === "roundtrip" || check.status === "ready"),
  );
  if (!comfy || !nodes || !canProbe) return report;
  const client = comfy;
  const schemas = nodes;
  facts.roundtrip = await outcome(() => client.roundtrip(schemas));
  return readinessReport(facts, timestamp, frames);
}

const args = process.argv.slice(2);
const flags = new Set(args);
const generationOnly = flags.has("--stage=generation");
const finishingOnly = flags.has("--stage=finishing");
if (
  args.some(
    (arg) =>
      ![
        "--json",
        "--frames=73",
        "--frames=243",
        "--stage=generation",
        "--stage=finishing",
      ].includes(arg),
  ) ||
  (flags.has("--frames=73") && flags.has("--frames=243")) ||
  (generationOnly && finishingOnly)
) {
  console.error(
    "Usage: bun run preflight [--json] [--frames=73|--frames=243] [--stage=generation|--stage=finishing]",
  );
  process.exitCode = 2;
} else {
  const report = await preflight(
    flags.has("--frames=243") ? 243 : 73,
    generationOnly ? "generation" : finishingOnly ? "finishing" : undefined,
  );
  if (flags.has("--json")) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(
      `Preflight v${report.version} | ${report.timestamp} | ${report.frames} generation frames`,
    );
    for (const [name, stage] of Object.entries(report.stages)) {
      console.log(`${name}: ${stage.status}`);
      for (const check of stage.checks) {
        console.log(
          `  ${check.label}: ${check.status === "ready" ? "ready" : `${check.detail} ${check.nextAction}`}`,
        );
      }
    }
  }
}
