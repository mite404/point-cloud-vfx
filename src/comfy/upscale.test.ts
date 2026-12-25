import { expect, test } from "bun:test";
import { upscaleBatchSize } from "./upscale.ts";

const hd = { width: 1920, height: 1080 };

test.each([
  ["full HD frames without a model", hd, hd, false, 4],
  ["full HD frames a 4x model takes to 8K", hd, hd, true, 1],
  ["Meridian frames through a model", hd, { width: 1344, height: 756 }, true, 2],
  ["small frames through a model", hd, { width: 48, height: 32 }, true, 4],
  ["a large plate without a model", { width: 5120, height: 2880 }, hd, false, 1],
] as const)("batches %s", (_, plate, crop, model, count) => {
  expect(upscaleBatchSize(plate, crop, model)).toBe(count);
});

test("refuses a delivery frame that exceeds the budget", () => {
  expect(() => upscaleBatchSize({ width: 7680, height: 4320 }, hd, false)).toThrow("budget");
});
