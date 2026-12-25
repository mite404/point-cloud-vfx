import { expect, spyOn, test } from "bun:test";
import { copyFile, mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { probeCommand } from "../subprocess.ts";
import { pairPlan, verifyCondition, writePair } from "./pair.ts";

const ffmpeg = (args: string[], stdin?: Blob) =>
  probeCommand(["ffmpeg", "-v", "error", "-filter_threads", "1", ...args], 60_000, stdin);

test("pair length preserves approved lengths and requires explicit holds", () => {
  expect(pairPlan(160, 90, 73, true).frameCount).toBe(73);
  expect(() => pairPlan(160, 90, 74, false)).toThrow(/90/);
  expect(pairPlan(160, 90, 74, true).frameCount).toBe(90);
  expect(() => pairPlan(160, 90, 244, true)).toThrow(/243/);
});

test.each([
  [160, 90, 832, 480, 1344, 768],
  [90, 160, 480, 832, 768, 1344],
  [160, 120, 736, 544, 1184, 864],
  [120, 120, 640, 640, 1024, 1024],
  [210, 90, 960, 416, 1536, 672],
  [90, 210, 416, 960, 672, 1536],
])("pad and restore a %i by %i plate on both canvases", async (w, h, cw, ch, tw, th) => {
  const plan = pairPlan(w, h, 73, false);
  const plate = Uint8Array.from({ length: w * h }, (_, i) => {
    const x = i % w;
    const y = Math.floor(i / w);
    if (x < 3) return 80;
    if (x >= w - 3) return 110;
    if (y < 3) return 140;
    if (y >= h - 3) return 170;
    return 45 + Math.floor((100 * x) / w + (25 * y) / h);
  });
  for (const [fit, width, height] of [
    [plan.condition, cw, ch],
    [plan.target, tw, th],
  ] as const) {
    expect([fit.width, fit.height]).toEqual([width, height]);
    const { x, y, width: fw, height: fh } = fit.content;
    expect(Math.abs(fw - w * Math.min(width / w, height / h))).toBeLessThanOrEqual(1);
    expect(Math.abs(fh - h * Math.min(width / w, height / h))).toBeLessThanOrEqual(1);
    expect(Math.abs(width - fw - 2 * x)).toBeLessThan(4);
    expect(Math.abs(height - fh - 2 * y)).toBeLessThan(4);
    const fitted = await ffmpeg(
      [
        "-f",
        "rawvideo",
        "-pixel_format",
        "gray",
        "-video_size",
        `${w}x${h}`,
        "-i",
        "pipe:0",
        "-vf",
        `scale=${fw}:${fh}:flags=bilinear,pad=${width}:${height}:${x}:${y}`,
        "-pix_fmt",
        "gray",
        "-f",
        "rawvideo",
        "pipe:1",
      ],
      new Blob([plate]),
    );
    const restored = await ffmpeg(
      [
        "-f",
        "rawvideo",
        "-pixel_format",
        "gray",
        "-video_size",
        `${width}x${height}`,
        "-i",
        "pipe:0",
        "-vf",
        `crop=${fw}:${fh}:${x}:${y},scale=${w}:${h}:flags=bilinear`,
        "-pix_fmt",
        "gray",
        "-f",
        "rawvideo",
        "pipe:1",
      ],
      new Blob([fitted]),
    );
    const marks = [
      [0, h >> 1, 80],
      [w - 1, h >> 1, 110],
      [w >> 1, 0, 140],
      [w >> 1, h - 1, 170],
    ];
    for (const [mx, my, value] of marks)
      expect(Math.abs(restored[my! * w + mx!]! - value!)).toBeLessThanOrEqual(2);
    for (let py = 5; py < h - 5; py++)
      for (let px = 5; px < w - 5; px++)
        if (Math.abs(restored[py * w + px]! - plate[py * w + px]!) > 2)
          throw new Error(`Restored ramp differs by more than 2 luma levels at ${px},${py}`);
  }
});

test.each(["aligned", "shifted"])(
  "pair verifies %s encoder input",
  async (mode) => {
    const dir = await mkdtemp(join(tmpdir(), "condition-test-"));
    try {
      const width = 160;
      const height = 90;
      const count = 74;
      const linear = [0.18, 0.5];
      const rec709 = (v: number) => 1.099 * v ** 0.45 - 0.099;
      const srgb = (v: number) => 1.055 * v ** (1 / 2.4) - 0.055;
      for (const [role, roleBit] of [
        ["source", 0],
        ["guide", 128],
      ] as const) {
        await mkdir(join(dir, role));
        await Promise.all(
          Array.from({ length: count }, (_, index) => {
            const pixels = Uint8Array.from({ length: width * height * 3 }, (_, i) => {
              const pixel = Math.floor(i / 3);
              const x = pixel % width;
              const y = Math.floor(pixel / width);
              if (y >= 40 && y < 50)
                return Math.round(
                  255 * (role === "source" ? rec709 : srgb)(linear[x >= 80 ? 1 : 0]!),
                );
              const bit = Math.floor(x / 20);
              return (roleBit | index) & (1 << bit) ? 235 : 20;
            });
            return Bun.write(
              join(dir, role, `${String(index + 1).padStart(5, "0")}.ppm`),
              new Blob([`P6\n${width} ${height}\n255\n`, pixels]),
            );
          }),
        );
      }
      const plate = join(dir, "plate.mov");
      await ffmpeg([
        "-framerate",
        "24",
        "-i",
        join(dir, "source/%05d.ppm"),
        "-vf",
        "setsar=1,setparams=colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-colorspace",
        "bt709",
        "-color_trc",
        "bt709",
        "-color_primaries",
        "bt709",
        "-color_range",
        "tv",
        "-movie_timescale",
        "24000",
        plate,
      ]);
      const plan = pairPlan(width, height, count, true);
      const guide = {
        pattern: join(dir, "guide/%05d.ppm"),
        frames: Array.from({ length: count }, (_, index) =>
          join(dir, "guide", `${String(index + 1).padStart(5, "0")}.ppm`),
        ),
      };
      if (mode === "shifted") {
        await copyFile(join(dir, "guide/00074.ppm"), join(dir, "guide/00075.ppm"));
        const spawn = Bun.spawn.bind(Bun);
        const shift = (...[args, options]: Parameters<typeof Bun.spawn>) => {
          if (args[0] !== "ffmpeg" || !args.includes("libx264") || !args.includes(guide.pattern))
            return spawn(args, options);
          const command = [...args];
          command[command.indexOf("-start_number") + 1] = "2";
          return spawn(command, options);
        };
        const encoder = spyOn(Bun, "spawn").mockImplementation(shift as typeof Bun.spawn);
        try {
          await expect(writePair(plate, guide, dir, plan)).rejects.toThrow(/identity.*0/i);
          expect(await Bun.file(join(dir, "wipe.mp4")).exists()).toBe(false);
        } finally {
          encoder.mockRestore();
        }
        return;
      }
      const hashes = await writePair(plate, guide, dir, plan);
      const sourceClip = join(dir, "cond_source.mp4");
      const guideClip = join(dir, "cond_render.mp4");
      for (const [path, role] of [
        [sourceClip, 0],
        [guideClip, 128],
      ] as const) {
        const neutrals = await ffmpeg([
          "-i",
          path,
          "-vf",
          "crop=iw/2:2:iw/4:ih/2,extractplanes=y,scale=2:1:flags=area",
          "-frames:v",
          "1",
          "-f",
          "rawvideo",
          "pipe:1",
        ]);
        for (const [index, value] of linear.entries())
          expect(
            Math.abs(neutrals[index]! - Math.round(16 + 219 * rec709(value))),
          ).toBeLessThanOrEqual(2);
        const pixels = await ffmpeg([
          "-i",
          path,
          "-vf",
          "crop=iw:100:0:20,scale=8:1:flags=area,format=gray",
          "-f",
          "rawvideo",
          "pipe:1",
        ]);
        expect(pixels.length).toBe(90 * 8);
        for (let i = 0; i < 90; i++) {
          const mark = pixels
            .subarray(i * 8, i * 8 + 8)
            .reduce((n, v, bit) => n | (v > 128 ? 1 << bit : 0), 0);
          expect(mark).toBe(role | Math.min(i, 73));
        }
      }
      await expect(verifyCondition(guideClip, plan, hashes.source)).rejects.toThrow(/identity.*0/i);
      await expect(verifyCondition(sourceClip, plan, hashes.guide)).rejects.toThrow(/identity.*0/i);
      const shifted = join(dir, "shifted.mp4");
      await ffmpeg([
        "-i",
        guideClip,
        "-vf",
        "trim=start_frame=1,setpts=PTS-STARTPTS,tpad=stop=1:stop_mode=clone",
        "-c:v",
        "libx264",
        "-qp",
        "0",
        "-video_track_timescale",
        "24",
        shifted,
      ]);
      await expect(verifyCondition(shifted, plan, hashes.guide)).rejects.toThrow(/identity.*0/i);
      const stretched = join(dir, "stretched.mp4");
      await ffmpeg([
        "-i",
        guideClip,
        "-c",
        "copy",
        "-bsf:v",
        "setts=duration=if(eq(N\\,89)\\,2\\,DURATION)",
        "-video_track_timescale",
        "24",
        stretched,
      ]);
      await expect(verifyCondition(stretched, plan, hashes.guide)).rejects.toThrow(/duration/i);
      expect((await Bun.file(join(dir, "wipe.mp4")).stat()).size).toBeGreaterThan(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  90_000,
);
