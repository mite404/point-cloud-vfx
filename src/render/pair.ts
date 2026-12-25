import { join } from "node:path";
import { z } from "zod";
import { chooseCanvas } from "../comfy/meridian.ts";
import { meridianLengths } from "../shot/config.ts";
import { probeCommand } from "../subprocess.ts";

/** Pair-stage video artifacts, in publication order. */
export const pairFiles = ["cond_source.mp4", "cond_render.mp4", "wipe.mp4"] as const;
const fps = 24;
const colourFilter = "setparams=colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv";
const colour = [
  "-colorspace",
  "bt709",
  "-color_primaries",
  "bt709",
  "-color_trc",
  "bt709",
  "-color_range",
  "tv",
];
const frameShape = z.object({
  pts: z.int(),
  width: z.int(),
  height: z.int(),
  sample_aspect_ratio: z.literal("1:1"),
  pix_fmt: z.string(),
  color_space: z.literal("bt709"),
  color_primaries: z.literal("bt709"),
  color_transfer: z.literal("bt709"),
  color_range: z.literal("tv"),
});
const probeShape = z.object({
  streams: z.tuple([
    z.object({
      time_base: z.string().regex(/^[1-9]\d*\/[1-9]\d*$/),
      duration_ts: z.int().positive(),
    }),
  ]),
  frames: z.array(z.unknown()),
});

/** Picks the permitted frame count. @throws If the trim needs unapproved padding or is too long. */
export function pairLength(count: number, padTail: boolean) {
  const length = meridianLengths.find((length) => length >= count);
  if (!length)
    throw new Error(`Pair has ${count} frames; Meridian allows at most ${meridianLengths.at(-1)}.`);
  if (length !== count && !padTail)
    throw new Error(
      `Pair has ${count} frames; the next Meridian length is ${length}. Set pair.padTail to hold the last frame, or change the trim.`,
    );
  return length;
}

/** Records the inverse crop rectangle on both canvases. @throws If the frame count is refused. */
export function pairPlan(width: number, height: number, inputFrameCount: number, padTail: boolean) {
  const [tw, th, cw, ch] = chooseCanvas(width, height);
  const fit = (w: number, h: number) => {
    const scale = Math.min(w / width, h / height);
    // Round the uniform fit to the nearest chroma sample; keep the crop origin chroma-aligned.
    const fw = Math.max(2, 2 * Math.round((width * scale) / 2));
    const fh = Math.max(2, 2 * Math.round((height * scale) / 2));
    return {
      width: w,
      height: h,
      content: {
        x: 2 * Math.floor((w - fw) / 4),
        y: 2 * Math.floor((h - fh) / 4),
        width: fw,
        height: fh,
      },
    };
  };
  return {
    fps,
    plate: { width, height },
    inputFrameCount,
    frameCount: pairLength(inputFrameCount, padTail),
    condition: fit(cw, ch),
    target: fit(tw, th),
  };
}

const run = async (args: string[], label: string, stdin?: Blob) =>
  new TextDecoder().decode(
    await probeCommand(args, 300_000, stdin).catch((cause: unknown) => {
      throw new Error(`${label}: ${args[0]} failed.`, { cause });
    }),
  );

async function checkFrames(
  path: string,
  size: { width: number; height: number },
  count: number,
  condition: boolean,
) {
  const label = path.split("/").at(-1)!;
  const {
    streams: [stream],
    frames,
  } = probeShape.parse(
    JSON.parse(
      await run(
        [
          "ffprobe",
          "-v",
          "error",
          "-threads",
          "2",
          "-select_streams",
          "v:0",
          "-show_frames",
          "-show_entries",
          "stream=time_base,duration_ts:frame=pts,width,height,sample_aspect_ratio,pix_fmt,color_space,color_primaries,color_transfer,color_range",
          "-of",
          "json",
          path,
        ],
        label,
      ),
    ),
  );
  const [num, den] = stream.time_base.split("/").map(BigInt) as [bigint, bigint];
  const cadenceScale = num * BigInt(fps);
  if (frames.length !== count)
    throw new Error(`${label}: decoded ${frames.length} frames, expected ${count} at ${fps} fps.`);
  if (BigInt(stream.duration_ts) * cadenceScale !== BigInt(count) * den)
    throw new Error(`${label}: track duration is not exactly ${count}/${fps} seconds.`);
  const shape = condition ? frameShape.extend({ pix_fmt: z.literal("yuv420p") }) : frameShape;
  for (const [index, frame] of frames.entries()) {
    const { data: f } = shape.safeParse(frame);
    if (!f) throw new Error(`${label}: invalid frame metadata at index ${index}.`);
    if (BigInt(f.pts) * cadenceScale !== BigInt(index) * den)
      throw new Error(`${label}: unexpected timestamp at frame ${index}.`);
    if (f.width !== size.width || f.height !== size.height)
      throw new Error(`${label}: unexpected dimensions at frame ${index}.`);
  }
}

const ffmpeg = [
  "ffmpeg",
  "-hide_banner",
  "-v",
  "error",
  "-xerror",
  "-nostdin",
  "-filter_threads",
  "2",
  "-filter_complex_threads",
  "2",
];
const frameHashes = (text: string) =>
  text
    .split("\n")
    .filter((row) => row.startsWith("0,"))
    .map((row) => row.split(",").at(-1)!.trim());
const hashOutput = [
  "-c:v",
  "rawvideo",
  "-threads",
  "1",
  "-fps_mode",
  "passthrough",
  "-f",
  "framehash",
  "pipe:1",
];

function conditionFilter(
  { width, height, content }: ReturnType<typeof pairPlan>["condition"],
  guide: boolean,
) {
  return [
    `scale=${content.width}:${content.height}:flags=bilinear:out_color_matrix=bt709:out_range=${guide ? "pc" : "tv"}`,
    ...(guide
      ? [
          "format=yuv444p10le",
          "colorspace=ispace=bt709:iprimaries=bt709:itrc=iec61966-2-1:irange=pc:all=bt709:range=tv:format=yuv420p",
        ]
      : ["format=yuv420p"]),
    `pad=${width}:${height}:${content.x}:${content.y}`,
    "setsar=1",
    colourFilter,
  ].join(",");
}

async function referenceHashes(
  inputs: string[],
  filter: string,
  plan: ReturnType<typeof pairPlan>,
  role: string,
  stdin?: Blob,
) {
  const unpadded = frameHashes(
    await run(
      [...ffmpeg, "-threads", "2", ...inputs, "-map", "0:v:0", "-vf", filter, ...hashOutput],
      `${role} reference`,
      stdin,
    ),
  );
  if (unpadded.length !== plan.inputFrameCount)
    throw new Error(
      `${role} reference has ${unpadded.length} frames; expected ${plan.inputFrameCount}.`,
    );
  return Array.from(
    { length: plan.frameCount },
    (_, index) => unpadded[Math.min(index, plan.inputFrameCount - 1)]!,
  );
}

/** Checks decoded pixels against role-specific, pre-encode frame hashes. @throws On mismatch. */
export async function verifyCondition(
  path: string,
  plan: ReturnType<typeof pairPlan>,
  expected: string[],
) {
  await checkFrames(path, plan.condition, plan.frameCount, true);
  const actual = frameHashes(
    await run(
      [...ffmpeg, "-threads", "2", "-i", path, "-an", "-map", "0:v:0", ...hashOutput],
      path,
    ),
  );
  if (actual.length !== plan.frameCount || expected.length !== plan.frameCount)
    throw new Error(`${path}: unexpected frame hash count.`);
  const mismatch = actual.findIndex((hash, index) => hash !== expected[index]);
  if (mismatch !== -1)
    throw new Error(`${path}: frame identity mismatch at plate index ${mismatch}.`);
}

/** Writes and independently decodes both conditions before making the numbered wipe. @throws On mismatch or media failure. */
export async function writePair(
  plate: string,
  guide: { pattern: string; frames: string[] },
  dir: string,
  plan: ReturnType<typeof pairPlan>,
) {
  await checkFrames(plate, plan.plate, plan.inputFrameCount, false);
  const [source, render, wipe] = pairFiles.map((name) => join(dir, name)) as [
    string,
    string,
    string,
  ];
  const sourceFilter = conditionFilter(plan.condition, false);
  const guideFilter = conditionFilter(plan.condition, true);
  // The reference visits the frame map's exact files, independently of image2's sequence selection.
  const guideList = new Blob(
    guide.frames.map((path) => `file 'file:${path.replaceAll("'", "'\\''")}'\nduration 0.04\n`),
  );
  const hashes = {
    source: await referenceHashes(["-i", plate], sourceFilter, plan, "source"),
    guide: await referenceHashes(
      ["-protocol_whitelist", "file,pipe", "-f", "concat", "-safe", "0", "-i", "pipe:0"],
      guideFilter,
      plan,
      "guide",
      guideList,
    ),
  };
  const hold = plan.frameCount - plan.inputFrameCount;
  for (const [role, inputs, path, filter] of [
    ["source", ["-i", plate], source, sourceFilter],
    [
      "guide",
      ["-framerate", String(fps), "-start_number", "1", "-i", guide.pattern],
      render,
      guideFilter,
    ],
  ] as const) {
    await run(
      [
        ...ffmpeg,
        "-threads",
        "2",
        ...inputs,
        "-map",
        "0:v:0",
        "-vf",
        hold ? `${filter},tpad=stop=${hold}:stop_mode=clone` : filter,
        "-c:v",
        "libx264",
        "-qp",
        "0",
        "-preset",
        "fast",
        "-threads",
        "2",
        "-fps_mode",
        "passthrough",
        "-video_track_timescale",
        String(fps),
        ...colour,
        "-movflags",
        "+faststart",
        path,
      ],
      path,
    );
    await verifyCondition(path, plan, hashes[role]);
  }
  const position = `W*(0.15+0.7*N/${plan.frameCount})`;
  const title = `SOURCE        Plate index %{eif\\:min(n\\,${plan.inputFrameCount - 1})\\:d}        GUIDE`;
  await run(
    [
      ...ffmpeg,
      "-i",
      source,
      "-i",
      render,
      "-filter_complex",
      `[0:v][1:v]blend=all_expr='if(lt(X,${position}),A,B)':shortest=1,pad=iw:ih+32:0:32,drawtext=text='${title}':x=(w-tw)/2:y=7:fontsize=16:fontcolor=white`,
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-threads",
      "2",
      ...colour,
      "-movflags",
      "+faststart",
      wipe,
    ],
    wipe,
  );
  return hashes;
}
