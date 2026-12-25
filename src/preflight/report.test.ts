import { expect, test } from "bun:test";
import { readinessReport, type Facts } from "./report.ts";

const ready: Facts = {
  ffmpeg: true,
  ffprobe: true,
  blender: true,
  vistaEnvironment: true,
  vistaApproval: true,
  pi3xApproval: true,
  sam3Approval: true,
  h3Approval: true,
  generationNodes: true,
  finishingNodes: true,
  meridianAssets: true,
  pi3xCheckpoint: true,
  sam3Checkpoint: true,
  roundtrip: true,
  freeCudaBytes: 120 * 1024 ** 3,
};
const timestamp = "2026-12-23T00:00:00.000Z";

test("a missing node, permission, or environment blocks only the stages that need it", () => {
  const report = readinessReport(
    {
      ...ready,
      vistaEnvironment: undefined,
      generationNodes: "Missing MiniMaxH3ReferenceToVideo",
      h3Approval: "No H3 approval",
    },
    timestamp,
  );
  expect(report).toMatchObject({
    version: 1,
    timestamp,
    stages: {
      preview: { status: "ready" },
      reconstruction: { status: "blocked" },
      generation: { status: "blocked" },
      finishing: { status: "ready" },
    },
  });
  const failures = report.stages.generation.checks.filter((check) => check.status === "blocked");
  expect(failures.map((check) => check.detail)).toEqual([
    "No H3 approval",
    "Missing MiniMaxH3ReferenceToVideo",
    expect.stringMatching(/not run/i),
  ]);
  expect(failures.every((check) => !!check.nextAction)).toBe(true);
});

test.each([
  [73, 88],
  [243, 113],
] as const)("a %i-frame generation plan requires %i GiB of free CUDA memory", (frames, gib) => {
  const bytes = gib * 1024 ** 3;
  for (const [freeCudaBytes, status] of [
    [bytes - 1, "blocked"],
    [bytes, "ready"],
  ] as const) {
    const report = readinessReport({ ...ready, freeCudaBytes }, timestamp, frames);
    expect(report.stages.generation.status).toBe(status);
    expect(report.stages.preview.status).toBe("ready");
    expect(report.stages.finishing.status).toBe("ready");
  }
});
