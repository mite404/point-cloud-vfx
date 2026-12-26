import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import graph from "../../experiments/meridian/graph.json";
import { fixtureHarness } from "./harness.fixture.ts";

const root = join(import.meta.dir, "../..");
const stageByCase: Record<string, "generation" | "finishing"> = {
  "generation only": "generation",
  "finishing only": "finishing",
};
// These leave the other stage eligible, but selecting one with --stage must not probe for it.
const selectedByCase: Record<string, "generation" | "finishing"> = {
  "selected generation": "generation",
  "unlinked finishing socket": "finishing",
};
const unprobed = new Set(["generation and finishing", ...Object.keys(selectedByCase)]);
const skippedRoundtrip = {
  id: "roundtrip",
  status: "blocked",
  detail: expect.stringMatching(/not run/i),
  nextAction: expect.any(String),
};
const outputTypes: Record<string, string[]> = {
  UNETLoader: ["MODEL"],
  LoraLoaderModelOnly: ["MODEL"],
  MiniMaxH3SigmaShift: ["MODEL"],
  CLIPLoader: ["CLIP"],
  VAELoader: ["VAE"],
  LoadVideo: ["VIDEO"],
  GetVideoComponents: ["IMAGE"],
  MiniMaxH3ReferenceToVideo: ["CONDITIONING", "LATENT"],
  MeridianFrozenPrompt: ["CONDITIONING"],
  KSampler: ["LATENT"],
  VAEDecode: ["IMAGE"],
  CreateVideo: ["VIDEO"],
  SaveVideo: ["VIDEO"],
  LoadImage: ["IMAGE"],
  UpscaleModelLoader: ["UPSCALE_MODEL"],
  ImageUpscaleWithModel: ["IMAGE"],
  ImageScale: ["IMAGE"],
  ImageBatch: ["IMAGE"],
  ImageCrop: ["IMAGE"],
  EmptyImage: ["IMAGE"],
  ImageCompositeMasked: ["IMAGE"],
  SaveImage: ["IMAGE"],
};
const generationNodes: Record<string, { input: { required: Record<string, unknown[]> } }> =
  Object.fromEntries(
    Object.values(graph).map(({ class_type, inputs }) => [
      class_type,
      {
        input: {
          required: Object.fromEntries(
            Object.entries(inputs).map(([name, value]) => [
              name,
              [
                Array.isArray(value)
                  ? outputTypes[graph[value[0] as keyof typeof graph].class_type]?.[
                      value[1] as number
                    ]
                  : typeof value === "number"
                    ? "FLOAT"
                    : "STRING",
              ],
            ]),
          ),
        },
      },
    ]),
  );

test.each([
  "node",
  "memory",
  "approval",
  "generation model",
  "encoder menu",
  "missing loader input",
  "generation connection",
  "finishing connection",
  "incompatible connection",
  "upscale model",
  "missing lanczos",
  "missing batch node",
  "unlinked finishing socket",
  "none",
  "generation and finishing",
  "selected generation",
  "generation only",
  "finishing only",
  "missing embedding",
  "missing Pi3X",
  "missing SAM3",
  "broken import",
  "networking import",
] as const)(
  "preflight request gate with blocker: %s",
  async (blocked) => {
    const requests: string[] = [];
    const stage = stageByCase[blocked];
    const both = blocked === "generation and finishing";
    const upside = both || blocked === "upscale model" || blocked === "generation only";
    const nodes: typeof generationNodes = structuredClone(generationNodes);
    nodes.UNETLoader = {
      input: {
        required: {
          unet_name: [["minimax_h3_fl2va_bf16.safetensors"]],
          weight_dtype: [["default"]],
        },
      },
    };
    nodes.CLIPLoader = {
      input: {
        required: {
          clip_name: [["qwen3vl_32b_minimax_h3_bf16.safetensors"]],
          ...encoderType(blocked),
        },
      },
    };
    nodes.VAELoader = {
      input: {
        required: {
          vae_name: [
            ["minimax_h3_video_vae_fp16.safetensors", "minimax_h3_audio_vae_fp32.safetensors"],
          ],
        },
      },
    };
    const adapters = ["meridian_teacher_lora.safetensors", "meridian_turbo_lora.safetensors"];
    const adapterInventory = {
      input: {
        required: {
          model: ["MODEL"],
          strength_model: ["FLOAT"],
          lora_name: [
            "COMBO",
            { options: blocked === "generation model" ? adapters.slice(0, 1) : adapters },
          ],
        },
      },
    };
    const reference = nodes.MiniMaxH3ReferenceToVideo!.input.required;
    delete reference["ref_videos.ref_video_0"];
    delete reference["ref_videos.ref_video_1"];
    reference.ref_videos = [
      "COMFY_AUTOGROW_V3",
      {
        template: {
          input: { required: { ref_video: ["IMAGE"] } },
          prefix: "ref_video_",
          min: 0,
          max: 3,
        },
      },
    ];
    if (blocked === "node") delete nodes.MiniMaxH3ReferenceToVideo;
    nodes.LoadImage = { input: { required: { image: ["STRING"] } } };
    nodes.SaveImage = { input: { required: { images: ["IMAGE"], filename_prefix: ["STRING"] } } };
    nodes.ImageScale = {
      input: {
        required: {
          image: ["IMAGE"],
          width: ["INT"],
          height: ["INT"],
          upscale_method: [[blocked === "missing lanczos" ? "bicubic" : "lanczos"]],
          crop: [["center"]],
        },
      },
    };
    nodes.ImageUpscaleWithModel = {
      input: { required: { upscale_model: ["UPSCALE_MODEL"], image: ["IMAGE"] } },
    };
    addBatchNodes(nodes, blocked);
    breakConnection(nodes, blocked);
    const inventory = {
      input: {
        required: {
          model_name: ["COMBO", { options: upside ? [] : ["fixture.pth"] }],
        },
      },
    };
    const transport = transportFixture();
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const path = new URL(request.url).pathname;
        requests.push(`${request.method} ${path}`);
        switch (path) {
          case "/object_info":
            return Response.json(
              Object.fromEntries(
                Object.entries({
                  ...nodes,
                  LoraLoaderModelOnly: adapterInventory,
                  UpscaleModelLoader: inventory,
                }).map(([name, schema]) => [name, { ...schema, output: outputTypes[name] }]),
              ),
            );
          case "/system_stats":
            return Response.json({
              devices: [
                {
                  type: "cuda",
                  vram_free:
                    (both || blocked === "memory" || stage === "finishing" ? 87 : 120) * 1024 ** 3,
                },
              ],
            });
          default:
            return blocked === "none"
              ? new Response(null, { status: 404 })
              : transport(request, path);
        }
      },
    });

    await mkdir(join(root, ".amp/in"), { recursive: true });
    const cwd = await mkdtemp(join(root, ".amp/in/preflight-test-"));
    try {
      const report = await runFixture(cwd, blocked, server.url.href);
      expect(report).toMatchObject({
        version: 1,
        stages: { preview: { status: "ready" } },
      });
      expect(requests.sort()).toEqual(expectedRequests(blocked));
      if (stage) {
        const other = stage === "generation" ? "finishing" : "generation";
        expect(report).toMatchObject({
          stages: {
            [stage]: { status: "ready" },
            [other]: {
              status: "blocked",
              checks: expect.arrayContaining([expect.objectContaining(skippedRoundtrip)]),
            },
          },
        });
        return;
      }
      expectBlocker(report, blocked);
    } finally {
      await server.stop(true);
      await rm(cwd, { recursive: true, force: true });
    }
  },
  20_000,
);

function expectedRequests(blocked: string) {
  const reads = ["GET /object_info", "GET /system_stats"];
  if (unprobed.has(blocked)) return reads;
  if (blocked === "none") return [...reads, "POST /upload/image"];
  return [
    ...reads,
    "GET /history/fixture",
    "GET /view",
    "POST /prompt",
    "POST /upload/image",
  ].sort();
}

function encoderType(blocked: string): Record<string, unknown[]> {
  if (blocked === "missing loader input") return {};
  return { type: [[blocked === "encoder menu" ? "stable_diffusion" : "minimax"]] };
}

function addBatchNodes(nodes: typeof generationNodes, blocked: string) {
  const area = { width: ["INT"], height: ["INT"] };
  const offset = { x: ["INT"], y: ["INT"] };
  const pictures = { destination: ["IMAGE"], source: ["IMAGE"] };
  const inputs = {
    ImageBatch: { image1: ["IMAGE"], image2: ["IMAGE"] },
    ImageCrop: { image: ["IMAGE"], ...area, ...offset },
    EmptyImage: { ...area, batch_size: ["INT"], color: ["INT"] },
    ImageCompositeMasked: { ...pictures, ...offset, resize_source: ["BOOLEAN"] },
  };
  for (const [name, required] of Object.entries(inputs)) nodes[name] = { input: { required } };
  if (blocked === "missing batch node") delete nodes.ImageBatch;
}

function breakConnection(nodes: typeof generationNodes, blocked: string) {
  const upscale = nodes.ImageUpscaleWithModel!.input.required;
  if (blocked === "finishing connection") delete upscale.image;
  if (blocked === "incompatible connection") upscale.image = ["LATENT"];
  if (blocked === "unlinked finishing socket")
    nodes.ImageScale!.input.required.mask_image = ["IMAGE"];
  if (blocked === "generation connection")
    delete nodes.MeridianFrozenPrompt!.input.required.conditioning;
}

async function runFixture(cwd: string, blocked: string, url: string): Promise<unknown> {
  await fixtureHarness(cwd);
  const stage = stageByCase[blocked];
  const approval = { licenseBasis: "Fixture only", intendedUse: "Fixture only" };
  const approvals = {
    vista4d: approval,
    pi3x: approval,
    sam3: { ...approval, checkpointAccess: true },
    ...(!["approval", "selected generation"].includes(blocked) &&
      stage !== "finishing" && { "minimax-h3": approval }),
  };
  await Bun.write(join(cwd, ".amp/in/preflight-approvals.json"), JSON.stringify(approvals));
  const env = await assetFixture(cwd, blocked);
  const args = ["--json"];
  if (stage) args.push(`--stage=${stage}`);
  const selected = selectedByCase[blocked];
  if (selected) args.push(`--stage=${selected}`);
  if (blocked === "missing embedding") args.push("--frames=243");
  const subprocess = Bun.spawn([process.execPath, join(cwd, "scripts/preflight.ts"), ...args], {
    cwd,
    env: { ...process.env, ...env, COMFYUI_URL: url },
    stdout: "pipe",
    stderr: "inherit",
  });
  const stdout = await new Response(subprocess.stdout).text();
  expect(await subprocess.exited).toBe(0);
  return JSON.parse(stdout);
}

function expectBlocker(report: unknown, blocked: string) {
  const blockers: Record<string, [string, string, string?]> = {
    node: ["generation", "generationNodes", "MiniMaxH3ReferenceToVideo"],
    memory: ["generation", "generationMemory"],
    approval: ["generation", "h3Approval"],
    "generation model": ["generation", "generationNodes", "meridian_turbo_lora.safetensors"],
    "encoder menu": ["generation", "generationNodes", "CLIPLoader.type"],
    "missing loader input": ["generation", "generationNodes", "CLIPLoader.type"],
    "generation connection": ["generation", "generationNodes", "MeridianFrozenPrompt.conditioning"],
    "finishing connection": ["finishing", "finishingNodes", "ImageUpscaleWithModel.image"],
    "incompatible connection": ["finishing", "finishingNodes", "ImageUpscaleWithModel.image"],
    "upscale model": ["finishing", "finishingNodes"],
    "missing lanczos": ["finishing", "finishingNodes", "lanczos"],
    "missing batch node": ["finishing", "finishingNodes", "ImageBatch"],
    "unlinked finishing socket": ["finishing", "finishingNodes", "ImageScale.mask_image"],
    "missing embedding": ["generation", "meridianAssets", "fixed_embed_243.pt"],
    "missing Pi3X": ["reconstruction", "pi3xCheckpoint", "pi3x.safetensors"],
    "missing SAM3": ["reconstruction", "sam3Checkpoint", "sam3.pt"],
    "broken import": ["reconstruction", "vistaEnvironment"],
    "networking import": ["reconstruction", "vistaEnvironment"],
    none: ["finishing", "roundtrip", "HTTP 404"],
    "generation and finishing": ["finishing", "finishingNodes"],
    "selected generation": ["generation", "h3Approval"],
  };
  const [name, id, detail] = blockers[blocked]!;
  const failed = {
    id,
    status: "blocked",
    detail: detail ? expect.stringContaining(detail) : expect.any(String),
  };
  const transportCheck = blocked === "none" ? failed : skippedRoundtrip;
  expect(report).toMatchObject({
    stages: {
      [name]: {
        status: "blocked",
        checks: expect.arrayContaining([expect.objectContaining(failed)]),
      },
    },
  });
  const shared = blocked === "none" || unprobed.has(blocked);
  for (const stage of ["generation", "finishing"]) {
    const stopped = shared || stage === name;
    const check = stopped ? transportCheck : { id: "roundtrip", status: "ready" };
    expect(report).toMatchObject({
      stages: {
        [stage]: {
          status: stopped ? "blocked" : "ready",
          checks: expect.arrayContaining([expect.objectContaining(check)]),
        },
      },
    });
  }
}

async function assetFixture(cwd: string, blocked: string) {
  const env = {
    VISTA4D_ROOT: join(cwd, "vista4d"),
    VISTA4D_PYTHON: join(cwd, "fixture-python"),
    PI3X_CHECKPOINT: join(cwd, "pi3x.safetensors"),
    SAM3_CHECKPOINT: join(cwd, "sam3.pt"),
    MERIDIAN_ASSETS_DIR: join(cwd, "meridian"),
  };
  await Bun.write(join(env.VISTA4D_ROOT, "utils/recon_and_seg/recon_pi3.py"), "# fixture\n");
  await pythonFixture(env.VISTA4D_PYTHON, env.VISTA4D_ROOT, blocked);
  await Bun.write(join(env.MERIDIAN_ASSETS_DIR, "fixed_embed_73.pt"), "fixture");
  if (blocked !== "missing Pi3X") await Bun.write(env.PI3X_CHECKPOINT, "fixture");
  if (blocked !== "missing SAM3") await Bun.write(env.SAM3_CHECKPOINT, "fixture");
  return env;
}

async function pythonFixture(executable: string, checkout: string, blocked: string) {
  await Bun.write(
    executable,
    `#!/usr/bin/env python3
import sys
sys.path.insert(0, ${JSON.stringify(checkout)})
code = sys.argv[4]
sys.argv = ["-c", *sys.argv[5:]]
exec(code)
`,
  );
  await chmod(executable, 0o700);
  const fixtures = {
    "torch.py": "class cuda:\n    is_available = staticmethod(lambda: True)\n",
    "torchvision.py": "",
    "cv2.py": "",
    "numpy.py": "",
    "PIL.py": "",
    "OpenEXR.py": "",
    "pi3.py": "",
    "sam3.py": sam3Fixture[blocked] ?? "",
    "diffsynth.py": "",
    "utils/recon_and_seg/seg_sam3_official.py": "import sam3\n",
  };
  await Promise.all(
    Object.entries(fixtures).map(([path, source]) => Bun.write(join(checkout, path), source)),
  );
}

const sam3Fixture: Record<string, string> = {
  "broken import": "import missing_sam3_test_dependency\n",
  "networking import": "import socket\nsocket.getaddrinfo('localhost', 0)\n",
};

function transportFixture() {
  let image: File;
  return async (request: Request, path: string) => {
    switch (path) {
      case "/upload/image": {
        const file = (await request.formData()).get("image");
        if (!(file instanceof File)) return new Response(null, { status: 400 });
        image = file;
        return Response.json({ name: image.name, type: "input", subfolder: "" });
      }
      case "/prompt":
        return Response.json({ prompt_id: "fixture", number: 0, node_errors: {} });
      case "/history/fixture": {
        const filename = `${basename(image.name, ".png")}_00001_.png`;
        return Response.json({
          fixture: {
            status: { status_str: "success", completed: true },
            outputs: { "2": { images: [{ filename, type: "output", subfolder: "" }] } },
          },
        });
      }
      case "/view":
        return new Response(image);
      default:
        return new Response(null, { status: 404 });
    }
  };
}
