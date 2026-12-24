# F015-comfy-jobs

## Status

- Goal: run approved ComfyUI jobs and recover their exact outputs after a disconnect.
- Outcome: An approved job is sent once, survives a disconnect and returns only its own frames
- Initial priority: P0
- Effort: Large
- Risk: high; a duplicate submission spends real money once a paid server is used.
- Depends on: F014-meridian-graph.
- Planned at: `13a346ada10e922d56fd4a8c756e70be6147ec50`, 2026-12-24
- Linear: ETH-184
- Local path: `docs/feats/generate/F015-comfy-jobs.md`

## Why this matters

One generation may cost several dollars. If the connection drops, the runner must find the job it
already paid for and must not start another.

## Current state

Read `src/comfy/client.ts` and `src/shot/cli.ts` first. The client refuses any address outside this
machine and already sends a small graph and fetches its image by prompt ID. The runner already
records spend approvals and blocks after an attempt with unknown status. Its `generation` stage is
still a JSON fixture. ETH-195 records that `cancel` fails when the source clip is offline.

ComfyUI 0.50.0 runs on this orb's CPU at port 8188. It has `LoadVideo`, `GetVideoComponents`,
`ImageScale` and `SaveImage`.

## Approach

Replace the `generation` fixture with one job path that takes any checked graph. Add a stand-in
graph that resizes the guide clip to the target canvas using core nodes only. It costs nothing,
needs no model and gives later stages real frames. Its output is always labelled `stand-in`.

## Scope

- In: dry run, approval check, private inputs, submit, progress, cancel, recovery, fetch and tests.
- In: the stand-in graph, and the ETH-195 fix, because cancelling a paid job must always work.
- Out: remote servers, renting compute, uploads outside this machine and running Meridian.
- Keep the loopback restriction. A remote server is a separate decision for Ethan.

## Steps

1. **Show a dry run**. List the graph, input files, address, output sizes and estimated cost.
2. **Bind the approval**. Tie it to the exact graph, inputs, address and spending limit.
3. **Submit once**. Save a client job ID before sending and the prompt ID as soon as it returns.
4. **Recover after a disconnect**. Look the job up again. If its status is unknown, stop and ask.
5. **Fetch only this job**. Use its history entry, then check frame count, size and order.
6. **Fail and cancel cleanly**. Keep evidence and never publish a partial result as finished.

## Test plan

- With `COMFYUI_URL` set, run the stand-in graph for two shots at once on this orb. Give each shot
  its own colours and check that no frame crosses over.
- Close the connection after the server accepts a job, then resume. Count the server's jobs and
  expect one.
- Close it before the prompt ID arrives. Expect a stop that asks for a decision, not a second job.
- Use a local test server for a rejected prompt, an out-of-memory error, a missing frame and a
  history entry that belongs to another job. None may publish a result.
- Change the graph, address or spending limit after approval. Each must cancel the approval.
- Move the source clip away and check that `cancel` still works.

## Why this approach?

- Without this structure: a retry after a network fault can pay twice.
- This buys: the paid path is proved with free jobs, and later stages get frames to work on.

## Files You'll Touch

| Path         | Role        | Contains                           | Edit or Read |
| ------------ | ----------- | ---------------------------------- | ------------ |
| `src/shot/`  | Shot runner | Generation stage, approval, cancel | Edit         |
| `src/comfy/` | ComfyUI     | Jobs, stand-in graph and tests     | Edit         |
| `README.md`  | Guide       | Dry run, approval and recovery     | Edit         |

## Initial state / preflight

| Command                                        | Expected result              |
| ---------------------------------------------- | ---------------------------- |
| `bun run check`                                | Passes before the first edit |
| `curl -fsS http://127.0.0.1:8188/system_stats` | ComfyUI answers              |

CI has no ComfyUI. Tests that need it must skip when `COMFYUI_URL` is unset, as they do today. Run
them locally and record the result.

## Done when

- Two shots run together on the real server with no mixed frames.
- A disconnect after acceptance leads to exactly one job.
- An unknown status stops the run and asks for a decision.
- Stand-in frames are labelled and can never be reported as a finished generation.
- `bun run check` and the cold review pass.
