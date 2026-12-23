import { expect, test } from "bun:test";
import { probeCommand } from "./subprocess.ts";

test("a probe times out before a descendant closes inherited stdout", async () => {
  const start = performance.now();
  await expect(probeCommand(["sh", "-c", "sleep 2 & wait"], 100)).rejects.toThrow(/timed out/i);
  expect(performance.now() - start).toBeLessThan(1000);
});
