import { expect, test } from "bun:test";
import { chmod, copyFile, cp, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fixtureHarness } from "../preflight/harness.fixture.ts";

const repo = join(import.meta.dir, "../..");
const scratch = join(repo, ".amp/in");
const revision = "0aebdee6384af74868c1ce392719bbe619a405ef";
const python = join(repo, ".venv/bin/python");
const realGit = Bun.which("git")!;
const realUv = Bun.which("uv")!;
const takeA = process.env.TEST_SOLVE_TAKE_A;
const previewEvidence = process.env.TEST_TAKE_A_PREVIEW;

async function fixture(
  run: (dir: string, env: Record<string, string>) => Promise<void>,
  real = false,
  evidence?: string,
) {
  const parent = evidence ?? scratch;
  await mkdir(parent, { recursive: true });
  const dir = await mkdtemp(join(parent, "solve-test-"));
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
        [
          "drawbox=x=20:y=12:w=10:h=27:color=white:t=fill:enable='eq(n,0)'",
          "drawbox=x=47:y=12:w=10:h=27:color=white:t=fill:enable='eq(n,2)'",
          "drawbox=x=8:y=24:w=72:h=3:color=black:t=fill",
        ].join(","),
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
    if (evidence) console.log(`Reusable Take A shot: ${dir}`);
    else await rm(dir, { recursive: true, force: true });
  }
}

async function approve(dir: string, fromShot = false, sam3 = false) {
  const approval = { licenseBasis: "test fixture", intendedUse: "no inference" };
  await Bun.write(
    join(dir, fromShot ? "." : "harness", ".amp/in/preflight-approvals.json"),
    JSON.stringify({
      vista4d: approval,
      pi3x: approval,
      ...(sam3 ? { sam3: { ...approval, checkpointAccess: true } } : {}),
    }),
  );
}

function start(dir: string, env: NodeJS.ProcessEnv, action = "run", stage = "solve") {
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

async function shot(dir: string, env: NodeJS.ProcessEnv, action?: string, stage?: string) {
  const [code, stdout, stderr] = await start(dir, env, action, stage).result;
  if (code) throw new Error(stderr);
  return JSON.parse(stdout);
}

async function reviewGuide(dir: string, env: Record<string, string>) {
  const { stages } = await shot(dir, env, "run", "coverage");
  const path = join(dir, "shot.json");
  const manifest = await Bun.file(path).json();
  manifest.sceneApproval = { inputHash: stages.guide.inputHash, approvedBy: "fixture artist" };
  await Bun.write(path, JSON.stringify(manifest));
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

async function artistMattes(dir: string) {
  for (const kind of ["subject", "sky"])
    await mkdir(join(dir, "mattes", kind), { recursive: true });
  const result = Bun.spawnSync([
    python,
    "-c",
    `
import cv2, numpy as np, sys
from pathlib import Path
p = Path(sys.argv[1]) / 'mattes'
for i, x in enumerate([12, None, 39]):
    subject = np.zeros((48, 72), np.uint8)
    if x is not None:
        subject[8:35, x:x+10] = 255
        subject[20:23, :] = 0
        subject[8, x] = 127
        subject[8, x+1] = 128
    sky = np.zeros_like(subject)
    sky[:10, :] = 255
    assert cv2.imwrite(str(p / 'subject' / f'{i:05}.png'), subject)
    assert cv2.imwrite(str(p / 'sky' / f'{i:05}.png'), sky)
`,
    dir,
  ]);
  expect(result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
}

test(
  "complete mattes resolve overlap and preserve the rail without SAM3, then edits stale only masks onward",
  () =>
    fixture(async (dir, env) => {
      await approve(dir);
      const solve = await shot(dir, env);
      const original = await Bun.file(join(dir, solve.stages.solve.output)).bytes();
      await artistMattes(dir);
      const artist = join(dir, "mattes/subject/00002.png");
      const previous = await Bun.file(artist).bytes();
      await reviewGuide(dir, {});
      const before = await shot(dir, {}, "run", "guide");
      expect(before.stages.masks.state).toBe("verified");
      expect(before.stages.cloud.state).toBe("verified");
      const cloud = dirname(join(dir, before.stages.cloud.output));
      const extraPointFile = join(cloud, "subject/00003-xyz.npy");
      await Bun.write(extraPointFile, "extra");
      expect((await shot(dir, {}, "status")).stages.cloud.state).toBe("stale");
      await rm(extraPointFile);
      const reportPath = join(dir, before.stages.masks.output);
      expect(await Bun.file(reportPath).json()).toMatchObject({
        noSubject: [1],
        suddenAreaChange: [1, 2],
        artistFrames: [0, 1, 2],
        overlapPixels: 38,
        frames: [{ subject: "artist", sky: "artist" }, {}, {}],
      });
      const out = dirname(reportPath);
      for (const layer of ["subject", "sky", "overlays"]) {
        const extra = join(out, layer, "00003.png");
        await copyFile(join(out, layer, "00000.png"), extra);
        const extraFrame = (await shot(dir, {}, "status")).stages;
        expect(extraFrame.masks.state).toBe("stale");
        expect(extraFrame.guide.state).toBe("stale");
        expect(extraFrame.solve).toEqual(solve.stages.solve);
        await rm(extra);
        expect((await shot(dir, {}, "status")).stages.masks.state).toBe("verified");
      }
      const pixels = Bun.spawnSync([
        python,
        "-c",
        `
import cv2, numpy as np, sys
from pathlib import Path
p = Path(sys.argv[1])
plate = cv2.VideoCapture(sys.argv[2])
for i, x in enumerate([12, None, 39]):
    subject = cv2.imread(str(p / 'subject' / f'{i:05}.png'), -1)
    sky = cv2.imread(str(p / 'sky' / f'{i:05}.png'), -1)
    overlay = cv2.imread(str(p / 'overlays' / f'{i:05}.png'))
    assert subject.shape == sky.shape == (48,72)
    assert not (subject[20:23] | sky[20:23]).any()
    assert not (subject & sky).any()
    assert np.count_nonzero(subject) == (239 if x is not None else 0)
    if x is not None:
        assert subject[8, x] == 0 and subject[8, x+1] == 255
        assert tuple(overlay[8, x+1]) == (0, 255, 255)
    assert tuple(overlay[9, 1]) == (255, 255, 0)
    ok, picture = plate.read()
    assert ok
    assert tuple(picture[15, [17, 44]].min(axis=1) > 235) == (
        (True, False), (False, False), (False, True)
    )[i]
    assert np.array_equal(overlay[15, [17, 44]], picture[15, [17, 44]]), (i, 'figure')
    assert np.array_equal(overlay[21, [17, 44]], picture[21, [17, 44]]), (i, 'rail')
`,
        out,
        join(dir, dirname(solve.stages.prepare.output), "plate.mov"),
      ]);
      expect(pixels.stderr.toString()).toBe("");
      expect(pixels.exitCode).toBe(0);
      expect(await Bun.file(artist).bytes()).toEqual(previous);
      await copyFile(join(dir, "mattes/subject/00001.png"), artist);
      const stale = await shot(dir, {}, "status");
      expect(stale.stages.solve).toEqual(solve.stages.solve);
      expect(stale.stages.masks.state).toBe("stale");
      expect(stale.stages.cloud.state).toBe("stale");
      expect(stale.stages.guide.state).toBe("stale");
      const after = await shot(dir, {}, "run", "cloud");
      expect(after.stages.solve).toEqual(solve.stages.solve);
      expect(after.stages.cloud.state).toBe("verified");
      expect(after.stages.cloud.output).not.toBe(before.stages.cloud.output);
      const nextCloud = await Bun.file(join(dir, after.stages.cloud.output)).json();
      expect(nextCloud.subjectCounts[2]).toBe(0);
      expect(await Bun.file(join(dir, solve.stages.solve.output)).bytes()).toEqual(original);
      const next = dirname(join(dir, after.stages.masks.output));
      for (const index of ["00000", "00001", "00002"]) {
        const file = `subject/${index}.png`;
        const oldBytes = await Bun.file(join(out, file)).bytes();
        const newBytes = await Bun.file(join(next, file)).bytes();
        expect(Buffer.from(oldBytes).equals(newBytes)).toBe(index !== "00002");
      }
      const manifestPath = join(dir, "shot.json");
      const manifest = await Bun.file(manifestPath).json();
      manifest.conform.frameCount = 2 ** 32;
      await Bun.write(manifestPath, JSON.stringify(manifest));
      expect((await shot(dir, {}, "status")).stages.masks).toMatchObject({ state: "stale" });
    }),
  30_000,
);

test(
  "partial mattes use offline SAM3 on the solved frames, and adding, editing and deleting a correction is reversible",
  () =>
    fixture(async (dir, env) => {
      await approve(dir);
      await shot(dir, env);
      const checkpoint = join(dir, "sam3.pt");
      const samEnv = { ...env, SAM3_CHECKPOINT: checkpoint };
      const [blocked, , reason] = await start(dir, samEnv, "run", "masks").result;
      expect(blocked).not.toBe(0);
      expect(reason).toMatch(/No SAM3 approval.*sam3\.pt/i);
      expect((await shot(dir, samEnv, "status")).run.state).toBe("blocked");
      await approve(dir, false, true);
      await Bun.write(checkpoint, "fixture, never loaded");
      const manifest = Bun.file(join(dir, "shot.json"));
      await Bun.write(
        manifest,
        JSON.stringify({ ...(await manifest.json()), masks: { keywords: ["dancer", "coat"] } }),
      );
      const upstream = join(env.VISTA4D_ROOT!, "utils/recon_and_seg/seg_sam3_official.py");
      await Bun.write(
        upstream,
        `
import os
import numpy as np
def build_sam3_video_predictor(checkpoint_path, gpus_to_use):
    assert open(checkpoint_path).read() == 'fixture, never loaded'
    assert gpus_to_use == [0]
    assert os.environ['HF_HUB_OFFLINE'] == '1'
    return None
def run_sam3_video(frames, predictor, keywords):
    assert frames.shape == (3, 48, 72, 3)
    left_and_right = (frames[:, 15, [17, 44]].min(axis=2) > 235).tolist()
    assert left_and_right == [[True, False], [False, False], [False, True]], left_and_right
    masks = np.zeros(frames.shape[:3], dtype=bool)
    if keywords == ['dancer', 'coat']:
        masks[0, 8:16, 13:22] = True
        masks[2, 10:17, 36:44] = True
    else:
        assert keywords == ['sky']
        masks[:, :10] = True
    return masks, []
`,
      );
      await Bun.write(
        join(env.VISTA4D_ROOT!, "torch.py"),
        "class cuda:\n    current_device = staticmethod(lambda: 0)\n    is_available = staticmethod(lambda: True)\n",
      );
      const initial = await shot(dir, samEnv, "resume", "masks");
      const out = dirname(join(dir, initial.stages.masks.output));
      const name = "subject/00001.png";
      const baseline = await Bun.file(join(out, name)).bytes();
      await mkdir(join(dir, "mattes", "subject"), { recursive: true });
      const correction = join(dir, "mattes", name);
      for (const source of ["00000.png", "00002.png", null]) {
        if (source) await copyFile(join(out, "subject", source), correction);
        else await rm(correction);
        expect((await shot(dir, samEnv, "status")).stages.masks.state).toBe("stale");
        const next = await shot(dir, samEnv, "run", "masks");
        const report = join(dir, next.stages.masks.output);
        expect((await Bun.file(report).json()).frames[1].subject).toBe(
          source ? "artist" : "generated",
        );
        const bytes = await Bun.file(join(dirname(report), name)).bytes();
        expect(Buffer.from(bytes).equals(baseline)).toBe(!source);
      }
    }),
  30_000,
);

test(
  "invalid artist files are refused by name before segmentation",
  () =>
    fixture(async (dir, env) => {
      await approve(dir);
      await shot(dir, env);
      await artistMattes(dir);
      const folder = join(dir, "mattes/subject");
      const original = await Bun.file(join(folder, "00001.png")).bytes();
      const oversized = join(folder, "00001.png");
      const padded = new Uint8Array(100_000);
      padded.set(original);
      await writeFile(oversized, padded);
      const [oversizedCode, , oversizedError] = await start(dir, {}, "run", "masks").result;
      expect(oversizedCode).toBe(1);
      expect(oversizedError).toMatch(/mattes\/subject\/00001\.png.*encoded size limit/i);
      const rejected = await shot(dir, {}, "status");
      expect(rejected.stages.masks).toMatchObject({ state: "pending" });
      expect(rejected.stages.masks.output).toBeUndefined();
      expect(await Bun.file(oversized).bytes()).toEqual(padded);
      await writeFile(oversized, original);
      const invalid = [
        ["00003.png", original, /unknown.*mattes\/subject\/00003\.png/i],
        ["00001.png", "broken image", /mattes\/subject\/00001\.png.*8-bit grayscale PNG/i],
      ] as const;
      for (const [name, bytes, expected] of invalid) {
        const path = join(folder, name);
        await Bun.write(path, bytes);
        const [code, , error] = await start(dir, {}, "run", "masks").result;
        expect(code).not.toBe(0);
        expect(error).toMatch(expected);
        await rm(path);
      }
      const invalidImage = Bun.spawnSync([
        python,
        "-c",
        `
import cv2, numpy as np, sys
from pathlib import Path
folder = Path(sys.argv[1])
assert cv2.imwrite(str(folder / '00000.png'), np.zeros((48, 72, 3), np.uint8))
assert cv2.imwrite(str(folder / '00001.png'), np.zeros((47, 72), np.uint8))
`,
        folder,
      ]);
      expect(invalidImage.exitCode).toBe(0);
      for (const [index, reason] of [
        ["00000", "an 8-bit grayscale PNG"],
        ["00001", "72x48 pixels"],
      ]) {
        const [code, , error] = await start(dir, {}, "run", "masks").result;
        expect(code).not.toBe(0);
        expect(error).toContain(`mattes/subject/${index}.png: expected ${reason}`);
        await copyFile(join(dir, "mattes/sky", `${index}.png`), join(folder, `${index}.png`));
      }
      await rm(join(folder, "00001.png"));
      const [code, , error] = await start(dir, {}, "run", "masks").result;
      expect(code).not.toBe(0);
      expect(error).toContain("mattes/subject/00001.png");
      expect((await shot(dir, {}, "status")).run.state).toBe("blocked");
    }),
  30_000,
);

test(
  "solve checks exact plate settings, persists indexed geometry, and detects changed depth",
  () =>
    fixture(async (dir, env) => {
      await approve(dir);
      await artistMattes(dir);
      await reviewGuide(dir, env);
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

test.each([
  ["late", /video.*frame 1.*plate pixels/i],
  ["colour", /video.*frame 0.*plate pixels/i],
] as const)(
  "solve rejects a small moving subject with a %s fault, then accepts the right video",
  (mode, reason) =>
    fixture(async (dir, env) => {
      await approve(dir);
      const source = Bun.spawnSync([
        "ffmpeg",
        "-v",
        "error",
        "-y",
        "-f",
        "lavfi",
        "-i",
        "color=gray:s=640x360:r=24",
        "-f",
        "lavfi",
        "-i",
        "color=white:s=20x20:r=24",
        "-filter_complex",
        "overlay=x=100+4*n:y=96",
        "-frames:v",
        "5",
        "-color_primaries",
        "bt709",
        "-color_trc",
        "bt709",
        "-colorspace",
        "bt709",
        "-c:v",
        "libx264",
        join(dir, "take.mp4"),
      ]);
      expect(source.stderr.toString()).toBe("");
      await Bun.write(
        join(dir, "shot.json"),
        JSON.stringify({
          version: 1,
          source: "take.mp4",
          conform: { startSeconds: 0, frameCount: 3 },
        }),
      );
      const [code, , error] = await start(dir, { ...env, TEST_SOLVE_MODE: mode }).result;
      expect(code).not.toBe(0);
      expect(error).toMatch(reason);
      expect((await shot(dir, env, "resume")).stages.solve.state).toBe("verified");
    }),
  30_000,
);

test(
  "guide reuses a verified solve without any runtime",
  () =>
    fixture(async (dir, env) => {
      await approve(dir);
      const before = await shot(dir, env);
      await artistMattes(dir);
      const noRuntime = { VISTA4D_ROOT: "", VISTA4D_PYTHON: "", PI3X_CHECKPOINT: "" };
      await reviewGuide(dir, noRuntime);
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

test(
  "a Mac solve is accepted without a local runtime, but only for this plate and once approved",
  () =>
    fixture(async (dir, env) => {
      const prepared = await shot(dir, env, "run", "prepare");
      const plate = join(dir, dirname(prepared.stages.prepare.output), "plate.mov");
      const folder = join(dir, "mac");
      await mkdir(folder);
      const make = Bun.spawnSync(
        [
          python,
          "-B",
          "-c",
          `import runpy, sys, types
from pathlib import Path
sys.modules["torch"] = types.ModuleType("torch")  # The receipt needs no model.
mac = runpy.run_path(sys.argv[1])
root, model, plate, out = map(Path, sys.argv[2:])
size = {"num_frames": 3, "width": 72, "height": 48}
sys.argv = mac["command"](root, model, plate, out, size)
runpy.run_path(sys.argv[0], run_name="__main__")
mac["write_receipt"](root, model, plate, out)
`,
          join(import.meta.dir, "mac.py"),
          env.VISTA4D_ROOT!,
          dirname(env.PI3X_CHECKPOINT!),
          plate,
          folder,
        ],
        { env: { ...process.env, ...env } },
      );
      expect(make.stderr.toString()).toBe("");
      const mac = { PATH: env.PATH!, PI3X_SOLVE: folder, VISTA4D_ROOT: "", PI3X_CHECKPOINT: "" };
      const refused = async (reason: RegExp) => {
        const [code, , error] = await start(dir, mac, "resume").result;
        expect(code).not.toBe(0);
        expect(error).toMatch(reason);
      };
      await refused(/No Vista4D approval.*No Pi3X approval/);
      await approve(dir);
      const receipt = join(folder, "mac-solve.json");
      const original = await Bun.file(receipt).json();
      await Bun.write(receipt, JSON.stringify({ ...original, plateSha256: "0".repeat(64) }));
      await refused(/different prepared plate/);
      await Bun.write(receipt, JSON.stringify(original));
      const { stages } = await shot(dir, mac, "resume");
      expect(stages.solve.state).toBe("verified");
      const record = await Bun.file(join(dir, stages.solve.output)).json();
      expect(record.settings).toMatchObject({
        device: "mps",
        checkpointSha256: Bun.spawnSync(["sha256sum", env.PI3X_CHECKPOINT!])
          .stdout.toString()
          .split(" ")[0],
      });
      expect(await Bun.file(join(env.VISTA4D_ROOT!, "probe.log")).exists()).toBe(false);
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

async function interruptCoverage(dir: string, env: Record<string, string>) {
  const interrupted = start(dir, { ...env, SHOT_FIXTURE_DELAY: "coverage" }, "run", "coverage");
  const deadline = Date.now() + 120_000;
  try {
    await Bun.sleep(100);
    while (Date.now() < deadline) {
      if (interrupted.child.exitCode !== null) throw new Error((await interrupted.result)[2]);
      const entries = await readdir(join(dir, ".shot"));
      for (const entry of entries.filter((name) => name.startsWith("tmp-"))) {
        if (await Bun.file(join(dir, ".shot", entry, "coverage.png")).exists()) return;
      }
      await Bun.sleep(40);
    }
    throw new Error("Timed out waiting for coverage checkpoint");
  } finally {
    interrupted.child.kill("SIGKILL");
    await interrupted.result;
  }
}

test.skipIf(!process.env.COMFYUI_URL)(
  "synthetic guide to master removes local bars and regrades offline",
  () =>
    fixture(async (dir, env) => {
      const config = Bun.file(join(dir, "shot.json"));
      const update = async (values: object) =>
        Bun.write(config, JSON.stringify({ ...(await config.json()), ...values }));
      await approve(dir);
      await artistMattes(dir);
      await update({
        guide: { holeColour: [248, 16, 208] },
        standIn: { width: 72, height: 72, frameCount: 3 },
        repair: [
          {
            id: "fixture",
            type: "retain native",
            likelyStage: "guide",
            firstFrame: 0,
            lastFrame: 0,
            matte: "unused",
            feather: 0,
            decision: "decline",
          },
        ],
      });
      await reviewGuide(dir, env);
      await shot(dir, env, "run", "guide");
      const planned = await shot(dir, env, "plan", "generation");
      await update({
        approval: { inputHash: planned.stages.generation.inputHash, ceilingCents: 0 },
      });
      const generated = await shot(dir, env, "run", "generation");
      const repaired = await shot(dir, env, "run", "repair");
      const native = join(dir, generated.stages.generation.output, "../frames");
      const approved = join(dir, "approved");
      await mkdir(approved);
      for (let i = 0; i < 3; i++)
        await copyFile(join(native, `0000${i + 1}.png`), join(approved, `0000${i}.png`));
      await update({
        upscale: { frames: "approved" },
        finishNotes: {
          standIns: ["Synthetic solve and mattes"],
          generatedRegions: [],
          aiAssistance: [],
          origin: { stage: "generation", outputHash: generated.stages.generation.outputHash },
        },
      });
      const grade = join(dir, "grade.json");
      await Bun.write(grade, "{}\n");
      const finished = await shot(dir, env, "run", "finish");
      const readPixels = (path: string) => {
        const decoded = Bun.spawnSync([
          "ffmpeg",
          "-v",
          "error",
          "-threads",
          "1",
          "-i",
          path,
          "-frames:v",
          "1",
          "-pix_fmt",
          "rgb24",
          "-threads",
          "1",
          "-f",
          "rawvideo",
          "-",
        ]);
        expect(decoded.exitCode).toBe(0);
        return decoded.stdout;
      };
      const raw = readPixels(join(native, "00001.png"));
      const master = readPixels(join(dir, finished.stages.finish.output, "../preview-master.mov"));
      const report = await Bun.file(join(dir, finished.stages.finish.output)).json();
      const offline = { ...env, COMFYUI_URL: undefined };
      const before = await shot(dir, offline, "status");
      expect.soft(before.delivery).toBe("preview");
      expect.soft(report.upscale.crop).toEqual({ x: 0, y: 12, width: 72, height: 48 });
      for (const [y, inputY] of [
        [0, 12],
        [47, 59],
      ] as const) {
        const byte = (y * 72 + 4) * 3;
        const inputByte = (inputY * 72 + 4) * 3;
        expect.soft(Math.abs(master[byte]! - raw[inputByte]!)).toBeLessThan(18);
        expect.soft(Math.abs(master[byte + 2]! - raw[inputByte + 2]!)).toBeLessThan(18);
      }
      // Guide frames are sRGB and the master is BT.709: code 53 in one is code 37 in the other.
      const patch = (23 * 72 + 36) * 3;
      expect.soft(Math.abs(raw[patch + 12 * 72 * 3]! - 53)).toBeLessThan(4);
      expect.soft(Math.abs(master[patch]! - 37)).toBeLessThan(6);
      await Bun.write(grade, '{"brightness":0.1}\n');
      const regraded = await shot(dir, offline, "run", "finish");
      expect(regraded.delivery).toBe("preview");
      expect(regraded.stages.finish.output).not.toBe(finished.stages.finish.output);
      expect(regraded.stages.upscale.output).toBe(finished.stages.upscale.output);
      expect(regraded.stages.repair.output).toBe(repaired.stages.repair.output);
      expect((await shot(dir, offline, "status")).attempts).toEqual(before.attempts);

      const override = Bun.spawnSync([
        "ffmpeg",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "color=blue:s=72x48:r=24",
        "-frames:v",
        "3",
        "-threads",
        "1",
        join(dir, "override.mp4"),
      ]);
      expect(override.exitCode).toBe(0);
      const original = await config.json();
      await update({ standIn: { ...original.standIn, guide: "override.mp4" } });
      const overridePlan = await shot(dir, env, "plan", "generation");
      const { inputHash } = overridePlan.stages.generation;
      await update({ approval: { inputHash, ceilingCents: 0 } });
      const other = await shot(dir, env, "run", "generation");
      expect(other.stages.guide.state).toBe("verified");
      expect(other.stages.guide.output).toBe(finished.stages.guide.output);
      const shifted = join(dir, other.stages.generation.output, "../frames");
      for (let i = 0; i < 3; i++)
        await copyFile(join(shifted, `0000${i + 1}.png`), join(approved, `0000${i}.png`));
      await update({
        finishNotes: {
          ...original.finishNotes,
          origin: { stage: "generation", outputHash: other.stages.generation.outputHash },
        },
      });
      await expect(shot(dir, env, "run", "finish")).rejects.toThrow(/verified shot guide/i);
      expect((await shot(dir, env, "status")).delivery).toBeUndefined();
    }),
  120_000,
);

// One box covers the dancer in every frame. src/solve/fixture.py puts the same box at depth 2.
async function takeAMattes(dir: string) {
  const drawn = Bun.spawnSync([
    python,
    "-c",
    `
import cv2, numpy as np, sys
from pathlib import Path
for kind in ('subject', 'sky'):
    folder = Path(sys.argv[1]) / 'mattes' / kind
    folder.mkdir(parents=True)
    matte = np.zeros((1080, 1920), np.uint8)
    if kind == 'subject':
        matte[420:770, 790:1000] = 255
    for i in range(73):
        assert cv2.imwrite(str(folder / f'{i:05}.png'), matte)
`,
    dir,
  ]);
  expect(drawn.stderr.toString()).toBe("");
  expect(drawn.exitCode).toBe(0);
}

// The verify-shot judge fails when a guide or master does not look like the plate, frame for frame.
function judge(dir: string, result: string, plate: string, sheet: string) {
  const judged = Bun.spawnSync(
    [
      python,
      "-B",
      ".agents/skills/verify-shot/scripts/take_a.py",
      "judge",
      join(dir, result),
      join(dir, plate, "../plate.mov"),
      join(dir, sheet),
    ],
    { cwd: repo, env: { ...process.env, PYTHONPATH: repo } },
  );
  const report = judged.stdout.toString();
  if (judged.exitCode !== 0) throw new Error(report + judged.stderr.toString());
  return JSON.parse(report);
}

async function finishTakeA(dir: string, env: Record<string, string>) {
  await takeAMattes(dir);
  const config = Bun.file(join(dir, "shot.json"));
  const update = async (values: object) =>
    Bun.write(config, JSON.stringify({ ...(await config.json()), ...values }));
  const url = new URL(process.env.COMFYUI_URL ?? "http://127.0.0.1:8188");
  if (url.hostname !== "127.0.0.1") throw new Error("Take A preview requires loopback ComfyUI.");
  const system = await fetch(new URL("/system_stats", url)).then((res) => res.json());
  await update({
    guide: { percentage: 40 },
    standIn: { width: 768, height: 432, frameCount: 73 },
    repair: [
      {
        id: "rehearsal",
        type: "unverified fixture geometry",
        likelyStage: "solve",
        firstFrame: 0,
        lastFrame: 0,
        matte: "unused",
        feather: 0,
        decision: "decline",
      },
    ],
    finishNotes: {
      standIns: [
        "Made-up depth: a flat set at 4 units, one box around the dancer at 2 and a measured push-in",
        "One box matte covers the dancer in every frame; all sky mattes are empty",
        "Regional repair declined on made-up geometry",
        "Lanczos control upscale without a model",
      ],
      generatedRegions: [],
      aiAssistance: [
        "Amp assisted with the implementation and rehearsal; no inference generated the preview pixels or audio",
      ],
    },
  });
  const before = await shot(dir, env, "run", "scene");
  await interruptCoverage(dir, env);
  expect((await shot(dir, env, "status")).run.state).toBe("interrupted");
  const reviewed = await shot(dir, env, "resume", "coverage");
  for (const stage of ["prepare", "solve", "masks", "cloud", "scene"])
    expect(reviewed.stages[stage].output).toBe(before.stages[stage].output);
  await update({
    sceneApproval: {
      inputHash: reviewed.stages.guide.inputHash,
      approvedBy: "Take A fixture review",
    },
  });
  const guide = await shot(dir, env, "run", "guide");
  const plate = guide.stages.prepare.output;
  const judgedGuide = judge(dir, join(guide.stages.guide.output, "../frames"), plate, "guide.jpg");
  const paired = await shot(dir, env, "run", "pair");
  const pair = await Bun.file(join(dir, paired.stages.pair.output)).json();
  expect(pair).toMatchObject({ fps: 24, inputFrameCount: 73, frameCount: 73 });
  const local = { ...env, COMFYUI_URL: url.origin };
  const planned = await shot(dir, local, "plan", "generation");
  await update({ approval: { inputHash: planned.stages.generation.inputHash, ceilingCents: 0 } });
  await shot(dir, local, "run", "generation");
  const repaired = await shot(dir, local, "run", "repair");
  await cp(
    join(dirname(join(dir, repaired.stages.repair.output)), "frames"),
    join(dir, "approved"),
    { recursive: true },
  );
  const { finishNotes } = await config.json();
  await update({
    upscale: { frames: "approved" },
    finishNotes: undefined,
  });
  await Bun.write(join(dir, "grade.json"), "{}\n");
  await expect(shot(dir, local, "run", "finish")).rejects.toThrow(/finishNotes/);
  await update({
    finishNotes: {
      ...finishNotes,
      origin: { stage: "repair", outputHash: repaired.stages.repair.outputHash },
    },
  });
  const result = await shot(dir, local, "run", "finish");
  expect(result.delivery).toBe("preview");
  const report = join(dir, result.stages.finish.output);
  expect(await Bun.file(report).json()).toMatchObject({
    status: "preview",
    width: 1920,
    height: 1080,
    frameCount: 73,
    audio: "silence",
    origin: { stage: "repair", outputHash: repaired.stages.repair.outputHash },
    standIns: expect.arrayContaining(["Local ComfyUI generation without model inference"]),
  });
  const { finish: previousFinish, ...previous } = result.stages;
  const master = join(previousFinish.output, "../preview-master.mov");
  const judgedMaster = judge(dir, master, plate, "master.jpg");
  await Bun.write(join(dir, "grade.json"), '{"grain":4}\n');
  const regrade = await shot(dir, local, "run", "finish");
  const { finish: nextFinish, ...upstream } = regrade.stages;
  expect(nextFinish.output).not.toBe(previousFinish.output);
  expect(upstream).toEqual(previous);
  const camera = join(dir, "camera.blend");
  await writeFile(camera, "changed camera fixture", { flag: "wx" });
  try {
    const stale = await shot(dir, local, "status");
    expect(stale.stages.finish.state).toBe("stale");
    expect(stale.delivery).toBeUndefined();
    await expect(shot(dir, local, "run", "finish")).rejects.toThrow(/approval is stale/);
    expect((await shot(dir, local, "status")).attempts).toEqual(stale.attempts);
  } finally {
    await rm(camera);
  }
  const restored = await shot(dir, local, "resume", "finish");
  expect(restored.delivery).toBe("preview");
  expect(restored.stages.finish.output).toBe(nextFinish.output);
  const disk = Bun.spawnSync(["du", "-sk", join(dir, ".shot"), join(dir, "approved")]);
  expect(disk.exitCode).toBe(0);
  await Bun.write(
    join(dir, "rehearsal.json"),
    JSON.stringify(
      {
        KiB: disk.stdout
          .toString()
          .trim()
          .split("\n")
          .map((row) => Number(row.split("\t")[0])),
        comfyui: system.system.comfyui_version,
        guide: await Bun.file(join(dir, guide.stages.guide.output)).json(),
        judgedGuide,
        judgedMaster,
        pair,
        neutralFinish: previousFinish.output,
        stages: restored.stages,
      },
      null,
      2,
    ),
  );
}

test.skipIf(!takeA)(
  "Take A's pinned 73-frame conform runs through solve and imports hand-drawn mattes",
  () =>
    fixture(async (dir, env) => {
      await approve(dir);
      await verified(dir, env, 73, 1920, 1080);
      const sample = Bun.spawnSync([
        python,
        "-c",
        `
import cv2, numpy as np, sys
from pathlib import Path
root = Path(sys.argv[1]) / 'mattes'
polygons = {
    0: [(428,271),(432,265),(440,265),(446,273),(443,281),(439,282),(445,288),
        (450,305),(448,312),(455,330),(466,348),(460,352),(450,355),(446,362),
        (438,364),(435,372),(425,373),(425,361),(423,349),(424,333),(422,321),
        (425,308),(428,300),(424,290),(428,283)],
    36: [(433,273),(438,265),(441,254),(447,249),(455,252),(455,261),(463,254),
         (471,247),(477,247),(480,251),(472,251),(462,263),(451,273),(458,278),
         (460,295),(458,301),(464,321),(475,344),(460,351),(457,360),(461,364),
         (454,363),(452,352),(437,350),(434,356),(440,364),(434,363),(429,356),
         (432,349),(424,346),(431,323),(437,306),(438,290),(435,284),(428,294),
         (422,297),(423,292),(433,282),(435,275)],
    72: [(451,263),(454,252),(457,247),(466,247),(472,236),(474,226),(476,230),
         (474,243),(472,255),(468,266),(471,274),(475,286),(474,309),(471,339),
         (461,340),(456,339),(458,352),(462,360),(459,363),(456,359),(453,345),
         (453,338),(446,335),(451,317),(447,305),(440,307),(438,303),(441,298),
         (447,301),(451,297),(454,285),(451,272),(438,270),(430,266),(422,263),
         (421,256),(425,260),(424,255),(430,261),(442,265)],
}
for kind in ('subject', 'sky'):
    (root / kind).mkdir(parents=True)
    for i in range(73):
        matte = np.zeros((1080,1920), np.uint8)
        if kind == 'subject' and i in polygons:
            cv2.fillPoly(matte, [2 * np.array(polygons[i], np.int32)], 255)
        assert cv2.imwrite(str(root / kind / f'{i:05}.png'), matte)
`,
        dir,
      ]);
      expect(sample.stderr.toString()).toBe("");
      expect(sample.exitCode).toBe(0);
      const after = await shot(dir, {}, "run", "masks");
      const result = join(dir, after.stages.masks.output);
      expect(await Bun.file(result).json()).toMatchObject({
        width: 1920,
        height: 1080,
        frameCount: 73,
        generation: null,
        noSubject: Array.from({ length: 73 }, (_, i) => i).filter((i) => ![0, 36, 72].includes(i)),
      });
      const evidence = join(scratch, "artifacts/f006-take-a");
      await mkdir(evidence, { recursive: true });
      for (const frame of ["00000", "00036", "00072"]) {
        const preview = Bun.spawnSync([
          "ffmpeg",
          "-v",
          "error",
          "-y",
          "-i",
          join(dirname(result), "overlays", `${frame}.png`),
          "-vf",
          "crop=240:320:760:440",
          "-frames:v",
          "1",
          join(evidence, `${frame}.png`),
        ]);
        expect(preview.stderr.toString()).toBe("");
        expect(preview.exitCode).toBe(0);
      }
    }, true),
  240_000,
);

test.skipIf(!takeA || !previewEvidence)(
  "Take A stays recognisable from its point cloud to the preview master",
  () =>
    fixture(
      async (dir, env) => {
        await approve(dir);
        await finishTakeA(dir, { ...env, TEST_SOLVE_MODE: "take-a" });
      },
      true,
      resolve(previewEvidence!),
    ),
  1_800_000,
);
