import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readdir, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { runShotCommand } from "../shot/cli.ts";
import { probeCommand } from "../subprocess.ts";
import { conformPlate } from "./conform.ts";

const scratch = join(import.meta.dir, "../../.amp/in");
const width = 160;
const height = 96;
const frameBytes = width * height;
const ffmpeg = (args: string[], input?: Blob) =>
  probeCommand(["ffmpeg", "-v", "error", "-filter_threads", "1", ...args], 20_000, input);

async function withTake(rate: string, check: (dir: string) => Promise<void>) {
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(join(scratch, "conform-test-"));
  try {
    const frames = Array.from({ length: 16 }, (_, index) => {
      const pixels = new Uint8Array(frameBytes).fill(24 + index * 12);
      for (let y = 4; y < 20; y++) pixels.fill(220, y * width + 4, y * width + 24);
      return pixels;
    });
    const filter =
      rate === "vfr"
        ? ",settb=1/24000,setpts=N*1000+200*eq(N\\,2)+1200*eq(N\\,4)+1000*gte(N\\,5)"
        : "";
    await ffmpeg(
      [
        "-f",
        "rawvideo",
        "-pixel_format",
        "gray",
        "-video_size",
        `${width}x${height}`,
        "-framerate",
        ["vfr", "geometry", "offset"].includes(rate) ? "24" : rate,
        "-i",
        "pipe:0",
        ...(rate === "offset" ? ["-itsoffset", "0.25"] : []),
        ...(rate === "geometry"
          ? []
          : ["-f", "lavfi", "-i", "aevalsrc=eq(n\\,8000):s=48000:d=0.5"]),
        "-vf",
        `drawtext=text=%{n}:x=40:y=30:fontsize=20:fontcolor=white${filter}${rate === "geometry" ? ",setsar=3/2" : ""}`,
        "-fps_mode",
        "passthrough",
        "-enc_time_base",
        "1/24000",
        "-c:v",
        "libx264",
        "-qp",
        "0",
        "-pix_fmt",
        "yuv420p",
        "-colorspace",
        "bt709",
        "-color_primaries",
        "bt709",
        "-color_trc",
        "bt709",
        "-color_range",
        "tv",
        "-c:a",
        "pcm_s16le",
        ...(rate === "offset" ? ["-output_ts_offset", "0.125"] : []),
        join(dir, "base.mov"),
      ],
      new Blob(frames),
    );
    await ffmpeg([
      ...(rate === "geometry" ? ["-display_rotation", "90"] : []),
      "-copyts",
      "-i",
      join(dir, "base.mov"),
      "-map",
      "0",
      "-c",
      "copy",
      join(dir, "take.mov"),
    ]);
    await check(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function writeShot(dir: string, conform: object) {
  await Bun.write(
    join(dir, "shot.json"),
    JSON.stringify({ version: 1, source: "take.mov", conform }),
  );
}

async function prepare(dir: string) {
  const result = await runShotCommand(["run", dir, "prepare"]);
  if (!("stages" in result) || !result.stages.prepare.output) throw new Error("No prepared output");
  return join(dir, result.stages.prepare.output);
}

async function decode(path: string, video: boolean) {
  return ffmpeg([
    "-i",
    path,
    "-map",
    video ? "0:v:0" : "0:a:0",
    ...(video
      ? ["-fps_mode", "passthrough", "-pix_fmt", "gray", "-threads", "1", "-f", "rawvideo"]
      : ["-f", "s16le"]),
    "pipe:1",
  ]);
}

test.each([
  ["24", 0.05, [1, 2, 3, 4, 5, 6], [1000, 2000, 3000, 4000, 5000, 6000]],
  ["24000/1001", 0, [0, 0, 1, 2, 3, 4], [0, 0, 1001, 2002, 3003, 4004]],
  ["30", 0.05, [1, 2, 4, 5, 6, 7], [800, 1600, 3200, 4000, 4800, 5600]],
  ["vfr", 0.05, [1, 2, 3, 3, 4, 5], [1000, 2200, 3000, 3000, 5200, 6000]],
] as const)(
  "conforms %s by presentation time with sample-locked audio",
  async (rate, start, indexes, pts) => {
    await withTake(rate, async (dir) => {
      const master = Bun.file(join(dir, "take.mov"));
      const hash = async () =>
        new Bun.CryptoHasher("sha256").update(await master.bytes()).digest("hex");
      const original = await hash();
      await writeShot(dir, { startSeconds: start, frameCount: 6 });
      const result = await prepare(dir);
      const plate = join(dirname(result), "plate.mov");
      const [pixels, pcm] = await Promise.all([decode(plate, true), decode(plate, false)]);
      expect(pixels.length).toBe(frameBytes * 6);
      const decoded = indexes.map(
        (_, i) => Math.round((pixels[i * frameBytes + frameBytes - 1]! - 24) / 12) + 0,
      );
      expect(decoded).toEqual([...indexes]);
      const samples = new Int16Array(pcm.slice().buffer);
      expect(samples.length).toBe(12_000);
      const clicks = Array.from(samples.keys()).filter((i) => Math.abs(samples[i]!) > 1000);
      expect(clicks).toEqual([start === 0 ? 8000 : 5600]);
      const report = await Bun.file(result).json();
      expect(report.sourceTimeBase).toBe("1/24000");
      expect(report.frames).toEqual(
        indexes.map((sourceIndex, outputIndex) => ({
          outputIndex,
          sourceIndex,
          sourcePts: pts[outputIndex],
        })),
      );
      expect(await hash()).toBe(original);
      expect(await Bun.file(join(dirname(result), "contact-sheet.jpg")).exists()).toBe(true);
    });
  },
  30_000,
);

test("applies rotation and pixel aspect once, retains both lens directions and pins a supplied track", async () => {
  await withTake("geometry", async (dir) => {
    const track = join(dir, "camera.json");
    await Bun.write(track, '{"scale":2}');
    const lens = { fx: 90, fy: 160, cx: 45, cy: 116, distortion: [-0.12, 0.015, 0.003, -0.002, 0] };
    await writeShot(dir, {
      startSeconds: 0,
      frameCount: 1,
      track: "camera.json",
      lens,
      crop: { x: 2, y: 4, width: 90, height: 230 },
    });
    const result = await prepare(dir);
    const out = dirname(result);
    const report = await Bun.file(result).json();
    expect(report.picture).toMatchObject({
      rotation: 90,
      pixelAspect: "3:2",
      width: 90,
      height: 230,
      crop: { x: 2, y: 4, width: 90, height: 230 },
    });
    const metadata = await probeCommand(
      ["ffprobe", "-v", "error", "-show_streams", "-of", "json", join(out, "plate.mov")],
      5000,
    );
    const streams = JSON.parse(new TextDecoder().decode(metadata)).streams;
    expect(streams).toMatchObject([
      {
        width: 90,
        height: 230,
        sample_aspect_ratio: "1:1",
        color_space: "bt709",
        color_primaries: "bt709",
        color_transfer: "bt709",
        color_range: "tv",
      },
    ]);
    const pixels = await decode(join(out, "plate.mov"), true);
    expect(pixels).toHaveLength(90 * 230);
    expect(pixels[207 * 90 + 10]).toBeGreaterThan(170);
    expect(pixels[201 * 90 + 10]).toBeLessThan(80);
    expect(pixels[12 * 90 + 10]).toBeLessThan(80);
    await probeCommand(
      [
        "uv",
        "run",
        "--locked",
        "python",
        "-c",
        `import sys, cv2 as cv, numpy as np
with np.load(sys.argv[1]) as maps:
    forward = maps['distorted_to_undistorted']
    inverse = maps['undistorted_to_distorted']
assert forward.shape == inverse.shape == (240, 96, 2)
y, x = np.mgrid[20:221:10, 12:85:8].astype(np.float32)
grid = np.stack([x, y], axis=-1)
assert np.max(np.abs(inverse[20:221:10, 12:85:8] - grid)) > 2
for first, second in ((forward, inverse), (inverse, forward)):
    sampled = first[20:221:10, 12:85:8]
    recovered = cv.remap(second, sampled, None, cv.INTER_LINEAR)
    assert np.linalg.norm(grid - recovered, axis=-1).max() <= 0.25`,
        join(out, "lens.npz"),
      ],
      5000,
    );
    expect(await Bun.file(join(out, "track")).text()).toBe('{"scale":2}');
    expect(await prepare(dir)).toBe(result);
    await Bun.write(track, '{"scale":4}');
    const updated = await prepare(dir);
    expect(updated).not.toBe(result);
    expect(await Bun.file(join(dirname(updated), "track")).text()).toBe('{"scale":4}');
  });
}, 30_000);

test("the published plate changes the solve input, and an overlong trim cannot replace it", async () => {
  await withTake("24", async (dir) => {
    await writeShot(dir, { startSeconds: "1/24", frameCount: 2 });
    const pending = await runShotCommand(["plan", dir, "solve"]);
    const first = await runShotCommand(["run", dir, "prepare"]);
    expect(first).toMatchObject({
      stages: { prepare: { state: "verified" }, solve: { state: "pending" } },
    });
    if (!("stages" in pending) || !("stages" in first) || !first.stages.prepare.output) {
      throw new Error("No prepared output");
    }
    expect(first.stages.solve).toHaveProperty("inputHash");
    expect(pending.stages.solve).toHaveProperty("inputHash");
    expect(first.stages.solve).not.toEqual(pending.stages.solve);
    const report = await Bun.file(join(dir, first.stages.prepare.output)).json();
    expect(report.frames[0]).toEqual({ outputIndex: 0, sourceIndex: 1, sourcePts: 1000 });
    const path = join(dir, "shot.json");
    const manifest = await Bun.file(path).json();
    await Bun.write(
      path,
      JSON.stringify({ ...manifest, conform: { startSeconds: 0.5, frameCount: 10 } }),
    );
    await expect(prepare(dir)).rejects.toThrow(/trim extends beyond/i);
    expect((await Bun.file(path).json()).verified).toEqual(manifest.verified);
  });
}, 30_000);

test("uses the video clock when audio starts late or outside the trim", async () => {
  await withTake("offset", async (dir) => {
    for (const [startSeconds, frameCount, clicks] of [
      [0.2, 7, [10400]],
      [0, 3, []],
    ] as const) {
      await writeShot(dir, { startSeconds, frameCount });
      const result = await prepare(dir);
      const report = await Bun.file(result).json();
      expect(report.sourceStart).toBe(startSeconds ? "13/40" : "1/8");
      const pcm = await decode(join(dirname(result), "plate.mov"), false);
      const samples = new Int16Array(pcm.slice().buffer);
      expect(samples).toHaveLength(frameCount * 2000);
      expect(Array.from(samples.keys()).filter((i) => Math.abs(samples[i]!) > 1000)).toEqual([
        ...clicks,
      ]);
    }
  });
}, 30_000);

test("preserves the right and bottom edges of odd-sized footage", async () => {
  await withTake("geometry", async (dir) => {
    const w = 161;
    const h = 97;
    const pixels = new Uint8Array(w * h).fill(32);
    for (let y = 0; y < h; y++) pixels[y * w + w - 1] = 128;
    pixels.fill(224, w * (h - 1));
    await ffmpeg(
      [
        "-f",
        "rawvideo",
        "-pixel_format",
        "gray",
        "-video_size",
        `${w}x${h}`,
        "-framerate",
        "24",
        "-i",
        "pipe:0",
        "-c:v",
        "libx264",
        "-qp",
        "0",
        "-pix_fmt",
        "yuv444p",
        join(dir, "odd.mov"),
      ],
      new Blob([pixels]),
    );
    await Bun.write(
      join(dir, "shot.json"),
      JSON.stringify({
        version: 1,
        source: "odd.mov",
        conform: { startSeconds: 0, frameCount: 1 },
      }),
    );
    const result = await prepare(dir);
    const plate = await decode(join(dirname(result), "plate.mov"), true);
    expect(plate).toHaveLength(w * h);
    expect(plate[w * 40 + w - 2]).toBeLessThan(40);
    expect(plate[w * 40 + w - 1]).toBeWithin(118, 138);
    expect(plate[w * (h - 2) + 20]).toBeLessThan(40);
    expect(plate[w * (h - 1) + 20]).toBeWithin(214, 234);
  });
}, 30_000);

test.each(["result.json", "lens.npz", "contact-sheet.jpg", "plate.mov"])(
  "refuses to overwrite an occupied %s output",
  async (name) => {
    await withTake("geometry", async (dir) => {
      const output = join(dir, "candidate");
      await mkdir(output);
      const existing = Bun.file(join(output, name));
      await Bun.write(existing, "pre-existing file");
      const attempt = conformPlate(join(dir, "take.mov"), output, {
        startSeconds: 0,
        frameCount: 1,
        lens: { fx: 90, fy: 160, cx: 45, cy: 116, distortion: [0, 0, 0, 0, 0] },
      });
      const error = await attempt.catch((cause: unknown) => cause);
      expect(await existing.text()).toBe("pre-existing file");
      expect(error).toBeInstanceOf(Error);
    });
  },
  30_000,
);

test("a missing track leaves the published plate visible but cannot replace it", async () => {
  await withTake("24", async (dir) => {
    const track = join(dir, "camera.json");
    await Bun.write(track, '{"scale":2}');
    await writeShot(dir, { startSeconds: 0, frameCount: 1, track: "camera.json" });
    const published = await prepare(dir);
    await rename(track, join(dir, "offline.json"));
    const status = await runShotCommand(["status", dir]);
    expect(status).toMatchObject({
      stages: {
        prepare: {
          state: "stale",
          output: published.slice(dir.length + 1),
          inputError: "Track not found: camera.json",
        },
      },
    });
    await expect(prepare(dir)).rejects.toThrow(/Track not found: camera.json/);
    expect(await Bun.file(published).exists()).toBe(true);
  });
}, 30_000);

test("cancels an active prepare after its track goes offline", async () => {
  await withTake("24", async (dir) => {
    const track = join(dir, "camera.json");
    await Bun.write(track, '{"scale":2}');
    await writeShot(dir, { startSeconds: 0, frameCount: 1, track: "camera.json" });
    const child = Bun.spawn(
      [process.execPath, join(import.meta.dir, "../shot/cli.ts"), "run", dir, "prepare"],
      {
        env: { ...process.env, SHOT_FIXTURE_DELAY: "prepare" },
        stdout: "ignore",
        stderr: "ignore",
      },
    );
    try {
      const work = join(dir, ".shot");
      const staging = await (async () => {
        for (let i = 0; i < 250; i++) {
          const entries = await readdir(work).catch(() => []);
          if (entries[0] && (await Bun.file(join(work, entries[0], "result.json")).exists()))
            return entries[0];
          await Bun.sleep(20);
        }
        throw new Error("Prepare did not stage a result");
      })();
      expect(staging).toStartWith("tmp-");
      await rename(track, join(dir, "offline.json"));
      expect(await runShotCommand(["cancel", dir])).toHaveProperty("cancellationRequested");
      expect(await child.exited).not.toBe(0);
      expect(await runShotCommand(["status", dir])).toMatchObject({ run: { state: "cancelled" } });
    } finally {
      if (child.exitCode === null) child.kill();
      await child.exited;
    }
  });
}, 30_000);

test("a plate whose last frame is not stored last keeps its exact length", async () => {
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(join(scratch, "conform-test-"));
  try {
    // Binary bars make x264 end on a reordered frame, whose length FFmpeg 8 rounds to the file clock.
    const count = 74;
    const frames = Array.from({ length: count }, (_, index) =>
      Uint8Array.from({ length: frameBytes }, (_, i) =>
        index & (1 << Math.floor((i % width) / 20)) ? 235 : 20,
      ),
    );
    await ffmpeg(
      [
        "-f",
        "rawvideo",
        "-pixel_format",
        "gray",
        "-video_size",
        `${width}x${height}`,
        "-framerate",
        "24",
        "-i",
        "pipe:0",
        "-vf",
        "setsar=1,setparams=colorspace=bt709:color_primaries=bt709:color_trc=bt709",
        "-c:v",
        "libx264",
        "-qp",
        "0",
        "-pix_fmt",
        "yuv420p",
        join(dir, "take.mov"),
      ],
      new Blob(frames),
    );
    await writeShot(dir, { startSeconds: 0, frameCount: count });
    const report = await Bun.file(await prepare(dir)).json();
    expect(report.frames).toHaveLength(count);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a full second of Matroska accepts 24 output frames but rejects a 25th", async () => {
  await withTake("geometry", async (dir) => {
    await ffmpeg([
      "-f",
      "lavfi",
      "-i",
      "color=gray:s=160x96:r=24:d=1",
      "-c:v",
      "libx264",
      join(dir, "second.mkv"),
    ]);
    const manifest = (frameCount: number) =>
      Bun.write(
        join(dir, "shot.json"),
        JSON.stringify({
          version: 1,
          source: "second.mkv",
          conform: { startSeconds: 0, frameCount },
        }),
      );
    await manifest(24);
    const result = await prepare(dir);
    expect(await decode(join(dirname(result), "plate.mov"), true)).toHaveLength(24 * frameBytes);
    await manifest(25);
    await expect(prepare(dir)).rejects.toThrow(/trim extends beyond/i);
  });
}, 30_000);

test("a fractional start cannot extend an exact-clock MOV past its end", async () => {
  await withTake("geometry", async (dir) => {
    await ffmpeg([
      "-f",
      "lavfi",
      "-i",
      "color=gray:s=160x96:r=24:d=1",
      "-c:v",
      "libx264",
      "-video_track_timescale",
      "24",
      join(dir, "exact.mov"),
    ]);
    await Bun.write(
      join(dir, "shot.json"),
      JSON.stringify({
        version: 1,
        source: "exact.mov",
        conform: { startSeconds: "1/48", frameCount: 24 },
      }),
    );
    await expect(prepare(dir)).rejects.toThrow(/trim extends beyond/i);
  });
}, 30_000);

test("a click after a 50 ms internal audio gap keeps its source presentation time", async () => {
  await withTake("geometry", async (dir) => {
    await ffmpeg([
      "-f",
      "lavfi",
      "-i",
      "color=gray:s=160x96:r=24:d=0.5",
      "-f",
      "lavfi",
      "-i",
      "aevalsrc=eq(n\\,4096):s=48000:d=0.5",
      "-af",
      "asetpts=PTS+2400*gte(N\\,4096)",
      "-c:v",
      "libx264",
      "-c:a",
      "pcm_s16le",
      join(dir, "gap.mkv"),
    ]);
    await Bun.write(
      join(dir, "shot.json"),
      JSON.stringify({
        version: 1,
        source: "gap.mkv",
        conform: { startSeconds: 0, frameCount: 9 },
      }),
    );
    const result = await prepare(dir);
    const pcm = await decode(join(dirname(result), "plate.mov"), false);
    const samples = new Int16Array(pcm.slice().buffer);
    expect(samples).toHaveLength(18_000);
    expect(Array.from(samples.keys()).filter((i) => Math.abs(samples[i]!) > 1000)).toEqual([6480]);
  });
}, 30_000);

test("normalizes the corners of a translated MOV quarter-turn", async () => {
  await withTake("geometry", async (dir) => {
    const file = join(dir, "take.mov");
    const bytes = Buffer.from(await Bun.file(file).bytes());
    const matrix = Buffer.alloc(36);
    [0, -65536, 0, 65536, 0, 0, 0, 0, 1 << 30].forEach((value, i) =>
      matrix.writeInt32BE(value, 4 * i),
    );
    const off = bytes.indexOf(matrix);
    expect(off).toBeGreaterThan(0);
    const trackWidth = bytes.readInt32BE(off + 36);
    expect(trackWidth).toBe(width * 65536);
    bytes.writeInt32BE(trackWidth, off + 28);
    await Bun.write(file, bytes);
    await writeShot(dir, { startSeconds: 0, frameCount: 1 });
    const result = await prepare(dir);
    const plate = await decode(join(dirname(result), "plate.mov"), true);
    expect(plate).toHaveLength(96 * 240);
    expect(plate[220 * 96 + 10]).toBeGreaterThan(190);
    expect(
      [plate[20 * 96 + 10], plate[20 * 96 + 85], plate[220 * 96 + 85]].every((p) => p! < 50),
    ).toBe(true);
    bytes.writeInt32BE(trackWidth + 65536, off + 28);
    await Bun.write(file, bytes);
    await writeShot(dir, { startSeconds: 0, frameCount: 1 });
    await expect(prepare(dir)).rejects.toThrow(/only unmirrored right-angle/i);
  });
}, 30_000);

test.each([
  ["a square", 1],
  ["an unlabelled", 0],
])(
  "refuses 2:1 pictures joined after %s clip in one MOV",
  async (_, first) => {
    await withTake("geometry", async (dir) => {
      for (const sar of [first, 2]) {
        await ffmpeg([
          "-f",
          "lavfi",
          "-i",
          "testsrc2=s=160x96:r=24:d=0.25",
          "-vf",
          `setsar=${sar}`,
          "-c:v",
          "libx264",
          "-x264-params",
          "repeat-headers=1",
          join(dir, `${sar}.mov`),
        ]);
      }
      const list = join(dir, "join.txt");
      await Bun.write(list, `file '${first}.mov'\nfile '2.mov'\n`);
      await ffmpeg(["-y", "-f", "concat", "-i", list, "-c", "copy", join(dir, "take.mov")]);
      await writeShot(dir, { startSeconds: 0, frameCount: 12 });
      await expect(prepare(dir)).rejects.toThrow(/pixel aspect/i);
      await writeShot(dir, { startSeconds: "7/24", frameCount: 4 });
      await expect(prepare(dir)).rejects.toThrow(/pixel aspect/i);
      await writeShot(dir, { startSeconds: 0, frameCount: 6 });
      expect((await Bun.file(await prepare(dir)).json()).picture).toMatchObject({ width: 160 });
    });
  },
  30_000,
);

test.each([
  ["count", "-frames:v 1", /frame count/i],
  ["cadence", "-itsscale 2", /cadence/i],
  ["geometry", "-vf crop=100:80 -c:v libx264", /geometry/i],
  [
    "picture",
    "-vf reverse -fps_mode passthrough -c:v libx264 -crf 12 -colorspace bt709 -color_trc bt709 -color_primaries bt709 -color_range tv",
    /picture.*frame/i,
  ],
  ["audio", "-af atrim=end_sample=1000 -c:a pcm_s24le", /audio range/i],
  ["sound", "-af volume=0 -c:a pcm_s24le", /audio does not match/i],
  [
    "colour",
    "-bsf:v h264_metadata=colour_primaries=6 -color_primaries smpte170m -movflags +write_colr",
    /colour/i,
  ],
  ["map", "", /frame map/i],
] as const)(
  "does not publish a staged plate with wrong %s",
  async (kind, filter, error) => {
    await withTake("24", async (dir) => {
      await writeShot(dir, { startSeconds: 0, frameCount: 6 });
      const uv = Bun.which("uv")!;
      const wrapper = join(dir, "uv");
      await Bun.write(
        wrapper,
        `#!/usr/bin/env bash
set -euo pipefail
"$REAL_UV" "$@"
stage="\${@: -2:1}"
if [[ "$stage" != /proc/*/fd/* || ! -f "$stage/result.json" ]]; then exit 0; fi
${
  kind === "map"
    ? `jq '.frames[1].sourcePts += 1' "$stage/result.json" > "$stage/bad.json"
mv "$stage/bad.json" "$stage/result.json"`
    : `ffmpeg -v error ${kind === "cadence" ? filter : ""} -i "$stage/plate.mov" -map 0 -c copy ${kind === "cadence" ? "" : filter} "$stage/bad.mov"
mv "$stage/bad.mov" "$stage/plate.mov"`
}
`,
      );
      await chmod(wrapper, 0o700);
      const child = Bun.spawn(
        [process.execPath, join(import.meta.dir, "../shot/cli.ts"), "run", dir, "prepare"],
        {
          env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, REAL_UV: uv },
          stderr: "pipe",
          stdout: "ignore",
        },
      );
      const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
      expect(code).not.toBe(0);
      expect(stderr).toMatch(error);
      expect(await runShotCommand(["status", dir])).toMatchObject({
        stages: { prepare: { state: "pending" } },
      });
    });
  },
  30_000,
);
