import { constants } from "node:fs";
import { copyFile, mkdir, open, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { z } from "zod";
import { bakuSession } from "../baku/cli.ts";
import { fdPath } from "../publish.ts";
import { probeCommand } from "../subprocess.ts";
import { build } from "./build.ts";

const vector = z.tuple([z.number(), z.number(), z.number()]);

/** Scene calibration in solve coordinates and an optional example move in Blender coordinates. */
export const sceneOptions = z.strictObject({
  distance: z
    .strictObject({ fromPoint: vector, toPoint: vector, metres: z.number().positive() })
    .optional(),
  ground: z.strictObject({ origin: vector, normal: vector }).optional(),
  move: z
    .discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("slide"), amount: z.number() }),
      z.strictObject({
        kind: z.literal("orbit"),
        amount: z.number().min(-180).max(180),
        target: vector,
      }),
    ])
    .optional(),
});

/** Relative paths of the static and frame-addressable render geometry in a scene bundle. */
export function sceneCacheFiles(count: number) {
  return [
    "cloud-full/set.ply",
    ...Array.from({ length: count }, (_, i) => `cloud-full/frame-${i + 1}.ply`),
  ];
}

/** Builds a portable Blender bundle from a private snapshot of verified inputs. @throws On invalid inputs or failed save. */
export async function runScene(
  root: string,
  destination: string,
  count: number,
  options?: z.infer<typeof sceneOptions>,
) {
  const args = ["python", "-B", "-m", "src.scene.inputs", root, JSON.stringify(options ?? {})];
  const bytes = await probeCommand(
    ["uv", "run", "--locked", "--offline", "--directory", join(import.meta.dir, "../.."), ...args],
    300_000,
  );
  const input: unknown = JSON.parse(new TextDecoder().decode(bytes));
  const problem = z.object({ error: z.string() }).safeParse(input);
  if (problem.success) throw new Error(`Scene: ${problem.data.error}`);
  const counts = z.object({
    setCount: z.int().nonnegative(),
    subjectCounts: z.array(z.int().nonnegative()).length(count),
  });
  const description = z
    .looseObject({
      plate: z.object({ width: z.int().min(4), height: z.int().min(4) }),
      frameCount: z.literal(count),
      fps: z.literal(24),
      scale: z.object({
        units: z.enum(["metres", "relative"]),
        metresPerUnit: z.number().optional(),
      }),
      geometry: z.string().nullable(),
      ...counts.shape,
      preview: counts,
    })
    .parse(input);
  const path = join(root, "camera.blend");
  const call = bakuSession(`scene-${crypto.randomUUID()}`);
  try {
    const reply = await call("script_run", {
      code: build,
      root,
      params: { ...description, clip: join(root, "plate.mov"), move: options?.move },
      offline_assets: true,
      no_default_extensions: true,
      timeout_ms: 300_000,
      post: { save: path },
    });
    z.object({
      result: z.literal(true),
      post: z.object({ save: z.object({ path: z.literal(path) }) }),
    }).parse(reply);
  } finally {
    await call("session_shutdown", {}).catch(() => {});
  }
  await copyFile(path, join(destination, "camera.blend"), constants.COPYFILE_EXCL);
  await copyFile(join(root, "plate.mov"), join(destination, "plate.mov"), constants.COPYFILE_EXCL);
  const cachePath = join(destination, "cloud-full");
  await mkdir(cachePath);
  await using cache = await open(cachePath, constants.O_DIRECTORY | constants.O_NOFOLLOW);
  for (const name of sceneCacheFiles(count)) {
    await copyFile(
      join(root, name),
      join(fdPath(cache), basename(name)),
      constants.COPYFILE_EXCL,
    );
  }
  await cache.sync();
  const { plate, frameCount, fps, scale, geometry, setCount, subjectCounts, preview } = description;
  const record = {
    version: 2,
    plate,
    frameCount,
    fps,
    scale,
    geometry,
    setCount,
    subjectCounts,
    preview,
  };
  await writeFile(join(destination, "result.json"), `${JSON.stringify(record, null, 2)}\n`, {
    flag: "wx",
  });
}
