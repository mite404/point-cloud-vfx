import { expect, test } from "bun:test";
import { needsOrb } from "./keep-awake.ts";

const now = Date.parse("2026-12-23T12:00:00Z");
const recent = "2026-12-23T11:55:00Z";
const queued = { stage: "queued", stageSince: null };

test.each([
  ["a worker is building", true, [{ stage: "building", stageSince: recent }], true],
  ["the Foreman can act", true, [{ stage: "escalated", stageSince: recent }], true],
  [
    "the next ticket is about to dispatch",
    true,
    [{ stage: "accepted", stageSince: recent }, queued],
    true,
  ],
  [
    "every ticket is finished",
    true,
    [
      { stage: "accepted", stageSince: recent },
      { stage: "merged", stageSince: recent },
    ],
    false,
  ],
  [
    "a parked ticket holds the queue for the owner",
    true,
    [{ stage: "parked", stageSince: recent }, queued],
    false,
  ],
  ["the factory is paused", false, [{ stage: "building", stageSince: recent }], false],
  [
    "no ticket has changed stage for two hours",
    true,
    [{ stage: "building", stageSince: "2026-12-23T09:59:00Z" }, queued],
    false,
  ],
])("orb lease when %s", (_case, enabled, tasks, expected) => {
  expect(needsOrb({ enabled, tasks }, now)).toBe(expected);
});
