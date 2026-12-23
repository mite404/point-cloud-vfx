# F004-conform-plate

## Status

- Goal: make a 24 fps working plate whose every frame maps back to its source timestamp.
- Outcome: Working plate conforms to 24 fps with an invertible frame and lens map
- Initial priority: P0
- Effort: Medium
- Risk: high; a one-frame offset here invalidates every later comparison.
- Depends on: F003-capture-assessment.
- Planned at: `d3e8ccc93e9c91160bd584788aa0cd52ab83afae`, 2026-12-23
- Linear: ETH-173
- Local path: `docs/feats/prepare/F004-conform-plate.md`

## Why this matters

The guide and the plate must describe the same moment at every index. That starts here.

## Current state

Both test takes run at 24000/1001 fps, not 24. They are Rec.709, 1920 x 1080 and 8-bit. The first
proof needs exactly 73 frames.

## Approach

Add a conform stage. Read real presentation timestamps, choose the source frame for each 24 fps
output time, and record that map. Playback speed must not change. Record rotation, pixel aspect,
colour, crop and any lens undistortion with its inverse.

## Scope

- In: trim, timestamp map, Rec.709 plate, audio range, optional lens map, supplied track, tests.
- Out: estimating lens distortion, stabilising, retiming by interpolation and grading.

## Steps

1. **Map output to source**. Store output index, source index and source timestamp.
2. **Conform without speed change**. Cover 24, 23.976, 30 and variable frame rates.
3. **Preserve master and audio**. Prove the source hash is unchanged and cut audio to the range.
4. **Record picture transforms**. Apply rotation and pixel aspect once, and tag colour explicitly.
5. **Invert the lens map**. Undistort once when calibration is supplied and keep the inverse.
6. **Prove 73 frames**. Conform take A to exactly 73 frames with a numbered contact sheet.

## Test plan

- Generate clips with a visible frame counter and an audio click at a known time. Decode the plate
  and read the counter back. Do not trust container metadata.
- Round trip a calibration grid through the lens map and state the pixel error limit.
- Shift the map by one frame and prove that the test fails.

## Why this approach?

- Without this structure: frame rate filters drop or repeat frames and nobody can say which.
- This buys: an explicit map that later stages can check index by index.

## Files You'll Touch

| Path           | Role        | Contains                | Edit or Read |
| -------------- | ----------- | ----------------------- | ------------ |
| `src/shot/`    | Shot runner | Stage table             | Edit         |
| `src/conform/` | Conform     | Maps, FFmpeg and tests  | Create       |
| `README.md`    | Guide       | Trim and conform usage  | Edit         |

## Initial state / preflight

| Command                  | Expected result              |
| ------------------------ | ---------------------------- |
| `bun run check`          | Passes before the first edit |
| `scripts/fetch-clips.sh` | Both takes pass checksums    |

## Done when

- First frame, last frame, duration and sync are correct at every tested frame rate.
- Take A gives exactly 73 decoded frames and the source hash is unchanged.
- The calibration grid survives the lens round trip within the stated limit.
- `bun run check` and the cold review pass.
