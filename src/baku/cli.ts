import type { BakuCall } from "./contract.ts";

/**
 * Connects to a named Baku session through the `ba` CLI, starting it on first use.
 * @throws (from the returned call) With Baku's own error code and message when a command fails.
 */
export function bakuSession(session: string, executable = ["ba"]): BakuCall {
  return async (tool, input) => {
    // MCP names use underscores where the CLI uses the first one as a dot: scene_object_inspect.
    const command = tool.replace("_", ".");
    const child = Bun.spawn([...executable, "--session", session, command, "--json", "-"], {
      stdin: new Blob([JSON.stringify(input)]),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, status] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    if (status !== 0) throw new Error(`${command} failed: ${stderr.trim() || stdout.trim()}`);
    return JSON.parse(stdout);
  };
}
