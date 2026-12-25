import { isAbsolute } from "node:path";
import { z } from "zod";

const absolutePath = z.string().refine((path) => isAbsolute(path) && !path.includes("\0"), {
  message: "Expected an absolute local path",
});
const comfyPath = z
  .string()
  .refine(
    (path) =>
      path.split("/").every((part) => /^[\w. -]+$/.test(part) && ![".", ".."].includes(part)),
    { message: "Expected a relative ComfyUI path without traversal or filename substitutions" },
  );

/** Approved Meridian embedding lengths in frames. */
export const meridianLengths = [73, 90, 107, 124, 141, 158, 175, 243] as const;

/** User-authored settings for the pinned Meridian graph. */
export const meridianSettings = z
  .strictObject({
    width: z.int().positive(),
    height: z.int().positive(),
    frames: z.literal(meridianLengths),
    plate: comfyPath,
    guide: comfyPath,
    inputDir: absolutePath,
    assetsDir: absolutePath,
    seed: z.int().nonnegative(),
    outputPrefix: comfyPath,
    quality: z.enum(["turbo", "best"]).optional(),
    generationEstimate: z
      .strictObject({
        route: z.string().trim().min(1),
        amountMinor: z.int().nonnegative(),
        currency: z.string().regex(/^[A-Z]{3}$/),
      })
      .optional(),
  })
  .refine(({ plate, guide }) => plate !== guide, {
    path: ["guide"],
    message: "Guide must be distinct from plate",
  });

export type MeridianSettings = z.infer<typeof meridianSettings>;

const vista4dSettings = z.strictObject({
  size: z.enum(["384p", "720p"]).default("384p"),
  prompt: z
    .string()
    .trim()
    .min(1)
    .refine((text) => !text.includes("\0")),
  seed: z.int().nonnegative(),
});

/** Projects the shared shot settings without interpreting runner-managed state. */
export const shotConfig = z.object({
  version: z.literal(1),
  source: z.string().min(1),
  meridian: meridianSettings.optional(),
  vista4d: vista4dSettings.optional(),
  upscale: z
    .strictObject({
      frames: z.string().min(1),
      pairRecord: z.string().min(1).optional(),
      model: comfyPath.optional(),
    })
    .optional(),
});
