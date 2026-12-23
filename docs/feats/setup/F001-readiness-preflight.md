# F001-readiness-preflight

## Status

- Goal: tell an artist which stages this machine can run before any footage is touched.
- Outcome: Readiness report separates preview, reconstruction, generation and finishing
- Initial priority: P0
- Effort: Medium
- Risk: elevated; a false "ready" could start an unlicensed download or paid job later.
- Depends on: nothing.
- Planned at: `0b37a95028ad472d206c82cb4d2f4206b444bab9`, 2026-12-23
- Linear: ETH-170
- Local path: `docs/feats/setup/F001-readiness-preflight.md`

## Why this matters

The [PRD](../../point-cloud-prd.md) puts setup first. An artist should learn that generation is
blocked by a licence or by memory before preparing a shot, and local preparation should still work.

## Current state

`src/baku/` holds the only application code: a Zod contract and a `ba` CLI transport. Nothing
checks FFmpeg, ComfyUI, memory or model permission. `experiments/meridian/graph.json` names the
node classes generation needs. `experiments/meridian/LICENSE` is the MiniMax H3 licence. It
excludes the US, EU, UK and South Korea, and covers outputs as well as weights.

## Approach

Add `bun run preflight`. It gathers facts through small probes, then one pure function turns facts
into a report. The report has a version, a timestamp and four stages: preview, reconstruction,
generation and finishing. Each stage is ready or blocked, lists its checks, and gives every failed
check a next action. Print readable text by default and the same report with `--json`.

## Scope

- In: the command, its probes, the ComfyUI client it needs, tests, `package.json` script, README.
- Out: installing tools, downloading weights, requesting SAM3 access or starting paid compute.
- Out: shot manifests, approvals for spend and job recovery, which belong to ETH-171 and ETH-184.

## Steps

1. **Report blocked stages separately**. Start with a failing test on the pure function. One
   missing requirement blocks only the stages that use it.
2. **Probe local tools safely**. Check FFmpeg, FFprobe, Blender through `ba`, Vista4D
   dependencies, memory and accelerator. A missing or hanging tool becomes a failed check.
3. **Check model permission first**. Block H3 unless a local, Git-ignored approval file records
   the model, the licence basis and the intended use. Treat Vista4D, Pi3X and SAM3 the same way.
   Never infer permission from a token, from the operating location or from a remote GPU.
4. **Compare ComfyUI node schemas**. Read `/object_info` and name each missing node class that
   `graph.json` or the finishing graph needs.
5. **Prove one image roundtrip**. Upload a small generated image, run LoadImage to SaveImage,
   wait on that prompt ID in `/history/{prompt_id}` and fetch only its output through `/view`.
   Compare pixels. Allow loopback endpoints only, and refuse others before sending anything.
6. **Document the command**. Add it to the README with one real report from this machine.

## Test plan

- Use a local HTTP server that copies the recorded shapes of a real ComfyUI for failure cases:
  missing node, rejected prompt, execution error, a second job's output, and a timeout.
- Record every request in the blocked cases. Assert that no upload, prompt or download occurred.
- Run the roundtrip against the real ComfyUI at `http://127.0.0.1:8188` when `COMFYUI_URL` is
  set. It runs on CPU in this orb. Keep it out of default CI and say so in the README.
- Cover both sides of each memory limit. Take limits from the PRD, not from the implementation.

## Why this approach?

- Without this structure: probes that decide readiness themselves let one missing GPU hide the
  fact that local preparation still works, or let a skipped check read as success.
- This buys: one function owns readiness, so an unknown fact always blocks and never passes.

## Files You'll Touch

| Path                               | Role              | Contains                     | Edit or Read |
| ---------------------------------- | ----------------- | ---------------------------- | ------------ |
| `src/preflight/`                   | Readiness command | Report, probes and tests     | Create       |
| `src/comfy/`                       | ComfyUI boundary  | Client and Zod reply schemas | Create       |
| `src/baku/cli.ts`                  | Baku transport    | Existing `ba` calls          | Read         |
| `experiments/meridian/graph.json`  | Node requirements | Generation node classes      | Read         |
| `package.json`, `README.md`        | Entry and guide   | Script and usage             | Edit         |

Build order: report function, ComfyUI client, probes, command, README. Fewer files are fine.

## Initial state / preflight

| Command                          | Expected result                                    |
| -------------------------------- | -------------------------------------------------- |
| `git status --short`             | Clean worktree                                     |
| `bun --version`                  | 1.5.0                                              |
| `bun run check`                  | Passed at the planning revision and in GitHub CI   |
| `curl 127.0.0.1:8188/object_info` | 724 node classes from ComfyUI 0.50.0 in this orb   |

## Done when

- A missing node, insufficient memory or unapproved H3 use each names the stage it blocks.
- Those cases cause zero weight downloads, media uploads, queued prompts and charges.
- Preview stays ready when only generation or reconstruction is blocked.
- A real image roundtrip returns the right output by prompt ID, with its versioned report saved in
  the README.
- `bun run check` passes on the clean candidate, and the cold review passes.
