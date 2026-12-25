import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { probeCommand } from "../subprocess.ts";
import { runShotCommand } from "../shot/cli.ts";

const scratch = join(import.meta.dir, "../../.amp/in");
const review = { finding: "parallax", who: "Camera operator", why: "Preview only" };

async function withTake(mode: string, check: (dir: string) => Promise<void>) {
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(join(scratch, "capture-test-"));
  try {
    await probeCommand(
      [
        "uv",
        "run",
        "python",
        join(import.meta.dir, "render_fixture.py"),
        join(dir, "take.mkv"),
        mode,
      ],
      30_000,
    );
    await Bun.write(join(dir, "shot.json"), JSON.stringify({ version: 1, source: "take.mkv" }));
    await check(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function assessmentStage(dir: string, command: string) {
  const args = command === "status" ? [command, dir] : [command, dir, "assess"];
  const output = await runShotCommand(args);
  if (!("stages" in output)) throw new Error("Shot command returned no stages");
  return output.stages.assess;
}

async function assess(dir: string, command = "run") {
  const stage = await assessmentStage(dir, command);
  expect(stage.state).toBe("verified");
  const path = join(dir, stage.output!);
  const report = await Bun.file(path).json();
  // No finding covers stabilization, so silence would read as a pass.
  expect(report.stabilization).toMatch(/^Not assessed\..*Check the camera/);
  return { path, report };
}

test.each([
  ["arc", "candidate", "pass", "clear", "Check framing"],
  ["pan", "reshoot", "weak", "clear", "Move the camera"],
  ["roll", "reshoot", "weak", "clear", "Move the camera"],
  ["zoom", "reshoot", "weak", "risk", "Move the camera"],
  ["slow-zoom", "reshoot", "weak", "risk", "Move the camera"],
  ["moving-subject-pan", "review", "unknown", "clear", "Check for fixed detail"],
  ["static", "reshoot", "weak", "clear", "Move the camera"],
  ["blank", "review", "unknown", "unknown", "Check for fixed detail"],
])(
  "assesses the %s camera path from the rendered take",
  async (mode, verdict, status, zoom, action) => {
    await withTake(mode, async (dir) => {
      const { report } = await assess(dir);
      expect(report.verdict).toBe(verdict);
      expect(report.findings.parallax).toMatchObject({
        status,
        ranges: expect.arrayContaining([
          expect.objectContaining({ start: expect.any(Number), end: expect.any(Number) }),
        ]),
        action: expect.stringContaining(action),
      });
      expect(report.findings.zoom.status).toBe(zoom);
    });
  },
  60_000,
);

test("a hard cut between sampled thumbnails requires a new trim and cannot be overridden", async () => {
  await withTake("cut", async (dir) => {
    const { report } = await assess(dir);
    expect(report.verdict).toBe("new-trim-required");
    expect(report.findings.cuts).toMatchObject({
      status: "risk",
      ranges: [{ start: 22, end: 23 }],
      action: expect.stringContaining("new trim"),
    });
    const path = join(dir, "shot.json");
    await Bun.write(
      path,
      JSON.stringify({
        ...(await Bun.file(path).json()),
        assessmentOverrides: [{ ...review, finding: "cuts" }],
      }),
    );
    await expect(runShotCommand(["run", dir, "assess"])).rejects.toThrow(/assessmentOverrides/);
  });
}, 60_000);

test.each(["matched-cut", "moving-cut"])(
  "finds the hard cut in %s",
  async (mode) => {
    await withTake(mode, async (dir) => {
      const { report } = await assess(dir);
      expect(report.findings.cuts).toMatchObject({
        status: "risk",
        ranges: [{ start: 22, end: 23 }],
      });
      expect(report.verdict).toBe("new-trim-required");
    });
  },
  60_000,
);

test.each([
  ["framing-cut", "new-trim-required", "risk"],
  ["modest-cut", "new-trim-required", "risk"],
  ["rapid-pan", "review", "unknown"],
])(
  "assesses an abrupt same-scene jump in %s",
  async (mode, verdict, status) => {
    await withTake(mode, async (dir) => {
      const { report } = await assess(dir);
      expect(report.findings.cuts).toMatchObject({
        status,
        ranges: expect.arrayContaining([{ start: 22, end: 23 }]),
      });
      expect(report.verdict).toBe(verdict);
    });
  },
  60_000,
);

test.each([
  ["steady-sweep", "clear"],
  ["slat-pan", "unknown"],
  ["blurred-pan", "unknown"],
])(
  "does not call the continuous %s a cut",
  async (mode, status) => {
    await withTake(mode, async (dir) => {
      const { report } = await assess(dir);
      expect(report.findings.cuts.status).toBe(status);
      expect(report.verdict).not.toBe("new-trim-required");
    });
  },
  60_000,
);

test("does not accumulate small zooms across a cut", async () => {
  await withTake("zoom-cut", async (dir) => {
    const { report } = await assess(dir);
    expect(report.verdict).toBe("new-trim-required");
    expect(report.findings.zoom.status).not.toBe("risk");
  });
}, 60_000);

test("a trackable arc cannot qualify an unmeasured tail", async () => {
  await withTake("arc-tail", async (dir) => {
    const { report } = await assess(dir);
    expect(report.verdict).toBe("review");
    expect(report.findings.blur).toMatchObject({
      status: "unknown",
      ranges: [{ start: 35, end: 72 }],
    });
    expect(report.findings.zoom).toMatchObject({
      status: "unknown",
      ranges: expect.arrayContaining([expect.objectContaining({ end: 72 })]),
    });
    expect(report.unmeasuredMotion).toContainEqual({ start: 69, end: 72 });
    expect(report.findings.rollingShutter.status).toBe("unknown");
    expect(report.findings.parallax.status).toBe("unknown");
  });
}, 60_000);

test("requires a self-contained video container and publishes nothing for a playlist", async () => {
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(join(scratch, "capture-container-"));
  try {
    await Bun.write(join(dir, "take.mp4"), "ffconcat version 1.0\n# Empty playlist\n");
    await Bun.write(join(dir, "shot.json"), JSON.stringify({ version: 1, source: "take.mp4" }));
    await expect(runShotCommand(["run", dir, "assess"])).rejects.toThrow(/self-contained/);
    expect((await assessmentStage(dir, "status")).state).toBe("pending");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 60_000);

test.each([
  ["blur", "blur", "risk", "Use a faster shutter", { start: 17, end: 27 }],
  ["wobble", "rollingShutter", "risk", "Repeat the move more slowly", undefined],
])(
  "reports %s with an actionable range",
  async (mode, finding, status, action, range) => {
    await withTake(mode, async (dir) => {
      const { report } = await assess(dir);
      expect(report.findings[finding]).toMatchObject({
        status,
        action: expect.stringContaining(action),
      });
      if (range) expect(report.findings[finding].ranges).toEqual([range]);
    });
  },
  60_000,
);

test("keeps source labels, persists the override and repairs a damaged sheet on resume", async () => {
  await withTake("static", async (dir) => {
    const original = await assess(dir);
    const manifest = join(dir, "shot.json");
    await Bun.write(
      manifest,
      JSON.stringify({ ...(await Bun.file(manifest).json()), assessmentOverrides: [review] }),
    );
    const reviewed = await assess(dir, "resume");
    expect(reviewed.path).not.toBe(original.path);
    expect(reviewed.report.verdict).toBe("reshoot");
    expect(reviewed.report.overrides).toEqual([review]);
    expect((await Bun.file(manifest).json()).assessmentOverrides).toEqual([review]);
    expect(reviewed.report.contactSheet.frames.at(0)).toEqual({ index: 0, seconds: 0 });
    expect(reviewed.report.contactSheet.frames.at(-1)).toEqual({ index: 48, seconds: 2 });
    expect(reviewed.report.contactSheet.frames).toContainEqual({ index: 9, seconds: 0.375 });
    const sheet = join(dirname(reviewed.path), reviewed.report.contactSheet.file);
    expect(new Uint8Array(await Bun.file(sheet).arrayBuffer()).slice(0, 3)).toEqual(
      Uint8Array.of(255, 216, 255),
    );
    await Bun.write(sheet, "damaged");
    expect((await assessmentStage(dir, "status")).state).toBe("stale");
    const repaired = await assess(dir, "resume");
    expect(repaired.path).not.toBe(reviewed.path);
    expect(repaired.report).toEqual(reviewed.report);
  });
}, 60_000);
