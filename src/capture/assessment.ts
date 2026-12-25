import { join } from "node:path";
import { z } from "zod";
import { probeCommand } from "../subprocess.ts";

/** The numbered JPEG stored alongside the assessment report. */
export const contactSheet = "contact-sheet.jpg";

/** Artist acknowledgements preserve the original findings and cannot waive a detected cut. */
export const assessmentOverrides = z.array(
  z.strictObject({
    finding: z.enum(["blur", "zoom", "rollingShutter", "parallax"]),
    who: z.string().trim().min(1),
    why: z.string().trim().min(1),
  }),
);

const frameRange = z.object({ start: z.int().nonnegative(), end: z.int().nonnegative() });
const finding = z.object({
  status: z.enum(["risk", "clear", "unknown", "pass", "weak"]),
  ranges: z.array(frameRange).min(1),
  evidence: z.string(),
  action: z.string(),
});
const analysis = z.object({
  report: z.object({
    verdict: z.enum(["candidate", "review", "reshoot", "new-trim-required"]),
    findings: z.object({
      cuts: finding,
      blur: finding,
      zoom: finding,
      rollingShutter: finding,
      parallax: finding,
    }),
    stabilization: z.string(),
    unmeasuredMotion: z.array(frameRange),
    contactSheet: z.object({
      file: z.literal(contactSheet),
      frames: z.array(z.object({ index: z.int().nonnegative(), seconds: z.number() })).min(1),
    }),
  }),
  jpeg: z.base64(),
});

/** Assesses a pinned local clip and returns the report and JPEG bytes. @throws If the clip cannot be decoded or analyzed. */
export async function assessCapture(source: string) {
  const bytes = await probeCommand(
    [
      "uv",
      "run",
      "--locked",
      "--project",
      join(import.meta.dir, "../.."),
      "python",
      join(import.meta.dir, "assess.py"),
      source,
    ],
    300_000,
  ).catch((cause: unknown) => {
    throw new Error(
      "Capture assessment failed. Use a readable, self-contained MP4, MOV or Matroska video and check that FFmpeg and FFprobe support fd: input.",
      { cause },
    );
  });
  const { report, jpeg } = analysis.parse(JSON.parse(new TextDecoder().decode(bytes)));
  return { report, jpeg: Buffer.from(jpeg, "base64") };
}
