import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { z } from "zod";
import { probeCommand } from "../subprocess.ts";

const approvalPath = ".amp/in/preflight-approvals.json";
const approval = z.object({
  licenseBasis: z.string().trim().min(1),
  intendedUse: z.string().trim().min(1),
});
const approvalFile = z.record(z.string(), z.unknown());
const sam = approval.extend({ checkpointAccess: z.literal(true) });

/** Reads model permissions from the ignored local approvals file, denying missing or invalid entries. */
export async function permissions() {
  let approvals: Record<string, unknown> = {};
  try {
    await probeCommand(["git", "check-ignore", "--quiet", "--", approvalPath], 2000);
    if ((await realpath(approvalPath)) === resolve(approvalPath)) {
      approvals = approvalFile.parse(await Bun.file(approvalPath).json());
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
