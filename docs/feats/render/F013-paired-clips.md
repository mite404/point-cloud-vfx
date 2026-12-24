# F013-paired-clips

## Status

- Goal: write the original and the guide as two clips that match frame for frame.
- Outcome: Source and guide clips share every frame index, size and timestamp or the run stops
- Initial priority: P0
- Effort: Medium
- Risk: medium; a one-frame shift has the right duration and looks almost right.
- Depends on: F012-guide-passes and F014-meridian-graph.
- Planned at: `13a346ada10e922d56fd4a8c756e70be6147ec50`, 2026-12-24
- Linear: ETH-182
- Local path: `docs/feats/render/F013-paired-clips.md`

## Why this matters

The generator assumes both clips show the same moment at each index. If they do not, it blends two
different poses.

## Current state

Read the merged F004, F012 and F014 code first. F004 owns the frame map. F014 owns the table of
canvas sizes and the list of allowed lengths. Reuse both.

For a 16:9 plate, the condition clips are 832 x 480 and the generated target is 1344 x 768. Neither
has the plate's exact shape, so pad them. Never crop: the model cannot generate what was cut off,
so delivery could not restore it. A 1:1 plate needs no padding. The canvas is only for the model.
F017 and F018 return to the plate's size.

## Approach

Write `cond_source.mp4` and `cond_render.mp4` from F004's plate frames and F012's guide frames.
Decode both again and compare them by index before publishing. Record the padding on the condition
and target canvases, so that F017 can cut the bars from generated frames before upscaling.

## Scope

- In: pairing, sizing, padding record, tail padding, decoded checks, review wipe and tests.
- Out: generation, retiming, automatic trimming, and cropping or stretching to fit.

## Steps

1. **Fit the canvas**. Pad both clips identically, never crop or stretch, and record the transform.
2. **Match the frame map**. Pair by plate index, not by position in a folder.
3. **Pad on request only**. Hold the last frame of both clips up to the next allowed length.
4. **Verify the decoded clips**. Compare count, size, timestamps, colour tags and frame identity.
5. **Reject bad pairs**. Refuse a shifted guide, swapped clips, or more than 243 frames.
6. **Show a wipe**. Write a synchronised comparison with frame numbers for approval.

## Test plan

- Draw a machine-readable frame number and a "source" or "guide" mark into test frames. Read them
  back from the decoded clips. Do not rely on container metadata.
- Shift the guide by one frame at equal length, then swap the two clips. Both must be refused.
- Give 73 frames and expect 73. Give 74 frames without padding and expect a refusal that names 90.
  Give 74 with padding and expect 90, with the last frame held in both clips. Give 244 and expect a
  refusal.
- Mark the plate's four edges and find all of them inside the padded canvas.
- Restore a padded frame with the recorded transform. State the pixel error limit. Cover 16:9,
  9:16, 4:3, 1:1, 2.33:1 and 1:2.33 plates.

## Why this approach?

- Without this structure: equal durations are taken as proof that two clips match.
- This buys: a pair that has been checked after encoding, which is what the generator reads.

## Files You'll Touch

| Path           | Role        | Contains                         | Edit or Read |
| -------------- | ----------- | -------------------------------- | ------------ |
| `src/shot/`    | Shot runner | Pair stage before generation     | Edit         |
| `src/render/`  | Passes      | Pairing, checks, wipe and tests  | Edit         |
| `src/conform/` | Conform     | Plate and frame map              | Read         |
| `src/comfy/`   | ComfyUI     | Canvas sizes and allowed lengths | Read         |
| `README.md`    | Guide       | Padding option and wipe          | Edit         |

## Initial state / preflight

| Command                  | Expected result              |
| ------------------------ | ---------------------------- |
| `bun run check`          | Passes before the first edit |
| `scripts/fetch-clips.sh` | Take A passes its checksum   |

## Done when

- Both decoded clips carry the same frame numbers and timestamps at 24 fps.
- The shifted, swapped, 74-frame and 244-frame cases give the results above.
- Recorded padding restores the original framing within the stated limit.
- Take A's plate and its preview guide form a valid 73-frame pair on this orb.
- `bun run check` and the cold review pass.
