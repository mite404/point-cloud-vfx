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

function start(dir: string, args: string[], env?: Record<string, string>, direct = false) {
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

async function approve(dir: string, ceilingCents: number) {
  const { stages } = await shot(dir, "plan", "generation");
  const path = join(dir, "shot.json");
  const manifest = await Bun.file(path).json();
  manifest.approval = { inputHash: stages.generation.inputHash, ceilingCents };
  await Bun.write(path, JSON.stringify(manifest));
}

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

async function localShot(dir: string, url: string, command: string, stage?: string) {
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
      async function checkRecovery(id: string) {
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
        await checkRecovery(status.attempts[0].id);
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
          await expect(localShot(dir, url, "run", "finish")).rejects.toThrow(/stand-in.*finish/i);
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

test("authoring from shot.json binds a seed change to generation without dispatching", () =>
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
    manifest.meridian.seed = 77;
    await Bun.write(path, JSON.stringify(manifest));
    const after = await shot(dir, "plan", "generation");
    expect(after.stages.guide).toEqual(before.stages.guide);
    expect(after.stages.generation.inputHash).not.toBe(before.stages.generation.inputHash);
    const destination = join(dir, "recipe");
    const author = Bun.spawnSync([process.execPath, "run", "meridian", path, destination], {
      cwd: repo,
      env: { ...Bun.env, COMFYUI_URL: "" },
    });
    expect(author.exitCode, author.stderr.toString()).toBe(0);
    expect(await Bun.file(join(destination, "graph.json")).json()).toMatchObject({
      ks: { inputs: { seed: 77 } },
    });
    await refused(dir, ["run", "generation"], /Meridian.*dry-run only/i);
    expect((await shot(dir, "status")).attempts).toEqual([]);
  }));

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
    await refused(dir, ["run"], /configure standIn/i);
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
