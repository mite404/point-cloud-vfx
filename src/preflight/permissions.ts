import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { probeCommand } from "../subprocess.ts";

const approvalPath = ".amp/in/preflight-approvals.json";
const approval = z.object({
  licenseBasis: z.string().trim().min(1),
  intendedUse: z.string().trim().min(1),
});
const approvalFile = z.record(z.string(), z.unknown());
const sam = approval.extend({ checkpointAccess: z.literal(true) });

/** Reads model permissions from the harness checkout, denying missing or invalid entries. */
export async function permissions() {
  let approvals: Record<string, unknown> = {};
  try {
    const harness = await realpath(join(import.meta.dir, "../.."));
    await probeCommand(["git", "-C", harness, "check-ignore", "--quiet", "--", approvalPath], 2000);
    const path = join(harness, approvalPath);
    if ((await realpath(path)) === path) {
      approvals = approvalFile.parse(await Bun.file(path).json());
    }
  } catch {
    // A missing, tracked or unreadable file grants no permission.
  }
  return {
    vistaApproval: approval.safeParse(approvals.vista4d).success || "No Vista4D approval.",
    pi3xApproval: approval.safeParse(approvals.pi3x).success || "No Pi3X approval.",
    sam3Approval:
      sam.safeParse(approvals.sam3).success || "No SAM3 approval with checkpoint access.",
    h3Approval: approval.safeParse(approvals["minimax-h3"]).success || "No MiniMax H3 approval.",
  } as const;
}
