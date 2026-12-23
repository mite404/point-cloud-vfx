import type { PluginAPI, Subscription } from "@ampcode/plugin";
import { needsOrb } from "../../src/factory/keep-awake.ts";

export const description = "Keeps the orb awake while the software factory has work it can do.";

const statusURL = "http://127.0.0.1:4310/api/status";

// Runner threads do not count as orb activity, so without a lease the orb pauses under the worker.
export default function (amp: PluginAPI) {
  let lease: Subscription | undefined;

  async function update() {
    const needed = await fetch(statusURL, { signal: AbortSignal.timeout(10_000) })
      .then((response) => response.json()) // → unknown
      .then((body) => needsOrb(body, Date.now())) // → boolean
      .catch(() => false); // No dashboard means no factory in this orb.
    if (needed && !lease) {
      lease = await amp.system.executor.keepAlive();
      amp.logger.log("Factory lease taken");
    } else if (!needed && lease) {
      lease.unsubscribe();
      lease = undefined;
      amp.logger.log("Factory lease released");
    }
  }

  const run = () => void update().catch((error) => amp.logger.log("Factory lease failed", error));
  run();
  const timer = setInterval(run, 60_000);
  amp.onDispose(() => {
    clearInterval(timer);
    lease?.unsubscribe();
  });
}
