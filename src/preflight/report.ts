const checks = {
  ffmpeg: ["FFmpeg", "Install or repair FFmpeg and put it on PATH."],
  ffprobe: ["FFprobe", "Install or repair FFprobe and put it on PATH."],
  blender: ["Blender via Baku", "Run .agents/setup and check that ba can start Blender."],
  vistaEnvironment: [
    "Vista4D environment",
    "Point VISTA4D_ROOT and VISTA4D_PYTHON at the prepared CUDA environment.",
  ],
  vistaApproval: [
    "Vista4D permission",
    "Record permitted Vista4D use in .amp/in/preflight-approvals.json.",
  ],
  pi3xApproval: [
    "Pi3X permission",
    "Record permitted Pi3X use in .amp/in/preflight-approvals.json.",
  ],
  sam3Approval: [
    "SAM3 permission",
    "Confirm checkpoint access and record permitted SAM3 use in .amp/in/preflight-approvals.json.",
  ],
  h3Approval: [
    "MiniMax H3 permission",
    "Confirm the licence covers the intended use and outputs, then record it in .amp/in/preflight-approvals.json.",
  ],
  meridianAssets: [
    "Meridian frozen prompt",
    "Set MERIDIAN_ASSETS_DIR to the approved local assets directory used by the ComfyUI graph.",
  ],
  pi3xCheckpoint: ["Pi3X checkpoint", "Set PI3X_CHECKPOINT to the approved local checkpoint file."],
  sam3Checkpoint: ["SAM3 checkpoint", "Set SAM3_CHECKPOINT to the approved local checkpoint file."],
  generationNodes: [
    "Generation nodes and models",
    "Check COMFYUI_URL, the Meridian node installation and the approved local model files.",
  ],
  finishingNodes: ["Finishing nodes and model", "Check COMFYUI_URL and the local upscale setup."],
  generationMemory: [
    "Generation accelerator memory",
    "Use an approved local CUDA device with enough free memory, then measure the short run.",
  ],
  roundtrip: [
    "ComfyUI image roundtrip",
    "Clear this stage's other blockers, check the loopback instance, then rerun preflight without --stage or with this stage selected.",
  ],
} as const;

const stageChecks = {
  preview: ["ffmpeg", "ffprobe", "blender"],
  reconstruction: [
    "vistaApproval",
    "pi3xApproval",
    "sam3Approval",
    "vistaEnvironment",
    "pi3xCheckpoint",
    "sam3Checkpoint",
  ],
  generation: [
    "h3Approval",
    "generationNodes",
    "generationMemory",
    "meridianAssets",
    "ffmpeg",
    "roundtrip",
  ],
  finishing: ["ffmpeg", "ffprobe", "finishingNodes", "roundtrip"],
} as const;

type CheckId = keyof typeof checks;
type Outcome = true | string;
export type Facts = Partial<Record<Exclude<CheckId, "generationMemory">, Outcome>> & {
  freeCudaBytes?: number;
};
export type Frames = 73 | 243;

const minGib: Record<Frames, number> = { 73: 88, 243: 113 };

function check(id: CheckId, outcome?: Outcome) {
  const [label, nextAction] = checks[id];
  return outcome === true
    ? { id, label, status: "ready" as const }
    : { id, label, status: "blocked" as const, detail: outcome ?? "Not verified.", nextAction };
}

function stage(results: ReturnType<typeof check>[]) {
  return {
    status: results.every((result) => result.status === "ready") ? "ready" : "blocked",
    checks: results,
  } as const;
}

/** Evaluates readiness for one reference generation length without running any probes. */
export function readinessReport(facts: Facts, timestamp: string, frames: Frames = 73) {
  const min = minGib[frames];
  const bytes = facts.freeCudaBytes;
  const memory =
    bytes !== undefined && Number.isFinite(bytes) && bytes >= min * 1024 ** 3
      ? true
      : `Need ${min} GiB free on one CUDA device for ${frames} frames; ${bytes === undefined ? "no CUDA memory measured" : `${(bytes / 1024 ** 3).toFixed(2)} GiB measured`}.`;

  const outcomes: Partial<Record<CheckId, Outcome>> = {
    ...facts,
    generationMemory: memory,
  };
  const notRun = "Not run. This stage or the selected stage has unmet prerequisites.";
  const stageFor = (name: keyof typeof stageChecks) => {
    const ids: readonly CheckId[] = stageChecks[name];
    // The stages share one roundtrip, so a stage with another blocker must not show its result.
    const eligible = ids.every((id) => id === "roundtrip" || outcomes[id] === true);
    const roundtrip = (eligible && facts.roundtrip) || notRun;
    return stage(ids.map((id) => check(id, id === "roundtrip" ? roundtrip : outcomes[id])));
  };

  return {
    version: 1,
    timestamp,
    frames,
    stages: {
      preview: stageFor("preview"),
      reconstruction: stageFor("reconstruction"),
      generation: stageFor("generation"),
      finishing: stageFor("finishing"),
    },
  };
}
