import { expect, test } from "bun:test";
import { join } from "node:path";

test("saved clouds match a moving camera and box in two views", () => {
  const result = Bun.spawnSync([
    "uv",
    "run",
    "--locked",
    "--offline",
    "python",
    join(import.meta.dir, "scene_test.py"),
  ]);
  expect(result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
}, 30_000);
