import { join } from "node:path";
import { z } from "zod";
import { probeCommand } from "../subprocess.ts";

/** Matte layers with independent artist coverage. */
export const matteKinds = ["subject", "sky"] as const;

/** Subject text prompts for missing masks. Sky always uses its own prompt. */
export const maskOptions = z.strictObject({
  keywords: z.array(z.string().trim().min(1)).min(1).default(["person"]),
});

/** Returns the canonical zero-based PNG names for the solve grid. */
export function matteNames(count: number) {
  return Array.from({ length: count }, (_, i) => `${String(i).padStart(5, "0")}.png`);
}

type Shape = { count: number; width: number; height: number };

/** Validates artist snapshots or composites the final masks and overlays. @throws On invalid input or output failure. */
export async function processMasks(
  mode: "validate" | "compose",
  candidate: string,
  plate: string,
  { count, width, height }: Shape,
  generation: { checkpointSha256: string; passes: Record<string, string[]> } | null = null,
) {
  const output = await probeCommand(
    [
      "uv",
      "run",
      "--locked",
      "--offline",
      "--project",
      join(import.meta.dir, "../.."),
      "python",
      join(import.meta.dir, "masks.py"),
      mode,
      candidate,
      plate,
      String(count),
      String(width),
      String(height),
      JSON.stringify(generation),
    ],
    300_000,
  );
  const error = z
    .string()
    .nullable()
    .parse(JSON.parse(new TextDecoder().decode(output)));
  if (error !== null) throw new Error(error);
}
