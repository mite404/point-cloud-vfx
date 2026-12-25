import { expect, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { probeCommand } from "../subprocess.ts";
import { runShotCommand } from "./cli.ts";

const repo = join(import.meta.dir, "../..");
const scratch = join(repo, ".amp/in");
const take = "Original take, including audio";

function start(dir: string, args: string[], env?: NodeJS.ProcessEnv, direct = false) {
  const entry = direct ? ["src/shot/cli.ts"] : ["run", "shot"];
  const child = Bun.spawn([process.execPath, ...entry, args[0]!, dir, ...args.slice(1)], {
    cwd: repo,
    env: { ...process.env, SHOT_FIXTURE_DELAY: "", ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    child,
    result: Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]),
  };
}

async function shot(dir: string, ...args: string[]) {
  const [code, stdout, stderr] = await start(dir, args).result;
  if (code !== 0) throw new Error(stderr);
  return JSON.parse(stdout);
}

async function refused(dir: string, args: string[], message: RegExp) {
  const [code, , stderr] = await start(dir, args).result;
  expect(code).not.toBe(0);
  expect(stderr.split("\n").find((line) => line.startsWith("shot: "))).toMatch(message);
}

async function withShot(run: (dir: string) => Promise<void>) {
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(join(scratch, "shot-test-"));
  try {
    await writeFile(join(dir, "take.mov"), take);
    await Bun.write(join(dir, "shot.json"), JSON.stringify({ version: 1, source: "take.mov" }));
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function captureFixture(dir: string, mode: string) {
  const source = `${mode}.mkv`;
  await probeCommand(
    ["uv", "run", "python", join(repo, "src/capture/render_fixture.py"), join(dir, source), mode],
    30_000,
  );
  return source;
}

test(
  "a detected cut blocks the shot runner until the source changes",
  () =>
    withShot(async (dir) => {
      const source = await captureFixture(dir, "cut");
      const path = join(dir, "shot.json");
      await Bun.write(path, JSON.stringify({ version: 1, source }));
      const { stages } = await shot(dir, "run", "assess");
      expect((await Bun.file(join(dir, stages.assess.output)).json()).verdict).toBe(
        "new-trim-required",
      );

      const cut = /cut.*frames 22.*23.*new trim/i;
      await refused(dir, ["run", "solve"], cut);
      await refused(dir, ["run", "prepare"], cut);
      expect((await shot(dir, "status")).stages).toMatchObject({
        prepare: { state: "pending" },
        solve: { state: "pending" },
      });

      const manifest = await Bun.file(path).json();
      manifest.assessmentOverrides = [{ finding: "parallax", who: "Artist", why: "Reviewed" }];
      await Bun.write(path, JSON.stringify(manifest));
      await refused(dir, ["resume", "solve"], cut);

      manifest.source = await captureFixture(dir, "arc");
      delete manifest.sourceHash;
      await Bun.write(path, JSON.stringify(manifest));
      expect((await shot(dir, "run", "solve")).stages.solve.state).toBe("verified");
      const clean = await shot(dir, "run", "assess");
      expect((await Bun.file(join(dir, clean.stages.assess.output)).json()).verdict).toBe(
        "candidate",
      );
      expect((await shot(dir, "run", "solve")).stages.solve.state).toBe("verified");
    }),
  60_000,
);

async function withAssessedCut(run: (dir: string, assessment: string) => Promise<void>) {
  await withShot(async (dir) => {
    const source = await captureFixture(dir, "cut");
    await Bun.write(join(dir, "shot.json"), JSON.stringify({ version: 1, source }));
    const { stages } = await shot(dir, "run", "assess");
    await run(dir, stages.assess.output);
  });
}

test(
  "a same-source trim can clear the cut only if it excludes the transition",
  () =>
    withAssessedCut(async (dir) => {
      const path = join(dir, "shot.json");
      const manifest = await Bun.file(path).json();
      await Bun.write(
        path,
        JSON.stringify({ ...manifest, conform: { startSeconds: 0, frameCount: 3 } }),
      );
      expect((await shot(dir, "run", "prepare")).stages.prepare.state).toBe("verified");

      await Bun.write(
        path,
        JSON.stringify({ ...manifest, conform: { startSeconds: "11/12", frameCount: 3 } }),
      );
      await refused(dir, ["run", "prepare"], /cut.*frames 22.*23.*new trim/i);

      const blocked = await Bun.file(path).json();
      await Bun.write(
        path,
        JSON.stringify({ ...blocked, conform: { startSeconds: "1/1", frameCount: 3 } }),
      );
      expect((await shot(dir, "resume")).stages.prepare.state).toBe("verified");
    }),
  60_000,
);

test(
  "status and plain resume keep the blocked solve target",
  () =>
    withAssessedCut(async (dir) => {
      const reason = /cut.*frames 22.*23.*new trim.*resume/i;
      await refused(dir, ["run", "solve"], /cut.*frames 22.*23.*new trim/i);
      expect((await shot(dir, "status")).run).toMatchObject({
        state: "blocked",
        target: "solve",
        reason: expect.stringMatching(reason),
      });
      await refused(dir, ["resume"], reason);
    }),
  60_000,
);

test(
  "a missing assessment sheet requires reassessment on the same source",
  () =>
    withAssessedCut(async (dir, assessment) => {
      await rm(join(dir, assessment, "../contact-sheet.jpg"));
      await refused(dir, ["run", "solve"], /assessment evidence.*run assess/i);
      expect((await shot(dir, "status")).stages.solve.state).toBe("pending");
      await shot(dir, "run", "assess");
      await refused(dir, ["run", "solve"], /cut.*frames 22.*23/i);
    }),
  60_000,
);

test(
  "a cut report from an older assessment version still blocks until assess runs again",
  () =>
    withAssessedCut(async (dir) => {
      const path = join(dir, "shot.json");
      const manifest = await Bun.file(path).json();
      // Raising the assessment version changes the hash of every saved report.
      manifest.verified.assess.inputHash = "0".repeat(64);
      await Bun.write(path, JSON.stringify(manifest));
      await refused(dir, ["run", "prepare"], /out of date.*run assess/i);
      expect((await shot(dir, "status")).stages).toMatchObject({
        assess: { state: "stale" },
        prepare: { state: "pending" },
      });
      await shot(dir, "run", "assess");
      await refused(dir, ["run", "prepare"], /cut.*frames 22.*23.*new trim/i);
    }),
  60_000,
);

test(
  "plain resume selects solve after an out-of-bounds trim is corrected",
  () =>
    withAssessedCut(async (dir) => {
      const path = join(dir, "shot.json");
      const manifest = await Bun.file(path).json();
      manifest.conform = { startSeconds: 0, frameCount: 200 };
      await Bun.write(path, JSON.stringify(manifest));
      await refused(dir, ["run", "solve"], /trim extends beyond/i);
      expect((await shot(dir, "status")).run).toMatchObject({
        state: "failed",
        target: "solve",
        reason: expect.stringMatching(/trim extends beyond.*resume/i),
      });

      const failed = await Bun.file(path).json();
      failed.conform.frameCount = 3;
      await Bun.write(path, JSON.stringify(failed));
      const [code, , stderr] = await start(dir, ["resume"], {
        VISTA4D_ROOT: "",
        VISTA4D_PYTHON: "",
        PI3X_CHECKPOINT: "",
      }).result;
      expect(code).not.toBe(0);
      expect(stderr).toMatch(/Vista4D checkout and Python are not configured/);
      const status = await shot(dir, "status");
      expect(status.stages.prepare.state).toBe("verified");
      expect(status.run).toMatchObject({ target: "solve", stage: "solve", state: "blocked" });
    }),
  60_000,
);

test(
  "a verified legacy assessment blocks a cut without either source hash field",
  () =>
    withAssessedCut(async (dir) => {
      const path = join(dir, "shot.json");
      const manifest = await Bun.file(path).json();
      delete manifest.sourceHash;
      delete manifest.verified.assess.sourceHash;
      await Bun.write(path, JSON.stringify(manifest));
      expect((await shot(dir, "status")).stages.assess.state).toBe("verified");
      await refused(dir, ["run", "solve"], /cut.*frames 22.*23.*new trim/i);
      expect((await shot(dir, "status")).stages.prepare.state).toBe("pending");
    }),
  60_000,
);

async function approve(dir: string, ceilingCents: number) {
  const { stages } = await shot(dir, "plan", "generation");
  const path = join(dir, "shot.json");
  const manifest = await Bun.file(path).json();
  manifest.approval = { inputHash: stages.generation.inputHash, ceilingCents };
  await Bun.write(path, JSON.stringify(manifest));
}

test("repair refuses shots without registered native frames and never queues generation", () =>
  withShot(async (dir) => {
    await refused(dir, ["run", "repair"], /repair requires/i);
    const { stages, attempts } = await shot(dir, "status");
    expect(stages.generation.state).toBe("pending");
    expect(attempts).toEqual([]);
  }));

async function waitForStage(dir: string, stage: string) {
  for (let check = 0; check < 25; check++) {
    const { run } = await shot(dir, "status");
    if (run?.state === "running" && run.stage === stage) return;
    await Bun.sleep(20);
  }
  throw new Error(`Never observed ${stage} running`);
}

async function waitFor<T>(read: () => Promise<T | undefined>, description: string) {
  for (let check = 0; check < 100; check++) {
    const value = await read();
    if (value !== undefined) return value;
    await Bun.sleep(10);
  }
  throw new Error(`Never observed ${description}`);
}

async function localShot(dir: string, url: string | undefined, command: string, stage?: string) {
  const [code, stdout, stderr] = await start(dir, stage ? [command, stage] : [command], {
    COMFYUI_URL: url,
  }).result;
  if (code !== 0) throw new Error(stderr);
  return JSON.parse(stdout);
}

async function standIn(dir: string, color = "red", frames = 2, rate = 24) {
  const path = join(dir, "shot.json");
  const manifest = await Bun.file(path).json();
  manifest.standIn = { guide: "guide.mp4", width: 32, height: 20, frameCount: 2 };
  await Bun.write(path, JSON.stringify(manifest));
  await standInClip(dir, color, frames, rate);
}

async function standInClip(dir: string, color: string, frames: number, rate = 24) {
  await probeCommand(
    [
      "ffmpeg",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      `color=${color}:s=16x16:r=${rate},drawbox=x=4:y=4:w=8:h=8:color=white:t=fill`,
      "-frames:v",
      String(frames),
      "-threads",
      "1",
      join(dir, "guide.mp4"),
    ],
    5000,
  );
}

async function approveStandIn(dir: string, url: string) {
  const { stages } = await localShot(dir, url, "plan", "generation");
  const path = join(dir, "shot.json");
  const manifest = await Bun.file(path).json();
  manifest.approval = { inputHash: stages.generation.inputHash, ceilingCents: 0 };
  await Bun.write(path, JSON.stringify(manifest));
  return stages.generation;
}

const coreInfo = {
  LoadVideo: { input: { required: { file: ["COMBO"] } }, output: ["VIDEO"] },
  GetVideoComponents: { input: { required: { video: ["VIDEO"] } }, output: ["IMAGE"] },
  ImageScale: {
    input: {
      required: {
        image: ["IMAGE"],
        width: ["INT"],
        height: ["INT"],
        upscale_method: [["bilinear"]],
        crop: [["disabled"]],
      },
    },
    output: ["IMAGE"],
  },
  SaveImage: { input: { required: { images: ["IMAGE"], filename_prefix: ["STRING"] } } },
  ImagePadForOutpaint: {
    input: {
      required: {
        image: ["IMAGE"],
        left: ["INT"],
        right: ["INT"],
        top: ["INT"],
        bottom: ["INT"],
        feathering: ["INT"],
      },
    },
    output: ["IMAGE", "MASK"],
  },
};

function droppedReply() {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(stream) {
        stream.enqueue(Uint8Array.of(123));
        setTimeout(() => stream.error("simulated ComfyUI disconnect"), 20);
      },
    }),
  );
}

test.each([
  "disconnect",
  "no reply",
  "rejected",
  "out of memory",
  "missing frame",
  "corrupt PNG",
  "reversed",
  "foreign history",
  "cancel",
  "cancel offline",
  "cancel view",
  "cancel failed",
])(
  "ComfyUI %s preserves the exact attempt and never publishes bad frames",
  (scenario) =>
    withShot(async (dir) => {
      await standIn(dir);
      const promptId = crypto.randomUUID();
      let submissions = 0;
      let views = 0;
      let cancelled = false;
      let disconnected = false;
      const runs = scenario === "cancel offline" || scenario === "cancel failed";
      const cancels = scenario === "cancel" || runs;
      let prompt: { client_id: string; prompt: Record<string, { inputs: Record<string, string> }> };
      const png = await probeCommand(
        [
          "ffmpeg",
          "-v",
          "error",
          "-f",
          "lavfi",
          "-i",
          "color=red:s=32x20",
          "-frames:v",
          "1",
          "-threads",
          "1",
          "-c:v",
          "png",
          "-f",
          "image2pipe",
          "pipe:1",
        ],
        5000,
      );
      const identity = () => [
        0,
        promptId,
        prompt.prompt,
        { client_id: scenario === "foreign history" ? "other job" : prompt.client_id },
      ];
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        routes: {
          "/object_info": () => Response.json(coreInfo),
          "/upload/image": async (request) => {
            const clip = (await request.formData()).get("image");
            if (!(clip instanceof File) || !clip.size) return new Response(null, { status: 400 });
            return Response.json({ name: clip.name, subfolder: "", type: "input" });
          },
          "/prompt": async (request) => {
            submissions++;
            prompt = await request.json();
            if (scenario === "rejected")
              return Response.json(
                { error: { message: "bad node" }, node_errors: {} },
                { status: 400 },
              );
            if (scenario === "no reply") return droppedReply();
            return Response.json({ prompt_id: promptId, node_errors: {} });
          },
          "/queue": {
            POST: async (request) => {
              cancelled =
                JSON.stringify(await request.json()) === JSON.stringify({ delete: [promptId] });
              return new Response();
            },
            GET: () =>
              Response.json({
                queue_pending: scenario === "cancel" && !cancelled ? [identity()] : [],
                queue_running: runs && !cancelled ? [identity()] : [],
              }),
          },
          "/system_stats": () => Response.json({ system: { comfyui_version: "0.50.0" } }),
          "/interrupt": {
            POST: async (request) => {
              cancelled =
                JSON.stringify(await request.json()) === JSON.stringify({ prompt_id: promptId });
              return new Response();
            },
          },
          [`/history/${promptId}`]: () => {
            if (scenario === "disconnect" && !disconnected) {
              disconnected = true;
              return droppedReply();
            }
            if (scenario === "cancel") return Response.json({});
            if (scenario === "cancel offline")
              return Response.json({
                [promptId]: {
                  prompt: identity(),
                  status: {
                    status_str: "error",
                    completed: false,
                    messages: [["execution_interrupted", { node_id: "3" }]],
                  },
                  outputs: {},
                },
              });
            const [node, save] = Object.entries(prompt.prompt).find(
              ([, n]) => n.inputs.filename_prefix,
            )!;
            const images = [1, 2].map((index) => ({
              filename: `${save.inputs.filename_prefix}_0000${index}_.png`,
              subfolder: "",
              type: "output",
            }));
            return Response.json({
              [promptId]: {
                prompt: identity(),
                status:
                  scenario === "out of memory" || scenario === "cancel failed"
                    ? {
                        status_str: "error",
                        completed: false,
                        messages: [["execution_error", { exception_message: "out of memory" }]],
                      }
                    : { status_str: "success", completed: true },
                outputs: {
                  [node]: {
                    images:
                      scenario === "missing frame"
                        ? images.slice(0, 1)
                        : scenario === "reversed"
                          ? images.reverse()
                          : images,
                  },
                },
              },
            });
          },
          "/view": async () => {
            views++;
            if (scenario === "cancel view" && views === 1)
              await localShot(dir, server.url.origin, "cancel");
            return new Response(
              scenario === "corrupt PNG" && submissions === 1 ? png.slice(0, -24) : png,
            );
          },
        },
        fetch: () => new Response(null, { status: 404 }),
      });
      const url = server.url.origin;
      async function repairInvalidOutput() {
        await expect(localShot(dir, url, "resume")).rejects.toThrow(/correct.*approve/i);
        expect(submissions).toBe(1);
        const file = join(dir, "shot.json");
        const manifest = await Bun.file(file).json();
        manifest.standIn.frameCount = 1;
        await Bun.write(file, JSON.stringify(manifest));
        await rm(join(dir, "guide.mp4"));
        await standInClip(dir, "red", 1);
        await approveStandIn(dir, url);
        expect((await localShot(dir, url, "resume")).stages.generation.state).toBe("verified");
        expect(submissions).toBe(2);
      }
      async function checkFailureEvidence(id: string) {
        const path = join(dir, ".shot", `generation-failure-${id}.json`);
        const original = await readFile(path, "utf8");
        const badPng = png.slice(0, -24);
        expect((await stat(path)).mode & 0o777).toBe(0o600);
        expect(JSON.parse(original)).toMatchObject({
          attemptId: id,
          promptId,
          reason: "ComfyUI returned corrupt PNG frames.",
          downloaded: 2,
          frames: [1, 2].map((index) => ({
            index,
            bytes: badPng.length,
            sha256: Bun.CryptoHasher.hash("sha256", badPng, "hex"),
          })),
        });
        await expect(localShot(dir, url, "resume")).rejects.toThrow(/correct.*approve/i);
        expect(views).toBe(2);
        expect(await readFile(path, "utf8")).toBe(original);
        // A crash after saving the evidence leaves the attempt recorded as completed.
        const file = join(dir, "shot.json");
        const crashed = await Bun.file(file).json();
        crashed.attempts[0].state = "completed";
        await Bun.write(file, JSON.stringify(crashed));
        await expect(localShot(dir, url, "resume")).rejects.toThrow(/correct.*approve/i);
        expect(views).toBe(2);
        expect((await localShot(dir, url, "status")).attempts[0].state).toBe("invalid-output");
        expect(await readFile(path, "utf8")).toBe(original);
        await rm(join(dir, "guide.mp4"));
        await standIn(dir, "blue");
        await approveStandIn(dir, url);
        expect((await localShot(dir, url, "run", "generation")).stages.generation.state).toBe(
          "verified",
        );
        expect(await readFile(path, "utf8")).toBe(original);
        expect(
          (await readdir(join(dir, ".shot"))).filter((name) => name.startsWith("tmp-")),
        ).toEqual([]);
      }
      async function checkRecovery({ id, failureReason }: { id: string; failureReason?: string }) {
        expect(views).toBe(scenario === "corrupt PNG" ? 2 : 0);
        if (scenario === "disconnect") {
          await localShot(dir, url, "resume");
          expect(views).toBe(2);
          expect((await localShot(dir, url, "status")).stages.generation.state).toBe("verified");
          const nodes = Object.keys(prompt.prompt);
          expect(nodes.every((node) => /^\d+$/.test(node))).toBe(true);
        }
        if (scenario === "no reply")
          await expect(localShot(dir, url, "resume")).rejects.toThrow(/operator decision/i);
        if (scenario === "out of memory") expect(failureReason).toMatch(/out of memory/i);
        expect(submissions).toBe(1);
        if (scenario === "missing frame") await repairInvalidOutput();
        if (scenario === "corrupt PNG") await checkFailureEvidence(id);
      }
      async function cancelProviderJob() {
        const running = start(dir, ["run", "generation"], { COMFYUI_URL: url }, true);
        try {
          const progress = scenario === "cancel" ? "queued" : "running";
          await waitFor(async () => {
            const status = await localShot(dir, url, "status");
            return status.attempts[0]?.progress === progress ? true : undefined;
          }, "active ComfyUI job");
          if (scenario === "cancel offline") {
            running.child.kill("SIGKILL");
            await running.result;
            const { run } = await localShot(dir, url, "status");
            expect(run.state).toBe("interrupted");
            const { target } = await localShot(dir, url, "resume", "solve");
            expect(target).toBe("solve");
            expect((await localShot(dir, url, "status")).run.state).toBe("interrupted");
          }
          await rename(join(dir, "take.mov"), join(dir, "offline.mov"));
          await localShot(dir, "http://127.0.0.1:1", "cancel");
          if (scenario !== "cancel offline")
            expect((await running.result)[2]).toMatch(
              scenario === "cancel" ? /cancelled/i : /out of memory/i,
            );
          expect(cancelled).toBe(true);
        } finally {
          running.child.kill();
          await running.result;
        }
      }
      try {
        const plan = await approveStandIn(dir, url);
        expect(plan.dryRun).toMatchObject({
          label: "stand-in",
          address: url,
          costCents: 0,
          inputs: [{ path: "guide.mp4", sha256: expect.stringMatching(/^[a-f0-9]{64}$/) }],
          output: { width: 32, height: 20, frameCount: 2 },
          graph: expect.any(Object),
        });
        if (scenario === "cancel view") {
          await expect(localShot(dir, url, "run", "generation")).rejects.toThrow(/cancelled/i);
          expect((await localShot(dir, url, "status")).stages.generation.state).toBe("pending");
          expect((await localShot(dir, url, "resume")).stages.generation.state).toBe("verified");
          expect(submissions).toBe(1);
          return;
        }
        if (cancels) {
          await cancelProviderJob();
        } else {
          const reasons = {
            disconnect: /provider status|disconnect/i,
            "no reply": /operator decision/i,
            rejected: /bad node/i,
            "out of memory": /out of memory/i,
            "missing frame": /frame count/i,
            "corrupt PNG": /corrupt.*PNG/i,
            reversed: /frame order/i,
            "foreign history": /identity/i,
          };
          await expect(localShot(dir, url, "run", "generation")).rejects.toThrow(reasons[scenario]);
        }
        const status = await localShot(dir, url, "status");
        expect(status.stages.generation.state).toBe("pending");
        expect(status.attempts).toMatchObject([
          { costCents: 0, ...(["rejected", "no reply"].includes(scenario) ? {} : { promptId }) },
        ]);
        if (cancels)
          expect(status.attempts[0].state).toBe(
            scenario === "cancel failed" ? "failed" : "cancelled",
          );
        if (["missing frame", "corrupt PNG"].includes(scenario))
          expect(status.attempts[0].state).toBe("invalid-output");
        await checkRecovery(status.attempts[0]);
      } finally {
        await server.stop(true);
      }
    }),
  15000,
);

test.each([
  [30, 24, /guide clip has more than 2 frames/i],
  [2, 25, /guide clip must play at 24 fps/i],
])("a guide of %i frames at %i fps is refused before upload", (frames, rate, reason) =>
  withShot(async (dir) => {
    await standIn(dir, "red", frames, rate);
    const requests: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      routes: { "/object_info": () => Response.json(coreInfo) },
      fetch(request) {
        requests.push(request.url);
        return new Response(null, { status: 404 });
      },
    });
    try {
      const url = server.url.origin;
      await approveStandIn(dir, url);
      await expect(localShot(dir, url, "run", "generation")).rejects.toThrow(reason);
      expect(requests).toEqual([]);
    } finally {
      await server.stop(true);
    }
  }),
);

test(
  "stand-in requires a new approval when its graph, guide, address or ceiling changes",
  () =>
    withShot(async (dir) => {
      const url = "http://127.0.0.1:1";
      const path = join(dir, "shot.json");
      await standIn(dir);
      await approveStandIn(dir, url);
      await expect(localShot(dir, "http://127.0.0.1:2", "run", "generation")).rejects.toThrow(
        /stale approval/i,
      );
      const manifest = await Bun.file(path).json();
      for (const changed of [
        { ...manifest, standIn: { ...manifest.standIn, width: 34 } },
        { ...manifest, approval: { ...manifest.approval, ceilingCents: 1 } },
      ]) {
        await Bun.write(path, JSON.stringify(changed));
        await expect(localShot(dir, url, "run", "generation")).rejects.toThrow(/stale approval/i);
      }
      await Bun.write(path, JSON.stringify(manifest));
      await rm(join(dir, "guide.mp4"));
      await standInClip(dir, "blue", 2);
      await expect(localShot(dir, url, "run", "generation")).rejects.toThrow(/stale approval/i);
      expect((await localShot(dir, url, "status")).attempts).toEqual([]);
    }),
  10000,
);

async function approveExternalFrames(dir: string, plateInputHash: string) {
  const config = Bun.file(join(dir, "shot.json"));
  const manifest = await config.json();
  manifest.finishNotes = {
    standIns: ["Synthetic external frames"],
    generatedRegions: [],
    aiAssistance: [],
    plateInputHash,
  };
  await Bun.write(config, JSON.stringify(manifest));
}

async function upscaleFixture(
  dir: string,
  width: number,
  height: number,
  count: number,
  pair = false,
) {
  const plate = join(dir, "take.mov");
  await rm(plate);
  await probeCommand(
    [
      "ffmpeg",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      `color=black:s=${width}x${height}:r=24`,
      "-frames:v",
      String(count),
      "-threads",
      "1",
      plate,
    ],
    10_000,
  );
  await mkdir(join(dir, "approved"));
  const factor = width === 5120 ? 80 : pair ? 30 : 2;
  const content = {
    width: width / factor,
    height: height / factor,
    x: 0,
    y: pair ? 4 : 0,
  };
  const canvas = { width: content.width, height: content.height + 2 * content.y };
  if (pair) {
    await Bun.write(
      join(dir, "pair.json"),
      JSON.stringify({
        stage: "pair",
        plate: { width, height },
        inputFrameCount: count,
        frameCount: count + 1,
        target: { ...canvas, content },
      }),
    );
  }
  const circle = "255*lte(hypot(X-W/2,Y-H/2),12)";
  const picture = pair
    ? `geq=r='if(between(Y,4,H-5),${circle},180)':g='${circle}':b='${circle}',format=rgb24`
    : "geq=r='3*N':g='3*N':b='3*N',format=rgb24,drawtext=text='%{n}':fontsize=10:fontcolor=white:x=2:y=2";
  await probeCommand(
    [
      "ffmpeg",
      "-v",
      "error",
      "-filter_threads",
      "1",
      "-f",
      "lavfi",
      "-i",
      `nullsrc=s=${canvas.width}x${canvas.height}:r=24,format=rgb24,${picture}`,
      "-frames:v",
      String(count + Number(pair)),
      "-threads",
      "1",
      "-start_number",
      "0",
      join(dir, "approved/%05d.png"),
    ],
    15_000,
  );
  const path = join(dir, "shot.json");
  const manifest = await Bun.file(path).json();
  manifest.upscale = { frames: "approved", ...(pair ? { pairRecord: "pair.json" } : {}) };
  await Bun.write(path, JSON.stringify(manifest));
}

test("finish refuses to promote an unconformed shot", () =>
  withShot(async (dir) => {
    await refused(dir, ["run", "finish"], /finish requires.*conform/i);
  }));

test.skipIf(!Bun.env.COMFYUI_URL)(
  "finish records an upscale rejection and regrades external frames without the recorded port",
  () =>
    withShot(async (dir) => {
      await upscaleFixture(dir, 96, 64, 3);
      const config = Bun.file(join(dir, "shot.json"));
      await Bun.write(
        config,
        JSON.stringify({
          ...(await config.json()),
          conform: { startSeconds: 0, frameCount: 3 },
        }),
      );
      const reason = "fixture rejected the first upscale prompt";
      let reject = true;
      using server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(request) {
          const { pathname, search } = new URL(request.url);
          if (reject && request.method === "POST" && pathname === "/prompt") {
            reject = false;
            return Response.json({ error: { message: reason } }, { status: 400 });
          }
          return fetch(new URL(pathname + search, Bun.env.COMFYUI_URL), {
            method: request.method,
            headers: request.headers,
            body: request.body,
          });
        },
      });
      const url = server.url.origin;
      const { stages } = await localShot(dir, url, "run", "prepare");
      await approveExternalFrames(dir, stages.prepare.inputHash);
      await expect(localShot(dir, url, "run", "upscale")).rejects.toThrow(reason);
      const {
        attempts: [failed],
      } = await localShot(dir, url, "status");
      expect(failed.state).toBe("failed");
      const grade = join(dir, "grade.json");
      await Bun.write(grade, "{}");
      const finished = await localShot(dir, url, "run", "finish");
      expect(finished.delivery).toBe("preview");
      const record = await Bun.file(join(dir, finished.stages.finish.output)).json();
      expect.soft(record.rejectedAttempts).toEqual([
        {
          stage: "upscale",
          attemptId: failed.id,
          state: "failed",
          reason: expect.stringContaining(reason),
        },
      ]);
      const accepted = await localShot(dir, url, "status");
      await server.stop();
      await Bun.write(grade, '{"brightness":0.1}');
      const regraded = await localShot(dir, undefined, "run", "finish");
      expect(regraded.delivery).toBe("preview");
      expect(regraded.stages.finish.output).not.toBe(finished.stages.finish.output);
      expect(regraded.stages.upscale.output).toBe(finished.stages.upscale.output);
      expect((await localShot(dir, undefined, "status")).attempts).toEqual(accepted.attempts);
    }),
  90_000,
);

function checkEditAudio(sound: Buffer, hasAudio: boolean) {
  if (!hasAudio) {
    expect(sound.every((byte) => byte === 0)).toBeTrue();
    return;
  }
  let peak = 0;
  for (let i = 2; i < sound.length; i += 2)
    if (Math.abs(sound.readInt16LE(i)) > Math.abs(sound.readInt16LE(peak))) peak = i;
  expect(sound.readInt16LE(peak)).toBeGreaterThan(1000);
  expect(Math.abs(peak / 2 - 4000)).toBeLessThan(2000);
}

const editPixels = (movie: string) =>
  probeCommand(
    [
      "ffmpeg",
      "-v",
      "error",
      "-threads",
      "1",
      "-i",
      movie,
      "-vf",
      "scale=in_color_matrix=bt709:in_range=tv",
      "-pix_fmt",
      "rgb24",
      "-threads",
      "1",
      "-f",
      "rawvideo",
      "-",
    ],
    10_000,
  );

test.skipIf(!Bun.env.COMFYUI_URL).each([
  [96, 64],
  [64, 96],
  [64, 64],
])(
  "finish decodes an edit master for a %i x %i plate and reuses upstream on resume",
  (width, height) =>
    withShot(async (dir) => {
      const url = Bun.env.COMFYUI_URL!;
      const crop = { x: 6, y: 2, width: width - 8, height: height - 8 };
      await mkdir(join(dir, "approved"));
      await Bun.write(
        join(dir, "pair.json"),
        JSON.stringify({
          stage: "pair",
          plate: { width: crop.width, height: crop.height },
          inputFrameCount: 5,
          frameCount: 6,
          target: {
            width: crop.width,
            height,
            content: { x: 0, y: 4, width: crop.width, height: crop.height },
          },
        }),
      );
      const ramp = (value: number) => `'if(lt(X,W/2),32+32*N,${value})'`;
      await probeCommand(
        [
          "ffmpeg",
          "-v",
          "error",
          "-filter_threads",
          "1",
          "-f",
          "lavfi",
          "-i",
          `nullsrc=s=${crop.width}x${height}:r=24,format=rgb24,geq=r=${ramp(200)}:g=${ramp(96)}:b=${ramp(48)},format=rgb24,drawtext=text='%{n}':fontsize=10:fontcolor=white:x=4:y=8,drawbox=x=11:y=4:w=3:h=ih-8:color=white:t=fill`,
          "-frames:v",
          "6",
          "-threads",
          "1",
          "-start_number",
          "0",
          join(dir, "approved/%05d.png"),
        ],
        10_000,
      );
      const hasAudio = width > height;
      const source = join(dir, "take.mov");
      await probeCommand(
        [
          "ffmpeg",
          "-v",
          "error",
          "-y",
          "-f",
          "lavfi",
          "-i",
          `color=white:s=${width}x${height}:r=24:d=1`,
          ...(hasAudio
            ? [
                "-f",
                "lavfi",
                "-i",
                "aevalsrc=if(between(n\\,7999\\,8005)\\,0.8\\,0):s=48000:d=1",
                "-c:a",
                "pcm_s16le",
              ]
            : []),
          "-threads",
          "1",
          source,
        ],
        10_000,
      );
      const manifest = Bun.file(join(dir, "shot.json"));
      await Bun.write(
        manifest,
        JSON.stringify({
          ...(await manifest.json()),
          upscale: { frames: "approved", pairRecord: "pair.json" },
          conform: {
            startSeconds: "1/12",
            frameCount: 5,
            crop,
            lens: { fx: 40, fy: 55, cx: width / 2, cy: height / 2, distortion: [0.3, 0, 0, 0, 0] },
          },
        }),
      );
      const { stages } = await localShot(dir, url, "run", "prepare");
      await approveExternalFrames(dir, stages.prepare.inputHash);
      const original = await localShot(dir, url, "run", "upscale");
      const grade = join(dir, "grade.json");
      await Bun.write(grade, "{}");
      const authored = await manifest.json();
      const { finishNotes, ...undeclared } = authored;
      await Bun.write(manifest, JSON.stringify(undeclared));
      const missingNotes = start(dir, ["run", "finish"], { COMFYUI_URL: url });
      const [missingExit, , missingError] = await missingNotes.result;
      await Bun.write(manifest, JSON.stringify({ ...(await manifest.json()), finishNotes }));
      const result = await localShot(dir, url, "run", "finish");
      const record = join(dir, result.stages.finish.output);
      expect(result.delivery).toBe("preview");
      expect(await Bun.file(record).json()).toMatchObject({
        status: "preview",
        frameCount: 5,
        standIns: ["Synthetic external frames"],
      });
      for (const [file, codec, profile] of [
        ["preview-master.mov", "prores", "HQ"],
        ["preview-review.mp4", "h264", "High"],
      ]) {
        const movie = join(record, "..", file!);
        const info = JSON.parse(
          new TextDecoder().decode(
            await probeCommand(
              [
                "ffprobe",
                "-v",
                "error",
                "-count_frames",
                "-select_streams",
                "v:0",
                "-show_streams",
                "-of",
                "json",
                movie,
              ],
              10_000,
            ),
          ),
        ).streams[0];
        expect(info).toMatchObject({
          width: crop.width,
          height: crop.height,
          codec_name: codec,
          profile,
          sample_aspect_ratio: "1:1",
          avg_frame_rate: "24/1",
          nb_read_frames: "5",
          color_space: "bt709",
          color_transfer: "bt709",
          color_primaries: "bt709",
          ...(codec === "h264" ? { color_range: "tv" } : {}),
        });
        const video = await editPixels(movie);
        for (let frame = 0; frame < 5; frame++) {
          const offset = frame * crop.width * crop.height * 3;
          const gray = 32 + 32 * frame;
          const samples = [
            [20, [gray, gray, gray]],
            [crop.width - 16, [200, 96, 48]],
          ] as const;
          for (const [x, rgb] of samples) {
            const start = offset + (30 * crop.width + x) * 3;
            for (const [channel, value] of rgb.entries())
              expect(Math.abs(video[start + channel]! - value)).toBeLessThanOrEqual(6);
          }
        }
        const sound = Buffer.from(
          await probeCommand(
            [
              "ffmpeg",
              "-v",
              "error",
              "-i",
              movie,
              "-vn",
              "-ac",
              "1",
              "-ar",
              "48000",
              "-f",
              "s16le",
              "-",
            ],
            10_000,
          ),
        );
        checkEditAudio(sound, hasAudio);
      }
      await Bun.write(grade, '{"brightness":0.1,"grain":6}');
      const running = start(
        dir,
        ["run", "finish"],
        { COMFYUI_URL: url, SHOT_FIXTURE_DELAY: "finish" },
        true,
      );
      try {
        await waitForStage(dir, "finish");
      } finally {
        running.child.kill("SIGKILL");
        await running.result;
      }
      const resumed = await localShot(dir, url, "resume");
      expect(resumed.stages.finish.outputHash).not.toBe(result.stages.finish.outputHash);
      expect(resumed.stages.prepare.output).toBe(original.stages.prepare.output);
      expect(resumed.stages.upscale.output).toBe(original.stages.upscale.output);
      const master = (output: string) => editPixels(join(dir, output, "../preview-master.mov"));
      const neutral = await master(result.stages.finish.output);
      const grained = await master(resumed.stages.finish.output);
      const sample = (30 * crop.width + 20) * 3;
      await rm(join(dir, resumed.stages.finish.output, "../preview-master.mov"));
      const repeated = await localShot(dir, url, "run", "finish");
      expect(await master(repeated.stages.finish.output)).toEqual(grained);
      await Bun.write(grade, '{"brightness":0.1}');
      const brighter = await localShot(dir, url, "run", "finish");
      const ungrained = await master(brighter.stages.finish.output);
      expect(ungrained[sample]! - neutral[sample]!).toBeGreaterThan(14);
      expect(grained).not.toEqual(ungrained);
      expect(missingExit).not.toBe(0);
      expect(missingError).toContain("finishNotes");
      if (hasAudio) {
        await Bun.write(grade, '{"redistort":true}');
        const distorted = await localShot(dir, url, "run", "finish");
        const pixels = await master(distorted.stages.finish.output);
        const row = (height / 2 - crop.y) * crop.width * 3;
        // At x=18 the radial mapping moves the landmark to x≈13 (crop-local x≈7).
        expect(neutral[row + 12 * 3]).toBeGreaterThan(220);
        expect(pixels[row + 7 * 3]).toBeGreaterThan(190);
        expect(pixels[row + 12 * 3]).toBeLessThan(75);
        const approved = await manifest.json();
        const conform = { ...approved.conform, startSeconds: "1/8" };
        await Bun.write(manifest, JSON.stringify({ ...approved, conform }));
        await localShot(dir, url, "run", "prepare");
        await refused(dir, ["run", "finish"], /approve.*external frames/i);
        expect((await localShot(dir, url, "status")).delivery).toBeUndefined();
      }
    }),
  90_000,
);

test.skipIf(!Bun.env.COMFYUI_URL)(
  "finish covers all 73 frames with sound recorded at 8 kHz",
  () =>
    withShot(async (dir) => {
      const url = Bun.env.COMFYUI_URL!;
      await upscaleFixture(dir, 96, 64, 73);
      const silent = join(dir, "silent.mov");
      await rename(join(dir, "take.mov"), silent);
      await probeCommand(
        [
          "ffmpeg",
          "-v",
          "error",
          "-i",
          silent,
          "-f",
          "lavfi",
          "-i",
          "sine=frequency=440:sample_rate=8000:duration=4",
          "-c:v",
          "copy",
          "-c:a",
          "pcm_s16le",
          join(dir, "take.mov"),
        ],
        10_000,
      );
      const config = Bun.file(join(dir, "shot.json"));
      const conform = { startSeconds: 0, frameCount: 73 };
      await Bun.write(config, JSON.stringify({ ...(await config.json()), conform }));
      const { stages } = await localShot(dir, url, "run", "prepare");
      await approveExternalFrames(dir, stages.prepare.inputHash);
      await Bun.write(join(dir, "grade.json"), "{}");
      const finished = await localShot(dir, url, "run", "finish");
      const track = async (file: string) => {
        const movie = join(dir, finished.stages.finish.output, "..", file);
        const command = ["ffprobe", "-v", "error", "-select_streams", "a:0", "-show_streams"];
        const probe = await probeCommand([...command, "-of", "json", movie], 10_000);
        return JSON.parse(new TextDecoder().decode(probe)).streams[0];
      };
      // 73 frames at 24 fps last 3.041667 s: 146,000 samples at 48 kHz, 24,333 whole ones at 8 kHz.
      expect(await track("preview-review.mp4")).toMatchObject({
        codec_name: "aac",
        time_base: "1/48000",
        duration_ts: 146_000,
      });
      expect(await track("preview-master.mov")).toMatchObject({
        codec_name: "pcm_s24le",
        time_base: "1/8000",
        duration_ts: 24_333,
      });
    }),
  90_000,
);

test.skipIf(!Bun.env.COMFYUI_URL)(
  "upscale delivers 73 numbered frames across batch edges",
  () =>
    withShot(async (dir) => {
      await upscaleFixture(dir, 96, 64, 73);
      const { stages } = await localShot(dir, Bun.env.COMFYUI_URL!, "run", "upscale");
      expect(stages.upscale.state).toBe("verified");
      const output = join(dir, stages.upscale.output, "../control");
      expect((await readdir(output)).sort()).toEqual(
        Array.from({ length: 73 }, (_, i) => `${String(i).padStart(5, "0")}.png`),
      );
      const pixels = await probeCommand(
        [
          "ffmpeg",
          "-v",
          "error",
          "-threads",
          "1",
          "-start_number",
          "0",
          "-i",
          join(output, "%05d.png"),
          "-vf",
          "crop=1:1:95:63",
          "-f",
          "rawvideo",
          "-pix_fmt",
          "rgb24",
          "-",
        ],
        15_000,
      );
      expect([...pixels].filter((_, i) => i % 3 === 0)).toEqual(
        Array.from({ length: 73 }, (_, i) => 3 * i),
      );
      expect(stages.generation.state).toBe("pending");
    }),
  120_000,
);

test.skipIf(!Bun.env.COMFYUI_URL).each([
  [1920, 1080],
  [1080, 1920],
  [1080, 1080],
])(
  "upscale removes padding and preserves a round circle at %i x %i",
  (width, height) =>
    withShot(async (dir) => {
      await upscaleFixture(dir, width, height, 1, true);
      const { stages } = await localShot(dir, Bun.env.COMFYUI_URL!, "run", "upscale");
      const output = join(dir, stages.upscale.output, "../control");
      expect(await readdir(output)).toEqual(["00000.png"]);
      const pixels = await probeCommand(
        [
          "ffmpeg",
          "-v",
          "error",
          "-i",
          join(output, "00000.png"),
          "-f",
          "rawvideo",
          "-pix_fmt",
          "rgb24",
          "-threads",
          "1",
          "-",
        ],
        15_000,
      );
      expect(pixels.length).toBe(width * height * 3);
      expect([...pixels.subarray(0, 3)]).toEqual([0, 0, 0]);
      const diameter = (stride: number, start: number, count: number) =>
        Array.from({ length: count }, (_, i) => pixels[3 * (start + i * stride) + 1]!).filter(
          (v) => v > 128,
        ).length;
      const horizontal = diameter(1, Math.floor(height / 2) * width, width);
      const vertical = diameter(width, Math.floor(width / 2), height);
      expect(horizontal).toBeGreaterThan(690);
      expect(Math.abs(horizontal - vertical)).toBeLessThan(4);
    }),
  30_000,
);

test("upscale refuses a missing model before uploading or queueing", () =>
  withShot(async (dir) => {
    await upscaleFixture(dir, 96, 64, 2);
    const path = join(dir, "shot.json");
    const manifest = await Bun.file(path).json();
    manifest.upscale.model = "not-installed.safetensors";
    await Bun.write(path, JSON.stringify(manifest));
    const posts: string[] = [];
    using server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        if (request.method === "POST") posts.push(new URL(request.url).pathname);
        return Response.json({
          UpscaleModelLoader: { input: { required: { model_name: [["other.safetensors"]] } } },
        });
      },
    });
    await expect(localShot(dir, String(server.url), "run", "upscale")).rejects.toThrow(
      /not-installed\.safetensors/,
    );
    expect(posts).toEqual([]);
  }));

test.each(["missing final frame", "wrong pair dimensions", "wrong pair count"])(
  "upscale refuses %s before contacting ComfyUI",
  (scenario) =>
    withShot(async (dir) => {
      const hasPair = scenario !== "missing final frame";
      await upscaleFixture(dir, hasPair ? 120 : 96, hasPair ? 120 : 64, 3, hasPair);
      const path = join(dir, "shot.json");
      const manifest = await Bun.file(path).json();
      manifest.conform = { startSeconds: 0, frameCount: 3 };
      await Bun.write(path, JSON.stringify(manifest));
      await shot(dir, "run", "prepare");
      if (hasPair) {
        const pairPath = join(dir, "pair.json");
        const pair = await Bun.file(pairPath).json();
        if (scenario === "wrong pair dimensions") pair.plate.width = 240;
        else pair.inputFrameCount = 2;
        await Bun.write(pairPath, JSON.stringify(pair));
      } else await rm(join(dir, "approved/00002.png"));
      let calls = 0;
      using server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch() {
          calls++;
          return Response.json({});
        },
      });
      await expect(localShot(dir, server.url.href, "run", "upscale")).rejects.toThrow(
        hasPair ? /pair.*do(?:es)? not match.*plate/i : /expected 3.*frames/i,
      );
      expect(calls).toBe(0);
    }),
  30_000,
);

test.each([-1, 1])(
  "upscale uses the source plate count for a signed mismatch of %i",
  (extra) =>
    withShot(async (dir) => {
      await upscaleFixture(dir, 96, 64, 3);
      const folder = join(dir, "approved");
      if (extra < 0) await rm(join(folder, "00002.png"));
      else await Bun.write(join(folder, "00003.png"), Bun.file(join(folder, "00002.png")));
      let calls = 0;
      using server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch() {
          calls++;
          return Response.json({});
        },
      });
      await expect(localShot(dir, server.url.href, "run", "upscale")).rejects.toThrow(
        /Expected 3 approved frames/,
      );
      expect(calls).toBe(0);
    }),
  30_000,
);

test.skipIf(!Bun.env.COMFYUI_URL).each([false, true])(
  "upscale delivers a 5120 x 2880 plate within budget (pair record: %s)",
  (pair) =>
    withShot(async (dir) => {
      await upscaleFixture(dir, 5120, 2880, 2, pair);
      const { stages } = await localShot(dir, Bun.env.COMFYUI_URL!, "run", "upscale");
      const published = join(dir, stages.upscale.output, "..");
      for (const name of ["00000.png", "00001.png"]) {
        const header = Buffer.from(
          await Bun.file(join(published, "control", name))
            .slice(0, 24)
            .bytes(),
        );
        expect([header.readUInt32BE(16), header.readUInt32BE(20)]).toEqual([5120, 2880]);
      }
      const result = await Bun.file(join(published, "result.json")).json();
      expect(result.promptIds).toHaveLength(2);
    }),
  120_000,
);

test.skipIf(!Bun.env.COMFYUI_URL).each([
  ["ComfyUI loses batch history", 6],
  ["a saved batch is damaged", 10],
  ["a crash before the failure is recorded", 6],
] as const)(
  "upscale resumes without repeating finished jobs after %s",
  (event, expectedViews) =>
    withShot(async (dir) => {
      await upscaleFixture(dir, 96, 64, 5);
      let prompts = 0;
      let views = 0;
      let forgetHistory = false;
      let badFrame = "";
      const priorPrompts = new Set<string>();
      using server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(request) {
          const path = new URL(request.url);
          if (path.pathname === "/view") {
            if (++views === 5) badFrame = path.search;
            if (path.search === badFrame) return new Response("not a PNG");
          }
          if (forgetHistory && priorPrompts.has(path.pathname)) return Response.json({});
          const response = await fetch(new URL(path.pathname + path.search, Bun.env.COMFYUI_URL!), {
            method: request.method,
            headers: request.headers,
            body: request.body,
            redirect: "error",
          });
          if (request.method === "POST" && path.pathname === "/prompt") {
            const { prompt_id } = await response.clone().json();
            prompts++;
            if (!forgetHistory) priorPrompts.add(`/history/${prompt_id}`);
          }
          return response;
        },
      });
      await expect(localShot(dir, server.url.href, "run", "upscale")).rejects.toThrow(
        /invalid.*resume/i,
      );
      const failed = await localShot(dir, server.url.href, "status");
      const invalid = failed.attempts.at(-1);
      expect(invalid.state).toBe("invalid-output");
      expect(
        await Bun.file(join(dir, `.shot/upscale-failure-${invalid.id}.json`)).json(),
      ).toMatchObject({
        promptId: invalid.promptId,
        reason: expect.stringContaining("PNG"),
      });
      expect(prompts).toBe(2);
      if (event === "ComfyUI loses batch history") forgetHistory = true;
      if (event === "a saved batch is damaged")
        await Bun.write(
          join(dir, ".shot", failed.attempts[0].batchOutput.directory, "control/00002.png"),
          "damaged",
        );
      if (event === "a crash before the failure is recorded") {
        const path = join(dir, "shot.json");
        const manifest = await Bun.file(path).json();
        manifest.attempts.at(-1).state = "completed";
        await Bun.write(path, JSON.stringify(manifest));
      }
      const resumed = await localShot(dir, server.url.href, "resume");
      expect(resumed.stages.upscale.state).toBe("verified");
      expect(resumed.stages.generation.state).toBe("pending");
      expect(prompts).toBe(3);
      expect(views).toBe(expectedViews);
    }),
  120_000,
);

test.skipIf(!Bun.env.COMFYUI_URL || !Bun.env.COMFYUI_PYTHON || !Bun.env.COMFYUI_UPSCALE_MODELS)(
  "upscale replaces a real ESRGAN checkpoint in place without generation",
  () =>
    withShot(async (dir) => {
      await upscaleFixture(dir, 96, 64, 2);
      const names = [1, 2].map(() => `f017-test-${crypto.randomUUID()}.safetensors`);
      const paths = names.map((name) => join(Bun.env.COMFYUI_UPSCALE_MODELS!, name));
      const prompts: {
        client_id: string;
        prompt: Record<string, { class_type: string; inputs: Record<string, unknown> }>;
      }[] = [];
      const pinned: string[] = [];
      using server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(request) {
          const path = new URL(request.url);
          if (request.method === "POST" && path.pathname === "/prompt") {
            prompts.push(await request.clone().json());
          }
          return fetch(new URL(path.pathname + path.search, Bun.env.COMFYUI_URL!), {
            method: request.method,
            headers: request.headers,
            body: request.body,
            redirect: "error",
          });
        },
      });
      try {
        await probeCommand(
          [
            Bun.env.COMFYUI_PYTHON!,
            "-c",
            `import sys, torch
from safetensors.torch import save_file
from spandrel.architectures.ESRGAN.__arch.RRDB import RRDBNet
for seed, path in enumerate(sys.argv[1:]):
    torch.manual_seed(int.from_bytes(path.encode()[-29:-16], 'little') % (2**32) + seed)
    save_file(RRDBNet(num_filters=16, num_blocks=1, scale=2).state_dict(), path)
`,
            ...paths,
          ],
          30_000,
        );
        const path = join(dir, "shot.json");
        const controls = [];
        const results = [];
        const generationHashes = [];
        const hashes = await Promise.all(
          paths.map(async (model) =>
            new Bun.CryptoHasher("sha256").update(await Bun.file(model).bytes()).digest("hex"),
          ),
        );
        pinned.push(
          ...hashes.map((sha) =>
            join(Bun.env.COMFYUI_UPSCALE_MODELS!, `shot-upscale-${sha}.safetensors`),
          ),
        );
        for (const sha256 of hashes) {
          const manifest = await Bun.file(path).json();
          manifest.upscale.model = names[0];
          await Bun.write(path, JSON.stringify(manifest));
          const { stages } = await localShot(dir, String(server.url), "run", "upscale");
          generationHashes.push(stages.generation.inputHash);
          const output = join(dir, stages.upscale.output, "..");
          expect(await Bun.file(join(output, "result.json")).json()).toMatchObject({
            model: names[0],
            modelSha256: sha256,
          });
          const exported = await Bun.file(join(output, "prompts/00000.json")).json();
          expect(exported.request).toEqual(prompts.at(-1));
          expect(exported.uploads.map(({ path }: { path: string }) => path)).toEqual([
            "approved/00000.png",
            "approved/00001.png",
          ]);
          const workflow = await Bun.file(join(output, "workflow.json")).json();
          expect(workflow.version).toBe(0.4);
          expect(workflow.nodes.map(({ type }: { type: string }) => type).sort()).toEqual(
            Object.values(exported.request.prompt)
              .map((node) => (node as { class_type: string }).class_type)
              .sort(),
          );
          expect(workflow.links.length).toBeGreaterThan(4);
          expect((await readdir(join(output, "frames"))).sort()).toEqual([
            "00000.png",
            "00001.png",
          ]);
          const pixels = async (folder: string) =>
            probeCommand(
              [
                "ffmpeg",
                "-v",
                "error",
                "-i",
                join(output, folder, "00001.png"),
                "-f",
                "rawvideo",
                "-pix_fmt",
                "rgb24",
                "-threads",
                "1",
                "-",
              ],
              10_000,
            );
          controls.push(await pixels("control"));
          results.push(await pixels("frames"));
          if (sha256 === hashes[0]) await rename(paths[1]!, paths[0]!);
        }
        expect(prompts).toHaveLength(2);
        for (const { prompt } of prompts) {
          const classes = new Set(Object.values(prompt).map((node) => node.class_type));
          expect([...classes].sort()).toEqual([
            "ImageBatch",
            "ImageScale",
            "ImageUpscaleWithModel",
            "LoadImage",
            "SaveImage",
            "UpscaleModelLoader",
          ]);
        }
        expect(generationHashes[1]).toBe(generationHashes[0]);
        expect(controls[1]).toEqual(controls[0]);
        expect(results[1]).not.toEqual(results[0]);
        expect(results[0]).toHaveLength(96 * 64 * 3);
        const status = await localShot(dir, String(server.url), "status");
        await Bun.write(join(dir, status.stages.upscale.output, "../workflow.json"), "{}");
        expect((await localShot(dir, String(server.url), "status")).stages.upscale.state).toBe(
          "stale",
        );
      } finally {
        await Promise.all([...paths, ...pinned].map((model) => rm(model, { force: true })));
      }
    }),
  120_000,
);

test.skipIf(!Bun.env.COMFYUI_URL)(
  "two concurrent stand-in shots keep their own frame colours",
  async () => {
    const url = Bun.env.COMFYUI_URL!;
    await Promise.all(
      ["red", "blue"].map((color, channel) =>
        withShot(async (dir) => {
          await standIn(dir, color);
          await approveStandIn(dir, url);
          const { stages } = await localShot(dir, url, "run", "generation");
          const resultPath = join(dir, stages.generation.output);
          expect(await Bun.file(resultPath).json()).toMatchObject({
            label: "stand-in",
            output: { width: 32, height: 20, frameCount: 2 },
          });
          const pattern = join(resultPath, "../frames/%05d.png");
          const pixels = await probeCommand(
            [
              "ffmpeg",
              "-v",
              "error",
              "-start_number",
              "1",
              "-i",
              pattern,
              "-threads",
              "1",
              "-f",
              "rawvideo",
              "-pix_fmt",
              "rgb24",
              "pipe:1",
            ],
            5000,
          );
          expect(pixels.length).toBe(32 * 20 * 3 * 2);
          for (let frame = 0; frame < 2; frame++) {
            const pixel = (x: number, y: number) => {
              const offset = (frame * 640 + y * 32 + x) * 3;
              return pixels.subarray(offset, offset + 3);
            };
            expect(pixel(1, 10).every((value) => value > 115 && value < 140)).toBe(true);
            expect(pixel(30, 10).every((value) => value > 115 && value < 140)).toBe(true);
            expect(pixel(9, 2)[channel * 2]).toBeGreaterThan(210);
            expect(pixel(9, 2)[(1 - channel) * 2]).toBeLessThan(35);
            expect(pixel(9, 10)[(1 - channel) * 2]).toBeLessThan(100);
            expect(pixel(22, 10)[(1 - channel) * 2]).toBeLessThan(100);
            expect(pixel(16, 10).every((value) => value > 230)).toBe(true);
          }
          await expect(localShot(dir, url, "run", "finish")).rejects.toThrow(
            /finish requires.*conform/i,
          );
        }),
      ),
    );
  },
  30000,
);

test("planning selects a named target without writing shot state", () =>
  withShot(async (dir) => {
    const plan = await runShotCommand(["plan", dir, "guide"]);
    expect(plan).toMatchObject({ target: "guide", stages: { guide: { state: "pending" } } });
    expect((await readdir(dir)).sort()).toEqual(["shot.json", "take.mov"]);
  }));

test("pair refuses an unsupported trim before building dependencies", () =>
  withShot(async (dir) => {
    await refused(dir, ["run", "pair"], /conform/i);
    for (const [frameCount, reason] of [
      [74, /90/],
      [244, /243/],
    ] as const) {
      await Bun.write(
        join(dir, "shot.json"),
        JSON.stringify({
          version: 1,
          source: "take.mov",
          conform: { startSeconds: 0, frameCount },
        }),
      );
      await refused(dir, ["run", "pair"], reason);
      expect(await shot(dir, "status")).toMatchObject({
        target: "pair",
        run: {
          target: "pair",
          stage: "pair",
          state: "blocked",
          reason: expect.stringMatching(/resume/i),
        },
        stages: { prepare: { state: "pending" }, guide: { state: "pending" } },
      });
      await refused(dir, ["resume"], reason);
    }
    expect((await readdir(dir)).sort()).toEqual(["shot.json", "take.mov"]);
  }));

test("planning and status inspect empty matte folders with a large declared frame count", () =>
  withShot(async (dir) => {
    await Bun.write(
      join(dir, "shot.json"),
      JSON.stringify({
        version: 1,
        source: "take.mov",
        conform: { startSeconds: 0, frameCount: 2 ** 32 },
      }),
    );
    await mkdir(join(dir, "mattes", "subject"), { recursive: true });
    const planned = (await shot(dir, "plan", "masks")).stages.masks;
    expect(planned).toEqual({
      state: "pending",
      inputHash: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect((await shot(dir, "status")).stages.masks).toEqual(planned);
    await writeFile(join(dir, "mattes/subject/00000.png"), "artist input bytes");
    const withMatte = (await shot(dir, "plan", "masks")).stages.masks;
    expect(withMatte.inputError).toBeUndefined();
    expect(withMatte.inputHash).not.toBe(planned.inputHash);
  }));

test.each([
  ["seed", { seed: 77 }, { seed: 77, steps: 3 }],
  ["quality", { quality: "best" }, { seed: 42, steps: 49 }],
] as const)(
  "changing Meridian %s invalidates generation approval without dispatching",
  (_key, change, sampler) =>
    withShot(async (dir) => {
      const path = join(dir, "shot.json");
      const assetsDir = join(dir, "assets");
      await mkdir(assetsDir);
      await writeFile(join(assetsDir, "fixed_embed_73.pt"), "fixture");
      await writeFile(join(dir, "guide.mov"), "Guide");
      const meridian = {
        width: 1920,
        height: 1080,
        frames: 73,
        seed: 42,
        plate: "take.mov",
        guide: "guide.mov",
        inputDir: dir,
        assetsDir,
        outputPrefix: "test/native",
      };
      await Bun.write(path, JSON.stringify({ version: 1, source: "take.mov", meridian }));
      await shot(dir, "run", "guide");
      await approve(dir, 800);
      const before = await shot(dir, "plan", "generation");
      const manifest = await Bun.file(path).json();
      expect(manifest.approval.inputHash).toBe(before.stages.generation.inputHash);
      Object.assign(manifest.meridian, change);
      await Bun.write(path, JSON.stringify(manifest));
      const after = await shot(dir, "plan", "generation");
      expect(after.stages.guide).toEqual(before.stages.guide);
      expect(after.stages.generation.inputHash).not.toBe(manifest.approval.inputHash);
      const destination = join(dir, "recipe");
      const author = Bun.spawnSync([process.execPath, "run", "meridian", path, destination], {
        cwd: repo,
        env: { ...Bun.env, COMFYUI_URL: "" },
      });
      expect(author.exitCode, author.stderr.toString()).toBe(0);
      expect(await Bun.file(join(destination, "graph.json")).json()).toMatchObject({
        ks: { inputs: sampler },
      });
      await refused(dir, ["run", "generation"], /Meridian.*dry-run only/i);
      expect((await shot(dir, "status")).attempts).toEqual([]);
    }),
);

test.each(["input/plate.mov", "input/guide.mov", "assets/fixed_embed_73.pt"])(
  "Meridian dry-run planning detects replaced or missing %s",
  (name) =>
    withShot(async (dir) => {
      const files = ["input/plate.mov", "input/guide.mov", "assets/fixed_embed_73.pt"];
      for (const file of files) await Bun.write(join(dir, file), `first ${file}`);
      const meridian = {
        width: 1920,
        height: 1080,
        frames: 73,
        seed: 42,
        plate: "plate.mov",
        guide: "guide.mov",
        inputDir: join(dir, "input"),
        assetsDir: join(dir, "assets"),
        outputPrefix: "test/native",
      };
      await Bun.write(
        join(dir, "shot.json"),
        JSON.stringify({ version: 1, source: "take.mov", meridian }),
      );
      const before = (await shot(dir, "plan", "generation")).stages.generation;
      await refused(dir, ["run", "generation"], /Meridian.*dry-run only/i);
      await Bun.write(join(dir, name), "other bytes");
      const after = (await shot(dir, "plan", "generation")).stages.generation;
      expect(after.inputHash).not.toBe(before.inputHash);
      await rm(join(dir, name));
      const { generation } = (await shot(dir, "plan", "generation")).stages;
      expect(generation.inputError).toContain(name);
      expect((await shot(dir, "status")).attempts).toHaveLength(0);
    }),
);

test("normal shot commands refuse generation without a checked job even with legacy approval", () =>
  withShot(async (dir) => {
    await shot(dir, "run", "guide");
    await approve(dir, 800);
    const plan = await shot(dir, "plan");
    expect(plan.target).toBe("finish");
    const file = join(dir, "shot.json");
    const manifest = await Bun.file(file).json();
    const id = crypto.randomUUID();
    const inputHash = plan.stages.generation.inputHash;
    const bytes = `${JSON.stringify({ stage: "generation", inputHash })}\n`;
    await Bun.write(join(dir, `.shot/generation-${id}/result.json`), bytes);
    manifest.verified.generation = {
      id,
      inputHash,
      outputHash: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"),
      verifiedAt: new Date().toISOString(),
    };
    await Bun.write(file, JSON.stringify(manifest));
    expect((await shot(dir, "status")).stages.generation.state).toBe("stale");
    await refused(dir, ["run", "generation"], /configure standIn/i);
    await refused(dir, ["run"], /finish requires.*conform/i);
    expect((await shot(dir, "status")).attempts).toEqual([]);
  }));

test("resume completes a cancelled target when its prior output verifies again", () =>
  withShot(async (dir) => {
    const camera = join(dir, "camera.blend");
    await writeFile(camera, "Camera A");
    const before = await shot(dir, "run", "guide");
    await writeFile(camera, "Camera B");
    const run = start(dir, ["run", "guide"], { SHOT_FIXTURE_DELAY: "guide" });
    try {
      await waitForStage(dir, "guide");
      await shot(dir, "cancel");
      expect((await run.result)[0]).not.toBe(0);
    } finally {
      await run.result;
    }
    expect((await shot(dir, "status")).run.state).toBe("cancelled");
    await writeFile(camera, "Camera A");
    expect((await shot(dir, "resume")).stages.guide.output).toBe(before.stages.guide.output);
    const { run: resumed } = await shot(dir, "status");
    expect(resumed).toMatchObject({ target: "guide", state: "complete" });
    expect(resumed.reason).toBeUndefined();
  }));

test("a fresh run from cache replaces the recorded target without dispatching generation", () =>
  withShot(async (dir) => {
    const first = await shot(dir, "run", "guide");
    await shot(dir, "run", "solve");
    expect((await shot(dir, "run", "guide")).stages.guide.output).toBe(first.stages.guide.output);
    const after = await shot(dir, "resume");
    const status = await shot(dir, "status");
    expect(status.attempts).toEqual([]);
    expect(after.target).toBe("guide");
    expect(status.run).toMatchObject({ target: "guide", state: "complete" });
  }));

test("SIGKILL leaves the prior guide intact; resume reuses the solve and publishes a new guide", () =>
  withShot(async (dir) => {
    const before = await shot(dir, "run", "guide");
    const oldGuide = join(dir, before.stages.guide.output);
    const oldBytes = await readFile(oldGuide, "utf8");
    await writeFile(join(dir, "camera.blend"), "Artist's moved camera");

    const run = start(dir, ["run", "guide"], { SHOT_FIXTURE_DELAY: "guide" }, true);
    try {
      await waitForStage(dir, "guide");
    } finally {
      run.child.kill("SIGKILL");
      const [exit] = await run.result;
      expect(exit).toBe(137);
    }

    expect((await shot(dir, "status")).run.state).toBe("interrupted");
    expect(await readFile(oldGuide, "utf8")).toBe(oldBytes);
    const after = await shot(dir, "resume");
    expect(after.stages.solve.output).toBe(before.stages.solve.output);
    expect(after.stages.guide.output).not.toBe(before.stages.guide.output);
    expect(after.stages.guide.state).toBe("verified");
    expect(await readFile(join(dir, "camera.blend"), "utf8")).toBe("Artist's moved camera");
    expect(await readFile(join(dir, "take.mov"), "utf8")).toBe(take);
    expect(after.sourceHash).toBe(new Bun.CryptoHasher("sha256").update(take).digest("hex"));
  }));

test("cancel stops publication and resume repairs a damaged artifact without touching the source", () =>
  withShot(async (dir) => {
    const before = await shot(dir, "run", "guide");
    await writeFile(join(dir, before.stages.guide.output), "corrupted guide");
    const run = start(dir, ["run", "guide"], { SHOT_FIXTURE_DELAY: "guide" });
    try {
      await waitForStage(dir, "guide");
      await shot(dir, "cancel");
      const [code] = await run.result;
      expect(code).not.toBe(0);
    } finally {
      if (run.child.exitCode === null) run.child.kill();
      await run.result;
    }
    expect((await shot(dir, "status")).run.state).toBe("cancelled");
    const after = await shot(dir, "resume");
    expect(after.stages.solve.output).toBe(before.stages.solve.output);
    expect(after.stages.guide.output).not.toBe(before.stages.guide.output);
    await writeFile(join(dir, "take.mov"), "replacement take");
    await refused(dir, ["run", "guide"], /source.*changed/i);
    expect(await readFile(join(dir, "take.mov"), "utf8")).toBe("replacement take");
  }));

test.each(["escape", "symlink", "script", "stage", "output symlink"])(
  "refuses %s without changing files",
  (kind) =>
    withShot(async (dir) => {
      const path = join(dir, "shot.json");
      const manifest = await Bun.file(path).json();
      let stage = "guide";
      switch (kind) {
        case "escape":
          manifest.source = "../outside.mov";
          break;
        case "symlink":
          await symlink(repo, join(dir, "outside"));
          manifest.source = "outside/package.json";
          break;
        case "script":
          manifest.script = "touch unexpected";
          break;
        case "stage":
          stage = "not-a-stage";
          break;
        case "output symlink":
          await symlink(repo, join(dir, ".shot"));
          break;
      }
      const bytes = JSON.stringify(manifest);
      await writeFile(path, bytes);
      const files = await readdir(dir);
      await refused(dir, ["run", stage], /unsafe shot path|symlink|script|stage/i);
      expect(await readdir(dir)).toEqual(files);
      expect(await readFile(path, "utf8")).toBe(bytes);
      expect(await readFile(join(dir, "take.mov"), "utf8")).toBe(take);
    }),
);

test("a swapped output directory cannot redirect cleanup outside the shot", () =>
  withShot(async (dir) => {
    const outside = await mkdtemp(join(scratch, "outside-shot-"));
    await shot(dir, "run", "scene");
    const run = start(dir, ["run", "guide"], { SHOT_FIXTURE_DELAY: "guide" });
    try {
      const managed = join(dir, ".shot");
      let temp: string | undefined;
      for (let check = 0; check < 100 && !temp; check++) {
        temp = (await readdir(managed)).find((name) => name.startsWith("tmp-"));
        if (!temp) await Bun.sleep(10);
      }
      if (!temp) throw new Error("Never observed the staged artifact");
      const sentinel = join(outside, temp, "result.json");
      await mkdir(join(outside, temp));
      await writeFile(sentinel, "outside the shot");
      await rename(managed, join(dir, ".kept"));
      await symlink(outside, managed);
      const [code] = await run.result;
      expect(code).not.toBe(0);
      expect(await readFile(sentinel, "utf8")).toBe("outside the shot");
    } finally {
      await run.result;
      await rm(outside, { recursive: true, force: true });
    }
  }));

test("a different verified guide under the same stage inputs needs new spend approval", () =>
  withShot(async (dir) => {
    const url = "http://127.0.0.1:1";
    const before = await shot(dir, "run", "guide");
    await standIn(dir);
    await approveStandIn(dir, url);
    const alternative = "Different content from a verified guide run";
    await writeFile(join(dir, before.stages.guide.output), alternative);
    const path = join(dir, "shot.json");
    const manifest = await Bun.file(path).json();
    manifest.verified.guide.outputHash = new Bun.CryptoHasher("sha256")
      .update(alternative)
      .digest("hex");
    await Bun.write(path, JSON.stringify(manifest));
    expect((await shot(dir, "plan")).stages.guide.state).toBe("verified");
    await expect(localShot(dir, url, "run", "generation")).rejects.toThrow(/stale approval/i);
    expect((await shot(dir, "status")).attempts).toEqual([]);
  }));

test.each([false, true])(
  "a replacement at the staging name survives (original damaged: %s)",
  (damage) =>
    withShot(async (dir) => {
      await shot(dir, "run", "coverage");
      const work = join(dir, ".shot");
      const run = start(dir, ["run", "guide"], { SHOT_FIXTURE_DELAY: "guide" });
      try {
        const name = await waitFor(async () => {
          const names = (await readdir(work)).filter((name) => name.startsWith("tmp-"));
          for (const name of names) {
            if (await Bun.file(join(work, name, "result.json")).exists()) return name;
          }
        }, "staged artifact");
        const staged = join(work, name);
        const original = join(work, "kept-original");
        await rename(staged, original);
        await mkdir(staged);
        await writeFile(join(staged, "result.json"), await readFile(join(original, "result.json")));
        const unrelated = join(staged, "artist-note.txt");
        await writeFile(unrelated, "keep this file");
        if (damage) await writeFile(join(original, "result.json"), "damaged candidate");
        const [code] = await run.result;
        expect(await Bun.file(unrelated).text()).toBe("keep this file");
        expect(code).not.toBe(0);
        expect((await shot(dir, "status")).stages.guide.state).toBe("pending");
      } finally {
        await run.result;
      }
    }),
);

test.each(["camera.blend", "take.mov"])(
  "editing %s during a free stage prevents completion",
  (file) =>
    withShot(async (dir) => {
      const before = await shot(dir, "run", "solve");
      const run = start(dir, ["run", "guide"], { SHOT_FIXTURE_DELAY: "guide" });
      try {
        await waitForStage(dir, "guide");
        await writeFile(join(dir, file), "artist's edit during the run");
        const [code] = await run.result;
        const manifest = await Bun.file(join(dir, "shot.json")).json();
        expect(manifest.run.state).toMatch(/^(blocked|failed)$/);
        expect(manifest.run.reason).toMatch(/changed/i);
        expect(manifest.verified.guide).toBeUndefined();
        expect(code).not.toBe(0);
        expect(await Bun.file(join(dir, file)).text()).toBe("artist's edit during the run");
        if (file === "camera.blend") {
          const after = await shot(dir, "resume");
          expect(after.stages.solve.output).toBe(before.stages.solve.output);
          expect(after.stages.guide.state).toBe("verified");
        } else {
          const status = await shot(dir, "status");
          expect(status.inputError).toMatch(/source changed/i);
          expect(status.run).toMatchObject({
            state: "failed",
            reason: expect.stringMatching(/source changed/i),
          });
          expect(status.stages).toMatchObject({
            solve: { state: "stale", output: before.stages.solve.output },
            guide: { state: "pending" },
          });
          await refused(dir, ["resume"], /source changed/i);
        }
      } finally {
        await run.result;
      }
    }),
);

test("status refreshes a running record if the process finishes before the lock probe", () =>
  withShot(async (dir) => {
    const ready = join(dir, "probe-ready");
    const release = join(dir, "probe-release");
    const flock = join(dir, "flock");
    await writeFile(
      flock,
      `#!/bin/sh
touch "$SHOT_TEST_READY"
while [ ! -f "$SHOT_TEST_RELEASE" ]; do sleep 0.01; done
exec "$SHOT_TEST_FLOCK" "$@"
`,
    );
    await chmod(flock, 0o700);
    const run = start(dir, ["run", "guide"], { SHOT_FIXTURE_DELAY: "guide" });
    await waitForStage(dir, "guide");
    const status = start(dir, ["status"], {
      PATH: `${dir}:${process.env.PATH}`,
      SHOT_TEST_READY: ready,
      SHOT_TEST_RELEASE: release,
      SHOT_TEST_FLOCK: Bun.which("flock")!,
    });
    try {
      await waitFor(async () => (await Bun.file(ready).exists()) || undefined, "status lock probe");
      expect((await run.result)[0]).toBe(0);
    } finally {
      await writeFile(release, "");
    }
    const [code, stdout] = await status.result;
    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({
      run: { state: "complete" },
      stages: { guide: { state: "verified" } },
    });
  }));

async function waitForFinalGuide(dir: string) {
  return waitFor(async () => {
    const { stages, run } = await shot(dir, "status");
    if (run?.state === "running" && stages.guide.state === "verified") return stages.guide.output;
  }, "final verification");
}

test.each(["run", "resume"])(
  "cancel during final verification of %s retains verified output",
  (command) =>
    withShot(async (dir) => {
      const delay = { SHOT_FIXTURE_DELAY: "verification" };
      if (command === "resume") {
        const prior = start(dir, ["run", "guide"], delay, true);
        try {
          await waitForFinalGuide(dir);
        } finally {
          prior.child.kill("SIGKILL");
          expect((await prior.result)[0]).toBe(137);
        }
      }
      const run = start(dir, [command, "guide"], delay);
      try {
        const output = await waitForFinalGuide(dir);
        expect((await shot(dir, "cancel")).cancellationRequested).toBeString();
        const [code, , error] = await run.result;
        expect(code).not.toBe(0);
        expect(error).toMatch(/cancelled/i);
        const status = await shot(dir, "status");
        expect(status.run.state).toBe("cancelled");
        expect(status.stages.guide).toMatchObject({ output, state: "verified" });
        expect((await shot(dir, "resume")).stages.guide.output).toBe(output);
        await refused(dir, ["cancel"], /no active run/i);
      } finally {
        await run.result;
      }
    }),
);

test("overlapping observers agree after interruption and do not prevent resume", () =>
  withShot(async (dir) => {
    const run = start(dir, ["run", "guide"], { SHOT_FIXTURE_DELAY: "guide" }, true);
    try {
      await waitForStage(dir, "guide");
    } finally {
      run.child.kill("SIGKILL");
      expect((await run.result)[0]).toBe(137);
    }
    const flock = join(dir, "flock");
    const ready = join(dir, "probe-ready");
    const release = join(dir, "probe-release");
    await writeFile(
      flock,
      `#!/bin/sh
if [ -n "$SHOT_TEST_WRITER" ]; then
  "$SHOT_TEST_FLOCK" "$@"
  rc=$?
  touch "$SHOT_TEST_WRITER"
  exit "$rc"
fi
"$SHOT_TEST_FLOCK" "$@" || exit "$?"
touch "$SHOT_TEST_READY"
while [ ! -f "$SHOT_TEST_RELEASE" ]; do sleep 0.01; done
`,
    );
    await chmod(flock, 0o700);
    const first = start(dir, ["status"], {
      PATH: `${dir}:${process.env.PATH}`,
      SHOT_TEST_READY: ready,
      SHOT_TEST_RELEASE: release,
      SHOT_TEST_FLOCK: Bun.which("flock")!,
    });
    let resumed: ReturnType<typeof start> | undefined;
    try {
      await waitFor(
        async () => (await Bun.file(ready).exists()) || undefined,
        "held observer lock",
      );
      const [second, [cancelCode, , cancelError]] = await Promise.all([
        shot(dir, "status"),
        start(dir, ["cancel"]).result,
      ]);
      expect(second.run.state).toBe("interrupted");
      expect(cancelCode).not.toBe(0);
      expect(cancelError).toMatch(/no active run/i);
      const writer = join(dir, "writer-probed");
      resumed = start(dir, ["resume"], {
        PATH: `${dir}:${process.env.PATH}`,
        SHOT_TEST_WRITER: writer,
        SHOT_TEST_FLOCK: Bun.which("flock")!,
      });
      await waitFor(
        async () => (await Bun.file(writer).exists()) || undefined,
        "resume lock probe",
      );
    } finally {
      await writeFile(release, "");
      const [code, stdout] = await first.result;
      expect(code).toBe(0);
      expect(JSON.parse(stdout).run.state).toBe("interrupted");
    }
    const [code, stdout, stderr] = await resumed!.result;
    if (code !== 0) throw new Error(stderr);
    expect(JSON.parse(stdout).stages.guide.state).toBe("verified");
    expect((await shot(dir, "status")).run.state).toBe("complete");
  }));
