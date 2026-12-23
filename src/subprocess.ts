/** Runs a local probe with a bounded lifetime and returns its stdout. @throws On spawn failure, timeout or nonzero exit. */
export async function probeCommand(command: string[], timeout: number, stdin?: Blob) {
  const signal = AbortSignal.timeout(timeout);
  const child = Bun.spawn(command, {
    stdin: stdin ?? "ignore",
    stdout: "pipe",
    stderr: "ignore",
    signal,
    killSignal: "SIGKILL",
  });
  const stdout = child.stdout.pipeThrough(new TransformStream<Uint8Array>(), { signal });
  const [exit, output] = await Promise.all([child.exited, new Response(stdout).bytes()]).catch(
    (error: unknown) => {
      if (signal.aborted) throw new Error(`${command[0]} timed out.`, { cause: error });
      throw error;
    },
  );
  if (exit !== 0 || signal.aborted) throw new Error(`${command[0]} failed or timed out.`);
  return output;
}
