import { expect, test } from "bun:test";

test.each([
  ["geometry", "saved clouds match a moving camera and retain the right subject pixels"],
  ["edges", "blurred outlines snap to a surface and two performers keep their own depth"],
  ["report", "the cloud worker leaves an existing report target untouched"],
  ["subject", "a renamed subject directory cannot redirect later point files"],
  ["voxels", "points far from the camera merge in the same order as near ones"],
])(
  "cloud %s: %s",
  (check) => {
    const result = Bun.spawnSync([
      "uv",
      "run",
      "--locked",
      "--offline",
      "python",
      "-B",
      "-m",
      "src.cloud.scene_test",
      check,
    ]);
    expect(result.stderr.toString()).toBe("");
    expect(result.exitCode).toBe(0);
  },
  30_000,
);
