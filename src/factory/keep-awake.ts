import { z } from "zod";

// The part of the factory dashboard's `/api/status` reply that decides whether work can continue.
const factoryStatus = z.object({
  enabled: z.boolean(),
  tasks: z.array(z.object({ stage: z.string(), stageSince: z.iso.datetime().nullable() })),
});

const finished = new Set(["accepted", "merged", "published", "planned"]);
// ponytail: fixed ceiling on paying for a stuck factory; raise it if a real ticket builds for longer.
const stuckAfterMs = 2 * 60 * 60 * 1000;

/**
 * Whether the orb must stay awake for the factory. A parked ticket waits for the owner and holds
 * the queue, so the orb may sleep until the owner returns.
 *
 * @param status The body of the dashboard's `/api/status` reply.
 * @throws {z.ZodError} When the reply does not have the expected shape.
 */
export function needsOrb(status: unknown, now: number): boolean {
  const { enabled, tasks } = factoryStatus.parse(status);
  const lastChange = Math.max(...tasks.map((task) => Date.parse(task.stageSince ?? "") || 0));
  return (
    enabled &&
    tasks.some((task) => !finished.has(task.stage)) &&
    !tasks.some((task) => task.stage === "parked") &&
    now - lastChange < stuckAfterMs
  );
}
