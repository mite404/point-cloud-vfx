import { join } from "node:path";
import { z } from "zod";
import { probeCommand } from "../subprocess.ts";

/** Optional cloud sampling settings, in solve units and solve pixels. */
export const cloudOptions = z.strictObject({
  density: z.enum(["preview", "full"]).default("full"),
  pointSpacing: z.number().positive().optional(),
  subjectMarginPixels: z.int().min(0).max(256).default(3),
  cleanEdges: z.boolean().default(true),
});

/** Resolves sampling defaults before hashing or running the cloud. */
export function cloudSettings(options?: z.infer<typeof cloudOptions>) {
  const { density, pointSpacing, subjectMarginPixels, cleanEdges } =
    options ?? cloudOptions.parse({});
  return {
    density,
    pointSpacing: pointSpacing ?? (density === "full" ? 0.01 : 0.04),
    subjectMarginPixels,
    cleanEdges,
  };
}

const pointFiles = (prefix: string) =>
  ["xyz", "rgb", "source"].map((name) => `${prefix}-${name}.npy`);

/** Lists the point arrays covered by a verified cloud's digest. */
export function cloudFiles(count: number) {
  return [
    ...pointFiles("set"),
    ...Array.from({ length: count }, (_, i) =>
      pointFiles(`subject/${String(i).padStart(5, "0")}`),
    ).flat(),
  ];
}

/** Builds the staged cloud from pinned, verified input paths. @throws If conversion fails. */
export async function runCloud(
  plate: string,
  solve: string,
  masks: string,
  destination: string,
  settings: ReturnType<typeof cloudSettings>,
) {
  const output = await probeCommand(
    [
      "uv",
      "run",
      "--locked",
      "--offline",
      "--directory",
      join(import.meta.dir, "../.."),
      "python",
      "-B",
      "-m",
      "src.cloud.cloud",
      plate,
      solve,
      masks,
      destination,
      JSON.stringify(settings),
    ],
    // Real depth took over 5 minutes for 73 frames at 0.02 spacing.
    1_800_000,
  );
  const error = new TextDecoder().decode(output).trim();
  if (error) throw new Error(`Cloud: ${error}`);
}
