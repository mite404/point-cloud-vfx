import { expect, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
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
    env: { ...process.env, SHOT_FIXTURE_DELAY: "", SHOT_FIXTURE_RESULT: "", ...env },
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

async function standIn(dir: string, color = "red") {
  const path = join(dir, "shot.json");
  const manifest = await Bun.file(path).json();
  manifest.standIn = { guide: "guide.mp4", width: 32, height: 20, frameCount: 2 };
  await Bun.write(path, JSON.stringify(manifest));
  await probeCommand(
    [
      "ffmpeg",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      `color=${color}:s=16x16:r=24`,
      "-frames:v",
      "2",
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
  "reversed",
  "foreign history",
  "cancel",
  "cancel offline",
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
      const cancels = scenario === "cancel" || scenario === "cancel offline";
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
                queue_running: scenario === "cancel offline" && !cancelled ? [identity()] : [],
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
                  status: { status_str: "error", completed: false },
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
                  scenario === "out of memory"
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
          "/view": () => {
            views++;
            return new Response(png);
          },
        },
        fetch: () => new Response(null, { status: 404 }),
      });
      const url = server.url.origin;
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
        if (cancels) {
          const running = start(dir, ["run", "generation"], { COMFYUI_URL: url }, true);
          try {
            await waitFor(async () => {
              const status = await localShot(dir, url, "status");
              return status.attempts[0]?.progress === (scenario === "cancel" ? "queued" : "running")
                ? true
                : undefined;
            }, "active ComfyUI job");
            if (scenario === "cancel offline") {
              running.child.kill("SIGKILL");
              await running.result;
              await waitFor(
                async () =>
                  (await localShot(dir, url, "status")).run.state === "interrupted"
                    ? true
                    : undefined,
                "runner lock release",
              );
            }
            await rename(join(dir, "take.mov"), join(dir, "offline.mov"));
            await localShot(dir, "http://127.0.0.1:1", "cancel");
            if (scenario === "cancel") expect((await running.result)[2]).toMatch(/cancelled/i);
            expect(cancelled).toBe(true);
          } finally {
            running.child.kill();
            await running.result;
          }
        } else {
          const reasons = {
            disconnect: /provider status|disconnect/i,
            "no reply": /operator decision/i,
            rejected: /bad node/i,
            "out of memory": /out of memory/i,
            "missing frame": /frame count/i,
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
        if (cancels) expect(status.attempts[0].state).toBe("cancelled");
        expect(views).toBe(0);
        if (scenario === "disconnect") {
          await localShot(dir, url, "resume");
          expect(views).toBe(2);
          expect((await localShot(dir, url, "status")).stages.generation.state).toBe("verified");
        }
        if (scenario === "no reply")
          await expect(localShot(dir, url, "resume")).rejects.toThrow(/operator decision/i);
        expect(submissions).toBe(1);
      } finally {
        await server.stop(true);
      }
    }),
  15000,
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
      await writeFile(join(dir, "guide.mp4"), "different bytes");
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
          for (let i = 0; i < pixels.length; i += 3) {
            if (pixels[i + channel * 2]! < 230 || pixels[i + (1 - channel) * 2]! > 20)
              throw new Error(`Frame contains a pixel from the wrong shot (${color})`);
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
    await refused(dir, ["run", "generation"], /Stale approval/);
    expect((await shot(dir, "status")).attempts).toEqual([]);
  }));

test.each(["input/plate.mov", "input/guide.mov", "assets/fixed_embed_73.pt"])(
  "replacing %s under the same name needs a new approval, and a missing file cannot run",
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
      await approve(dir, 1600);
      await refused(dir, ["run", "generation"], /Meridian.*dry-run only/i);
      await Bun.write(join(dir, name), "other bytes");
      await refused(dir, ["run", "generation"], /Stale approval/);
      await rm(join(dir, name));
      await approve(dir, 1600);
      const { generation } = (await shot(dir, "plan", "generation")).stages;
      expect(generation.inputError).toContain(name);
      await refused(dir, ["run", "generation"], new RegExp(name));
      expect((await shot(dir, "status")).attempts).toHaveLength(0);
    }),
);

test("bare plan and run agree after a partial run, including approved generation", () =>
  withShot(async (dir) => {
    await shot(dir, "run", "guide");
    await approve(dir, 800);
    const plan = await shot(dir, "plan");
    const result = await shot(dir, "run");
    expect(plan.target).toBe(result.target);
    expect(plan.target).toBe("finish");
    expect(result.stages.finish.state).toBe("verified");
    expect((await shot(dir, "status")).attempts).toMatchObject([{ state: "succeeded" }]);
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
    await refused(dir, ["run", "generation"], /approval required/i);
    await approve(dir, 800);
    expect((await shot(dir, "run", "guide")).stages.guide.output).toBe(first.stages.guide.output);
    const after = await shot(dir, "resume");
    const status = await shot(dir, "status");
    expect(status.attempts).toEqual([]);
    expect(after.target).toBe("guide");
    expect(status.run).toMatchObject({ target: "guide", state: "complete" });
  }));

test("status retains published paths and attempts when the source is moved offline", () =>
  withShot(async (dir) => {
    await approve(dir, 800);
    const before = await shot(dir, "run", "generation");
    await rename(join(dir, "take.mov"), join(dir, "offline.mov"));
    const status = await shot(dir, "status");
    expect(status.inputError).toMatch(/source not found/i);
    expect(status.run).toMatchObject({ target: "generation", state: "complete" });
    expect(status.attempts).toMatchObject([{ state: "succeeded" }]);
    expect(status.stages.generation).toMatchObject({
      state: "stale",
      output: before.stages.generation.output,
    });
    await refused(dir, ["resume"], /source not found/i);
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

test("a grade edit keeps inference; a camera edit invalidates the guide and its descendants", () =>
  withShot(async (dir) => {
    await approve(dir, 800);
    const before = await shot(dir, "run");
    await writeFile(join(dir, "grade.json"), '{"exposure":1}');
    expect((await shot(dir, "plan")).stages).toMatchObject({
      generation: { state: "verified" },
      finish: { state: "stale" },
    });
    const graded = await shot(dir, "run");
    expect(graded.stages.generation.output).toBe(before.stages.generation.output);
    expect(graded.stages.finish.output).not.toBe(before.stages.finish.output);
    await writeFile(join(dir, graded.stages.guide.output), "lost guide bytes");
    const repaired = await shot(dir, "run");
    expect(repaired.stages.guide.output).not.toBe(graded.stages.guide.output);
    expect(repaired.stages.generation.output).toBe(graded.stages.generation.output);
    await writeFile(join(dir, "camera.blend"), "Different angle");
    expect((await shot(dir, "plan")).stages).toMatchObject({
      solve: { state: "verified" },
      guide: { state: "stale" },
      generation: { state: "stale" },
      finish: { state: "stale" },
    });
    await refused(dir, ["run"], /stale approval/i);
    expect(await readFile(join(dir, "grade.json"), "utf8")).toBe('{"exposure":1}');
    expect((await shot(dir, "status")).attempts).toHaveLength(1);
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

test("two $8 jobs cannot dispatch against $10, and a definite failure still charges the retry budget", () =>
  withShot(async (dir) => {
    await refused(dir, ["run", "generation"], /approval required/i);
    await approve(dir, 1000);
    const env = { SHOT_FIXTURE_DELAY: "generation", SHOT_FIXTURE_RESULT: "failed" };
    const first = start(dir, ["run", "generation"], env);
    const second = start(dir, ["run", "generation"], env);
    const results = await Promise.all([first.result, second.result]);
    expect(results.map(([, , stderr]) => stderr).join(" ")).toMatch(/another run/i);
    expect(results.map(([, , stderr]) => stderr).join(" ")).toMatch(/provider failed/i);
    await refused(dir, ["resume"], /ceiling exceeded/i);
    const status = await shot(dir, "status");
    expect(status.attempts).toMatchObject([{ costCents: 800, state: "failed" }]);
    expect(
      (await readdir(join(dir, ".shot"))).filter((name) => name.startsWith("dispatch-")),
    ).toHaveLength(1);
  }));

test("an unknown paid result pauses even with enough budget for a retry", () =>
  withShot(async (dir) => {
    await approve(dir, 2400);
    const [code, , stderr] = await start(dir, ["run", "generation"], {
      SHOT_FIXTURE_RESULT: "unknown",
    }).result;
    expect(code).not.toBe(0);
    expect(stderr).toMatch(/unknown provider status/i);
    await refused(dir, ["resume"], /unknown provider status/i);
    const status = await shot(dir, "status");
    expect(status.attempts).toMatchObject([{ costCents: 800, state: "unknown" }]);
    expect(
      (await readdir(join(dir, ".shot"))).filter((name) => name.startsWith("dispatch-")),
    ).toHaveLength(1);
  }));

test("a guide losing verification during generation blocks before any spend reservation", () =>
  withShot(async (dir) => {
    const before = await shot(dir, "run", "guide");
    await approve(dir, 800);
    const run = start(dir, ["run", "generation"], { SHOT_FIXTURE_DELAY: "generation" });
    try {
      await waitForStage(dir, "generation");
      await writeFile(join(dir, before.stages.guide.output), "damaged during generation");
      const [code, , stderr] = await run.result;
      expect(code).not.toBe(0);
      expect(stderr).toMatch(/dependency|dependencies/i);
      const status = await shot(dir, "status");
      expect(status.run.state).toBe("blocked");
      expect(status.attempts).toEqual([]);
      expect((await readdir(join(dir, ".shot"))).some((name) => name.startsWith("dispatch-"))).toBe(
        false,
      );
      expect((await shot(dir, "resume")).stages.generation.state).toBe("verified");
    } finally {
      await run.result;
    }
  }));

test("a different verified guide under the same stage inputs needs new spend approval", () =>
  withShot(async (dir) => {
    const before = await shot(dir, "run", "guide");
    await approve(dir, 800);
    const alternative = "Different content from a verified guide run";
    await writeFile(join(dir, before.stages.guide.output), alternative);
    const path = join(dir, "shot.json");
    const manifest = await Bun.file(path).json();
    manifest.verified.guide.outputHash = new Bun.CryptoHasher("sha256")
      .update(alternative)
      .digest("hex");
    await Bun.write(path, JSON.stringify(manifest));
    expect((await shot(dir, "plan")).stages.guide.state).toBe("verified");
    await refused(dir, ["run", "generation"], /stale approval/i);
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

test("resuming an already verified solve does not complete interrupted generation", () =>
  withShot(async (dir) => {
    const before = await shot(dir, "run", "guide");
    await approve(dir, 800);
    const run = start(dir, ["run", "generation"], { SHOT_FIXTURE_DELAY: "generation" }, true);
    try {
      await waitForStage(dir, "generation");
    } finally {
      run.child.kill("SIGKILL");
      expect((await run.result)[0]).toBe(137);
    }
    const solve = await shot(dir, "resume", "solve");
    expect(solve.stages.solve.output).toBe(before.stages.solve.output);
    expect((await shot(dir, "status")).run).toMatchObject({
      target: "generation",
      state: "interrupted",
    });
    expect(solve.target).toBe("solve");
    expect((await shot(dir, "resume")).stages.generation.state).toBe("verified");
  }));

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
