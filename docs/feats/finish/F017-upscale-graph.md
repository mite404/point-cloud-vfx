# F017-upscale-graph

## Status

- Goal: enlarge approved frames with a separate ComfyUI graph that never triggers a generation.
- Outcome: Approved frames reach delivery size in order without queueing another generation job
- Initial priority: P1
- Effort: Medium
- Risk: medium; batch edges can drop or repeat a frame.
- Depends on: F015-comfy-jobs.
- Planned at: `13a346ada10e922d56fd4a8c756e70be6147ec50`, 2026-12-24
- Linear: ETH-187
- Local path: `docs/feats/finish/F017-upscale-graph.md`

## Why this matters

The editor will try several upscalers. Each try must cost nothing beyond the enlargement.

## Current state

Read the merged F014 and F015 code first. `experiments/meridian/graph_probe.py` sketches the upscale
nodes, but attaches them to the generation graph. The runner has no upscale stage.

Measured on this orb on 2026-12-24, with ComfyUI 0.50.0 on the CPU:

- A randomly initialised ESRGAN network with 16 filters, 1 block and 2x scale, made with the
  installed `spandrel` package and saved as a safetensors file, loaded in `UpscaleModelLoader`.
- `ImageUpscaleWithModel` and a Lanczos `ImageScale` then turned two 1344 x 768 frames into 1920 x
  1080 frames in 21 seconds.
- 1344 x 768 is 1.75:1 and 1920 x 1080 is 1.78:1, so a direct resize stretches the picture.

ETH-193 records that preflight does not check whether Lanczos resizing is available.

## Approach

Add an `upscale` stage that reads approved native or repaired frames and builds its own graph. Send
it through F015's job path. Use a generated test network to prove the wiring, and a plain Lanczos
resize as the control.

## Scope

- In: upscale graph, small batches, framing from F013's record when present, control resize, tests.
- In: the ETH-193 check.
- Out: downloading an upscale model, judging sharpness, and repairs. ETH-187 stays open for a real
  model that Ethan approves.

## Steps

1. **Build a separate graph**. Read frames from disk, with no link to the generation graph.
2. **Fit without stretching**. Apply the recorded crop or padding, then scale evenly to the plate's
   width and height. Take the size from the plate, never from a constant.
3. **Work in batches**. Keep memory within limits and keep frame order across batch edges.
4. **Save lossless frames**. Number them by plate index.
5. **Add a control**. Write a plain resize of the same frames for comparison.
6. **Isolate the cost**. A changed upscaler must rerun only this stage.

## Test plan

- Number 73 small frames visibly. Upscale them in batches that do not divide 73 evenly. Read back
  every number once and in order. Overlap two batches by one frame and prove that the test fails.
- Draw a circle and check that it is still round at 1920 x 1080, 1080 x 1920 and 1080 x 1080.
- With `COMFYUI_URL` set, run the real graph on this orb with the generated test network. Create
  that file during the test, delete it afterwards and never commit it.
- Change the upscaler and count generation jobs. Expect zero.
- Ask for a model file that does not exist and expect a refusal before anything is queued.

## Why this approach?

- Without this structure: trying a new upscaler may silently repeat the paid stage.
- This buys: cheap experiments and a control that shows whether the upscaler helps at all.

## Files You'll Touch

| Path             | Role        | Contains                         | Edit or Read |
| ---------------- | ----------- | -------------------------------- | ------------ |
| `src/shot/`      | Shot runner | Upscale stage                    | Edit         |
| `src/comfy/`     | ComfyUI     | Upscale graph, batches and tests | Edit         |
| `src/preflight/` | Preflight   | Lanczos check                    | Edit         |
| `README.md`      | Guide       | Upscaler choice and control      | Edit         |

## Initial state / preflight

| Command                                        | Expected result              |
| ---------------------------------------------- | ---------------------------- |
| `bun run check`                                | Passes before the first edit |
| `curl -fsS http://127.0.0.1:8188/system_stats` | ComfyUI answers              |

## Done when

- Exactly 73 frames leave the stage at the plate's size, in order and without stretching.
- The real ComfyUI nodes run the graph on this orb with the generated test network.
- Changing the upscaler queues no generation job.
- `bun run check` and the cold review pass.
