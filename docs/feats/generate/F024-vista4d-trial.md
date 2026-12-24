# F024-vista4d-trial

## Status

- Goal: hand a 49-frame shot and its Blender guide to Vista4D without running the model.
- Outcome: A 49-frame shot writes Vista4D's input folder and the exact command for a rented GPU
- Initial priority: P1
- Effort: Medium
- Risk: medium; a wrong camera convention or a missing mask still produces a plausible video.
- Depends on: F012-guide-passes.
- Planned at: `575d12d9`, 2026-12-24
- Linear: ETH-191
- Local path: `docs/feats/generate/F024-vista4d-trial.md`

## Why this matters

H3 is not licensed for use in the US. Vista4D's weights are labelled Apache 2.0 and take the same
source clip and point render, so the owner can test the workflow with it.

## Current state

Read the merged F005, F006, F011 and F012 code first. Conform already accepts `frameCount: 49`.

Facts read from Vista4D at `0aebdee6384af74868c1ce392719bbe619a405ef`:

- `scripts/inference/inference.py` reads `video_src.mp4`, `video_pc.mp4` and `cameras_tgt.npz` from
  one folder. It requires a prompt.
- It also reads the folders `alpha_mask_src`, `dynamic_mask_src`, `alpha_mask_pc` and
  `dynamic_mask_pc`. **A missing folder silently becomes all true.**
- `utils/media.py` reads mask PNGs named `00000.png` upward, white above 127. The camera file holds
  `cam_c2w` and `intrinsics`, one `fx, fy, cx, cy` row per frame at the output size.
- `utils/point_cloud/render_video.py` takes cameras in the convention the solve saves in
  `cameras.npz`. Its own renderer leaves holes black.
- The checkpoints are 672 x 384 (`384p49_step=30000`) and 1280 x 720 (`720p49_step=3000`), both 49
  frames. The script centre-crops anything of another shape.

## Approach

Add a dry run like `bun run meridian`: `bun run vista4d <shot.json> <new-output-directory>`. It
converts F012's passes and writes the input folder and a recipe. A new `vista4d` block in
`shot.json` holds `size` (`384p`, the default, or `720p`), `prompt` and `seed`.

## Scope

- In: the setting, the input folder, padding, camera conversion, masks, recipe and tests.
- Out: running the model, job dispatch, finishing its frames and comparing pictures.
- Out: mirrored or otherwise edited scenes. They need the edited scene rendered from the source
  camera as `video_src.mp4`, which is a later ticket.
- Out: downloading weights or cloning Vista4D.

## Steps

1. **Require 49 frames**. Refuse any other length and name 49 in the message.
2. **Pad without cropping**. Fit plate and guide onto the chosen size and record the padding. Mark
   padded pixels false in both alpha masks.
3. **Write the input folder**. Encode both videos at 24 fps with black holes. Write all four mask
   folders: coverage and subject matte for the guide, and the plate frame and its subject matte.
4. **Convert the camera**. Write the approved camera in the solve's convention, with intrinsics
   adjusted for resize and padding.
5. **Refuse an edited scene**. A scene with the mirror on must fail and name the mirror.
6. **Write the recipe**. Give the exact inference command, the model files it needs, size, seed and
   padding. Publish the folder only after every file is written.

## Test plan

- Read the folder back as `utils/media.py` does: 49 frames at the chosen size and 49 masks in each
  folder.
- Project marked points through `cameras_tgt.npz` and find them in `video_pc.mp4` within 1 pixel.
  Flip one axis and prove that the test fails.
- Give 48 and 73 frames. Both must be refused.
- Mark a 16:9 plate's four edges. All four must survive at both sizes. `720p` adds no padding.
- Check that guide holes are black where `alpha_mask_pc` is empty, within a stated tolerance.
- Turn the mirror on. The run must be refused and must write nothing.

## Why this approach?

- Without this structure: someone assembles the folder by hand, and a missing mask goes unnoticed.
- This buys: one folder to copy to a rented GPU, and one command to run there.

## Files You'll Touch

| Path           | Role        | Contains                          | Edit or Read |
| -------------- | ----------- | --------------------------------- | ------------ |
| `src/shot/`    | Shot runner | The `vista4d` settings            | Edit         |
| `src/vista4d/` | Vista4D     | Input folder, recipe and tests    | Create       |
| `src/render/`  | Passes      | Guide colour, coverage and matte  | Read         |
| `src/solve/`   | Solve       | Camera convention                 | Read         |
| `package.json` | Scripts     | The `vista4d` command             | Edit         |
| `README.md`    | Guide       | The settings, command and limits  | Edit         |

## Initial state / preflight

| Command         | Expected result              |
| --------------- | ---------------------------- |
| `bun run check` | Passes before the first edit |

## Done when

- A 49-frame shot produces a folder that holds every input `inference.py` reads.
- Camera points land within 1 pixel, and no edge of the plate is cropped at either size.
- 73 frames, a mirrored scene and a missing mask are refused.
- Nothing is downloaded or run, and `bun run check` and the cold review pass.
