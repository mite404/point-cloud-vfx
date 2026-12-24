# F007-coloured-point-cloud

## Status

- Goal: turn depth, cameras and masks into one coloured set and separate subject points per frame.
- Outcome: One clean coloured set and per-frame subject points project back within half a pixel
- Initial priority: P0
- Effort: Large
- Risk: high; one wrong axis or half-pixel shift breaks every camera match in Blender.
- Depends on: F006-editable-masks.
- Planned at: `fe3bc4644bebeb2d83cc543897571a5612a054d3`, 2026-12-23
- Linear: ETH-176
- Local path: `docs/feats/reconstruct/F007-coloured-point-cloud.md`

## Why this matters

This is the scene the artist edits. Ghosts of the performer or drifting walls cannot be fixed later.

## Current state

Read the merged F004 to F006 code first. No stage makes points yet.

Facts read from [Vista4D] at `0aebdee6384af74868c1ce392719bbe619a405ef`, mainly
`utils/point_cloud/point_cloud.py`, which is Apache 2.0:

- `unproject` treats depth as distance along the camera's z axis, not along the ray. It adds 0.5 to
  reach pixel centres, applies the inverse intrinsics, then `cam_c2w`.
- Its cameras look along +z, with x right and y down. The first camera is the world origin.
- It keeps a visibility value for every point in every frame. For 73 frames at 1280 x 720 that is
  67,276,800 points and 4.9 GB for that table alone. An orb has 3 GB of memory.
- It does not remove invalid depth. Depth is enlarged from 672 x 378, so values between a person and
  the wall behind them can lie in empty space.
- Real Pi3X intrinsics always centre the principal point. Real data cannot reveal a bug in handling
  an offset one.

## Approach

Add a `cloud` stage after `masks`. Port the few lines of projection maths to NumPy, credit the
source, and work through one frame at a time. Do not add PyTorch. Save the set once and the subject
once per source frame, as uncompressed little-endian `.npy` files. Baku has no Python, so F008 reads
their bytes from JavaScript.

## Scope

- In: the cloud stage, filtering, static merge, subject frames, metadata, measurements and tests.
- In: a preview density and full density from the same code, with point spacing as a setting.
- Out: Blender import and axis conversion (F008), meshing, hole filling and splats.
- Out: the real take's cloud. It needs the approved solve, so ETH-176 stays open for it.

## Steps

1. **Unproject known points**. Match hand-calculated positions for unequal focal lengths, an offset
   principal point, a rotated camera and a moved camera.
2. **Drop unusable pixels**. Remove sky, zero, negative and non-finite depth, and depth edges.
3. **Separate the subject**. Keep subject points by plate index. Leave a margin around the subject
   mask out of the set, so soft edges do not become ghosts. Keep the margin adjustable.
4. **Merge the set**. Combine repeated views of one surface at a chosen spacing. Keep each point's
   source frame and pixel so that a bad point can be traced. The merged set may be wider and taller
   than any one frame. Never trim it to the frame.
5. **Colour from the plate**. Sample the F004 plate through F005's pixel transform. Do not sample
   Vista4D's compressed `video.mp4`. Record the colour space.
6. **Measure both densities**. Record point counts, peak memory, disk use and time for preview and
   full density. Save axes, units, scale and sampling settings with the points.

## Test plan

- Build a scene from two textured planes at different depths and a moving box, seen by a camera that
  moves and turns. Calculate depth from the geometry with separate test code.
- Project the saved points with separate test code into their source view and into a second view
  from another position. Compare with pixels calculated from the scene. The straight-line error must
  be at most 0.5 pixel in both. Do not use Vista4D's renderer for this; it spreads points over
  nearby pixels.
- The second view is required. Treating depth as ray distance gives zero error in the source view,
  because each point only slides along its own ray.
- Prove the test can fail. Swap fx and fy, drop the half-pixel shift, invert the camera matrix and
  use ray distance. Each must break it.
- Check that no set point falls inside the box's path. Remove the mask margin and prove it fails.
- Run take A's real 73-frame plate at 1280 x 720 and full density on this orb, with made-up depth
  and cameras. Check point colours against the plate and record peak memory. Label the output as
  made-up geometry, never as a reconstruction.

## Why this approach?

- Without this structure: errors in axes, lens and masks appear together in Blender and look alike.
- This buys: geometry is proved with known answers before a real solve or a scene is involved.

## Files You'll Touch

| Path         | Role        | Contains                            | Edit or Read |
| ------------ | ----------- | ----------------------------------- | ------------ |
| `src/shot/`  | Shot runner | Stage table; guide follows cloud    | Edit         |
| `src/cloud/` | Point cloud | Projection, merge, output and tests | Create       |
| `src/solve/` | Solve       | Depth, cameras and pixel transform  | Read         |
| `src/masks/` | Masks       | Final subject and sky masks         | Read         |
| `README.md`  | Guide       | Output format and density settings  | Edit         |

## Initial state / preflight

| Command                  | Expected result              |
| ------------------------ | ---------------------------- |
| `bun run check`          | Passes before the first edit |
| `scripts/fetch-clips.sh` | Take A passes its checksum   |

Take A is not in Git or CI. Fetch it in the worktree, run its checks locally and record the results
in the README. Committed tests must pass without it.

## Done when

- Every saved fixture point lands within 0.5 pixel in its source view and in a second view, and each
  listed mistake breaks the test.
- The set holds no sky, NaN or subject point, and each subject file matches its plate index.
- Point colours match take A's plate at their source pixels.
- The full-density 73-frame run finishes on a 3 GB orb, with memory, disk and time in the README.
- A changed mask rebuilds the cloud without repeating the solve.
- `bun run check` and the cold review pass.

[Vista4D]: https://github.com/Eyeline-Labs/Vista4D
