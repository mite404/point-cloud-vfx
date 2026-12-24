import { expect, test } from "bun:test";
import { chmod, copyFile, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fixtureHarness } from "../preflight/harness.fixture.ts";

const repo = join(import.meta.dir, "../..");
const scratch = join(repo, ".amp/in");
const revision = "0aebdee6384af74868c1ce392719bbe619a405ef";
const python = join(repo, ".venv/bin/python");
const realGit = Bun.which("git")!;
const realUv = Bun.which("uv")!;
const takeA = process.env.TEST_SOLVE_TAKE_A;

async function fixture(
  run: (dir: string, env: Record<string, string>) => Promise<void>,
  real = false,
) {
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(join(scratch, "solve-test-"));
  const vista = join(dir, "vista");
  const script = join(vista, "scripts/preprocess/recon_and_seg_single.py");
  const model = join(dir, "Pi3X");
  const bin = join(dir, "bin");
  const interpreter = join(bin, "vista-python");
  try {
    await Promise.all([
      fixtureHarness(join(dir, "harness")),
      mkdir(dirname(script), { recursive: true }),
      mkdir(join(vista, "utils/recon_and_seg"), { recursive: true }),
      mkdir(model),
      mkdir(bin),
      mkdir(join(dir, ".amp/in"), { recursive: true }),
    ]);
    expect(Bun.spawnSync([realGit, "init", "-q", dir]).exitCode).toBe(0);
    await Promise.all([
      copyFile(join(import.meta.dir, "fixture.py"), script),
      writeFile(join(vista, "utils/recon_and_seg/recon_pi3.py"), ""),
      writeFile(join(dir, ".gitignore"), "/.amp/in/\n"),
      writeFile(join(model, "model.safetensors"), "test only, never loaded"),
      writeFile(
        join(bin, "git"),
        `#!/bin/sh
if [ "$1" = -C ] && [ "$2" = "$VISTA4D_ROOT" ]; then
  case "$3" in rev-parse) echo ${revision};; status) ;; *) exit 2;; esac
else
  exec '${realGit}' "$@"
fi
`,
      ),
      writeFile(
        interpreter,
        `#!/bin/sh
case "$*" in
  *' --probe '*) printf 'probe\n' >> "$VISTA4D_ROOT/probe.log"; exit 0;;
esac
exec '${python}' "$@"
`,
      ),
    ]);
    await Promise.all([chmod(join(bin, "git"), 0o700), chmod(interpreter, 0o700)]);
    const source = join(dir, "take.mp4");
    if (real) {
      await copyFile(resolve(takeA!), source);
      const result = Bun.spawnSync(["sha256sum", source]);
      expect(result.stdout.toString().split(" ")[0]).toBe(
        "4bd91ddd539a1ea1c4996fc6c0b35afab4452375e1f0ba920d3f6da650f180df",
      );
    } else {
      const result = Bun.spawnSync([
        "ffmpeg",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=s=96x64:r=24",
        "-frames:v",
        "5",
        "-vf",
        "drawbox=x=18:y=12:w=20:h=24:color=white:t=fill:enable='eq(n,1)'",
        "-color_primaries",
        "bt709",
        "-color_trc",
        "bt709",
        "-colorspace",
        "bt709",
        "-c:v",
        "libx264",
        "-threads",
        "1",
        source,
      ]);
      if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    }
    await Bun.write(
      join(dir, "shot.json"),
      JSON.stringify({
        version: 1,
        source: "take.mp4",
        conform: real
          ? { startSeconds: 0, frameCount: 73 }
          : { startSeconds: 0, frameCount: 3, crop: { x: 8, y: 4, width: 72, height: 48 } },
      }),
    );
    await run(dir, {
      PATH: `${bin}:${process.env.PATH}`,
      VISTA4D_ROOT: vista,
      VISTA4D_PYTHON: interpreter,
      PI3X_CHECKPOINT: join(model, "model.safetensors"),
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function approve(dir: string, fromShot = false) {
  const approval = { licenseBasis: "test fixture", intendedUse: "no inference" };
  await Bun.write(
    join(dir, fromShot ? "." : "harness", ".amp/in/preflight-approvals.json"),
    JSON.stringify({
      vista4d: approval,
      pi3x: approval,
    }),
  );
}

function start(dir: string, env: Record<string, string>, action = "run", stage = "solve") {
  const child = Bun.spawn(
    [
      process.execPath,
      join(dir, "harness/src/shot/cli.ts"),
      action,
      dir,
      ...(action === "status" ? [] : [stage]),
    ],
    {
      cwd: dir,
      env: { ...process.env, ...env },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  return {
    child,
    result: Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]),
  };
}

async function shot(dir: string, env: Record<string, string>, action?: string, stage?: string) {
  const [code, stdout, stderr] = await start(dir, env, action, stage).result;
  if (code) throw new Error(stderr);
  return JSON.parse(stdout);
}

async function rejected(dir: string) {
  const dirs = (await readdir(join(dir, ".shot"))).filter((name) => name.startsWith("tmp-"));
  return dirs.map((name) => join(dir, ".shot", name));
}

async function verified(
  dir: string,
  env: Record<string, string>,
  frames: number,
  width: number,
  height: number,
  target = "solve",
) {
  const result = await shot(dir, env, "run", target);
  expect(result.stages[target].state).toBe("verified");
  const out = join(dir, result.stages.solve.output);
  const record = await Bun.file(out).json();
  expect(result.stages.solve.state).toBe("verified");
  expect(record).toMatchObject({
    frameCount: frames,
    vistaRevision: revision,
    plate: { width, height },
    solve: { width, height },
    pixelTransform: {
      crop: { x: 0, y: 0, width, height },
      scale: [1, 1],
      plateToSolve: [
        [1, 0, 0],
        [0, 1, 0],
        [0, 0, 1],
      ],
      solveToPlate: [
        [1, 0, 0],
        [0, 1, 0],
        [0, 0, 1],
      ],
    },
    scale: { units: "relative" },
    frames: Array.from({ length: frames }, (_, index) => ({ index, usableDepthFraction: 1 })),
  });
  const folder = dirname(out);
  const args = await Bun.file(join(folder, "fixture.json")).json();
  expect(args).toEqual({
    video_path: expect.stringMatching(/\/proc\/\d+\/fd\/\d+/),
    output_folder: expect.stringMatching(/\/proc\/\d+\/fd\/\d+/),
    pi3_model_id: dirname(env.PI3X_CHECKPOINT!),
    recon_method: "pi3",
    scene_scale: "1",
    height,
    width,
    num_frames: frames,
    pi3_pixel_limit: 255000,
    seg_keywords: [],
    pid: expect.any(Number),
    offline: "1",
  });
  expect((await readdir(join(folder, "depths"))).length).toBe(frames);
  const ordered = Bun.spawnSync([
    python,
    "-c",
    `import sys, numpy as np, OpenEXR
from pathlib import Path
p = Path(sys.argv[1]); c = np.load(p / 'cameras.npz')['cam_c2w']
for i in range(len(c)):
    with OpenEXR.File(str(p / 'depths' / f'{i:05}.exr')) as f:
        assert f.channels()['Y'].pixels[i % ${height}, 0] == i + 1
    assert c[i, 0, 3] == i * 0.25
`,
    folder,
  ]);
  expect(ordered.stderr.toString()).toBe("");
  expect(ordered.exitCode).toBe(0);
  return folder;
}

test(
  "solve checks exact plate settings, persists indexed geometry, and detects changed depth",
  () =>
    fixture(async (dir, env) => {
      await approve(dir);
      const folder = await verified(dir, env, 3, 72, 48, "guide");
      expect((await shot(dir, env)).stages.solve.output).toBe(
        `${folder.slice(dir.length + 1)}/result.json`,
      );
      const extra = join(folder, "depths/00003.exr");
      await copyFile(join(folder, "depths/00000.exr"), extra);
      const withExtra = (await shot(dir, env, "status")).stages;
      expect(withExtra.solve.state).toBe("stale");
      expect(withExtra.guide.state).toBe("stale");
      await rm(extra);
      expect((await shot(dir, env, "status")).stages.solve.state).toBe("verified");
      await writeFile(join(folder, "depths/00001.exr"), "changed");
      const { stages } = await shot(dir, env, "status");
      expect(stages.solve.state).toBe("stale");
      expect(stages.guide.state).toBe("stale");
    }),
  30_000,
);

test.each([
  ["121", /video.*frame 3.*expected 3/i],
  ["gap", /depth.*frame 1.*missing/i],
  ["extra", /depth.*frame 3.*unexpected/i],
  ["short", /video.*frame 2.*expected 3/i],
  ["size", /video.*frame 0.*72.*48/i],
  ["crop", /video.*frame 0.*plate pixels/i],
  ["duplicate", /video.*frame 1.*plate pixels/i],
  ["nan", /depth.*frame 1.*non-finite/i],
  ["unusable", /depth.*frame 1.*usable/i],
  ["focal", /camera.*frame 1.*focal/i],
  ["principal", /camera.*frame 1.*principal point.*36.*24/i],
  ["rotation", /camera.*frame 1.*rigid/i],
  ["pose-count", /camera.*frame 2.*cam_c2w/i],
  ["exit", /Vista4D.*22.*solve.log/i],
  ["network", /Vista4D.*23.*solve.log/i],
] as const)(
  "solve rejects %s and keeps its log and output",
  (mode, reason) =>
    fixture(async (dir, env) => {
      await approve(dir);
      const [code, , stderr] = await start(dir, { ...env, TEST_SOLVE_MODE: mode }).result;
      expect(code).not.toBe(0);
      expect(stderr).toMatch(reason);
      const [staging] = await rejected(dir);
      const log = await Bun.file(join(staging!, "solve.log")).text();
      expect(log).toContain("fixture started");
      if (mode === "network") expect(log).toContain("Network is unreachable");
      expect(await Bun.file(join(staging!, "fixture.json")).exists()).toBe(true);
      expect((await shot(dir, env, "status")).stages.solve.state).toBe("pending");
    }),
  30_000,
);

test(
  "guide reuses a verified solve without any runtime",
  () =>
    fixture(async (dir, env) => {
      await approve(dir);
      const before = await shot(dir, env);
      const noRuntime = { VISTA4D_ROOT: "", VISTA4D_PYTHON: "", PI3X_CHECKPOINT: "" };
      const after = await shot(dir, noRuntime, "run", "guide");
      expect(after.stages.solve).toEqual(before.stages.solve);
      expect(after.stages.guide.state).toBe("verified");
    }),
  30_000,
);

test(
  "solve records checkpoint bytes and refuses a mismatched requested hash",
  () =>
    fixture(async (dir, env) => {
      await approve(dir);
      const before = await shot(dir, env);
      const output = join(dir, before.stages.solve.output);
      const checkpointSha256 = Bun.spawnSync(["sha256sum", env.PI3X_CHECKPOINT!])
        .stdout.toString()
        .split(" ")[0];
      expect((await Bun.file(output).json()).settings.checkpointSha256).toBe(checkpointSha256);
      await writeFile(env.PI3X_CHECKPOINT!, "replacement at the same path");
      const manifest = Bun.file(join(dir, "shot.json"));
      await Bun.write(
        manifest,
        JSON.stringify({ ...(await manifest.json()), solve: { checkpointSha256 } }),
      );
      expect((await shot(dir, env, "status")).stages.solve.state).toBe("stale");
      const [code, , error] = await start(dir, env).result;
      expect(code).not.toBe(0);
      expect(error).toMatch(/checkpoint.*SHA-256/i);
      expect((await Bun.file(output).json()).settings.checkpointSha256).toBe(checkpointSha256);
    }),
  30_000,
);

test.each(["", "{}"])(
  "solve refuses incomplete validation evidence %j",
  (reply) =>
    fixture(async (dir, env) => {
      await approve(dir);
      const shim = join(dirname(env.VISTA4D_PYTHON!), "uv");
      await writeFile(
        shim,
        `#!/bin/sh
case "$*" in
  *'validate.py solve '*) printf '%s' '${reply}'; exit 0;;
esac
exec '${realUv}' "$@"
`,
        { mode: 0o700 },
      );
      const [code, , error] = await start(dir, env).result;
      expect(code).not.toBe(0);
      expect(error).toMatch(/incomplete validation evidence/i);
      expect((await shot(dir, env, "status")).stages.solve.state).toBe("pending");
    }),
  30_000,
);

test(
  "solve blocks before importing Vista4D if an offline network namespace is unavailable",
  () =>
    fixture(async (dir, env) => {
      await approve(dir);
      await writeFile(join(dirname(env.VISTA4D_PYTHON!), "unshare"), "#!/bin/sh\nexit 1\n", {
        mode: 0o700,
      });
      const [code, , error] = await start(dir, env).result;
      expect(code).not.toBe(0);
      expect(error).toMatch(/offline network namespace/i);
      expect(await Bun.file(join(env.VISTA4D_ROOT!, "probe.log")).exists()).toBe(false);
    }),
  30_000,
);

test(
  "unapproved solve never starts Vista4D Python; a non-Pi3X folder still blocks",
  () =>
    fixture(async (dir, env) => {
      const [code, , stderr] = await start(dir, env).result;
      expect(code).not.toBe(0);
      expect(stderr).toMatch(/No Vista4D approval.*No Pi3X approval/);
      expect(await Bun.file(join(env.VISTA4D_ROOT!, "probe.log")).exists()).toBe(false);
      expect((await shot(dir, env, "status")).run.state).toBe("blocked");
      await approve(dir);
      const wrong = join(dir, "Pi3", "model.safetensors");
      await mkdir(dirname(wrong));
      await copyFile(env.PI3X_CHECKPOINT!, wrong);
      const [wrongCode, , wrongError] = await start(
        dir,
        { ...env, PI3X_CHECKPOINT: wrong },
        "resume",
      ).result;
      expect(wrongCode).not.toBe(0);
      expect(wrongError).toMatch(/folder.*end.*Pi3X/i);
      expect(await Bun.file(join(env.VISTA4D_ROOT!, "probe.log")).exists()).toBe(false);
    }),
  30_000,
);

test(
  "a shot repository cannot grant permission to the harness",
  () =>
    fixture(async (dir, env) => {
      await approve(dir, true);
      const [code, , error] = await start(dir, env).result;
      expect(code).not.toBe(0);
      expect(error).toMatch(/No Vista4D approval.*No Pi3X approval/);
      expect(await Bun.file(join(env.VISTA4D_ROOT!, "probe.log")).exists()).toBe(false);
      await rm(join(dir, ".gitignore"));
      await approve(dir);
      expect((await shot(dir, env, "resume")).stages.solve.state).toBe("verified");
    }),
  30_000,
);

async function waitForSolver(dir: string) {
  for (let i = 0; i < 200; i++) {
    for (const candidate of await rejected(dir).catch(() => [])) {
      const args = await Bun.file(join(candidate, "fixture.json"))
        .json()
        .catch(() => undefined);
      if (typeof args?.pid === "number") return args.pid as number;
    }
    await Bun.sleep(20);
  }
  throw new Error("Solver did not start");
}

async function solverAlive(pid: number) {
  const stat = await Bun.file(`/proc/${pid}/stat`)
    .text()
    .catch(() => "");
  const state = stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3);
  return state !== "" && state !== "Z" && state !== "X";
}

test(
  "killing the runner stops its working solver before resume",
  () =>
    fixture(async (dir, env) => {
      await approve(dir);
      const run = start(dir, { ...env, TEST_SOLVE_MODE: "wait" });
      let pid: number | undefined;
      try {
        pid = await waitForSolver(dir);
        expect(await solverAlive(pid)).toBe(true);
        run.child.kill("SIGKILL");
        expect((await run.result)[0]).toBe(137);
        for (let i = 0; i < 50 && (await solverAlive(pid)); i++) await Bun.sleep(20);
        expect(await solverAlive(pid)).toBe(false);
        expect((await shot(dir, env, "resume")).stages.solve.state).toBe("verified");
      } finally {
        run.child.kill("SIGKILL");
        if (pid && (await solverAlive(pid))) process.kill(pid, "SIGKILL");
        await run.result;
      }
    }),
  30_000,
);

test(
  "solve preflight needs no SAM3, Blender or ComfyUI",
  () =>
    fixture(async (dir, env) => {
      await approve(dir);
      const child = Bun.spawn(
        [process.execPath, join(dir, "harness/scripts/preflight.ts"), "--stage=solve", "--json"],
        {
          cwd: dir,
          env: { ...process.env, ...env },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [code, output, error] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      expect(error).toBe("");
      expect(code).toBe(0);
      expect(JSON.parse(output)).toMatchObject({ stages: { solve: { status: "ready" } } });
    }),
  30_000,
);

test(
  "an interrupted measured solve leaves the last verified solve intact; resume reruns",
  () =>
    fixture(async (dir, env) => {
      await approve(dir);
      const folder = await verified(dir, env, 3, 72, 48);
      const manifest = Bun.file(join(dir, "shot.json"));
      await Bun.write(
        manifest,
        JSON.stringify({ ...(await manifest.json()), solve: { metersPerUnit: 2.5 } }),
      );
      const run = start(dir, { ...env, TEST_SOLVE_MODE: "wait" });
      let killed = false;
      try {
        for (let i = 0; i < 200 && !killed; i++) {
          for (const candidate of await rejected(dir)) {
            const args = Bun.file(join(candidate, "fixture.json"));
            if (!(await args.exists())) continue;
            const { pid } = await args.json();
            process.kill(pid, "SIGKILL");
            killed = true;
          }
          if (!killed) await Bun.sleep(20);
        }
        expect(killed).toBe(true);
        expect((await run.result)[0]).not.toBe(0);
        const status = await shot(dir, env, "status");
        expect(status.stages.solve).toMatchObject({
          state: "stale",
          output: `${folder.slice(dir.length + 1)}/result.json`,
        });
        expect((await Bun.file(join(folder, "result.json")).json()).scale.units).toBe("relative");
        const after = await shot(dir, env, "resume");
        expect(after.stages.solve.state).toBe("verified");
        expect(after.stages.solve.output).not.toBe(status.stages.solve.output);
        const next = join(dir, after.stages.solve.output);
        expect((await Bun.file(next).json()).scale).toEqual({
          units: "metres",
          metersPerUnit: 2.5,
        });
        expect((await Bun.file(join(dirname(next), "fixture.json")).json()).scene_scale).toBe(
          "2.5",
        );
      } finally {
        if (!killed) run.child.kill("SIGKILL");
        await run.result;
      }
    }),
  30_000,
);

test.skipIf(!takeA)(
  "Take A's pinned 73-frame conform runs through solve without trimming or resizing",
  () =>
    fixture(async (dir, env) => {
      await approve(dir);
      await verified(dir, env, 73, 1920, 1080);
    }, true),
  120_000,
);
