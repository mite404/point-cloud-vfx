import { join } from "node:path";
import { z } from "zod";
import { probeCommand } from "../subprocess.ts";

/** Explicit trim and optional picture transforms, in upright square-pixel coordinates. */
export const conformOptions = z.strictObject({
  startSeconds: z.union([z.number().nonnegative(), z.string().regex(/^\d{1,16}\/[1-9]\d{0,15}$/)]),
  frameCount: z.int().positive(),
  crop: z
    .strictObject({
      x: z.int().nonnegative(),
      y: z.int().nonnegative(),
      width: z.int().positive(),
      height: z.int().positive(),
    })
    .optional(),
  lens: z
    .strictObject({
      fx: z.number().positive(),
      fy: z.number().positive(),
      cx: z.number(),
      cy: z.number(),
      distortion: z.tuple([z.number(), z.number(), z.number(), z.number(), z.number()]),
    })
    .optional(),
  track: z.string().min(1).optional(),
});

async function runConform(args: string[]) {
  const output = await probeCommand(
    [
      "uv",
      "run",
      "--locked",
      "--project",
      join(import.meta.dir, "../.."),
      "python",
      join(import.meta.dir, "plate.py"),
      ...args,
    ],
    300_000,
  ).catch((cause: unknown) => {
    throw new Error("Plate conform could not run. Check uv, FFmpeg and FFprobe with fd: support.", {
      cause,
    });
  });
  const error = new TextDecoder().decode(output).trim();
  if (error) throw new Error(`Plate conform: ${error}`);
}

/** Writes a plate and its maps into a private stage directory. @throws On invalid or unreadable media. */
export function conformPlate(
  source: string,
  destination: string,
  options: z.infer<typeof conformOptions>,
) {
  return runConform([source, destination, JSON.stringify(options)]);
}

/** Decodes a staged plate and checks its trim and map against the pinned source. @throws On mismatch. */
export function validateConformPlate(
  source: string,
  plate: string,
  mapping: string,
  options: z.infer<typeof conformOptions>,
) {
  return runConform(["--validate", source, plate, mapping, JSON.stringify(options)]);
}
