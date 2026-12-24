# F005-depth-camera-solve

## Status

- Goal: turn the prepared plate into checked depth and camera records that later stages can trust.
- Outcome: Every plate frame has checked depth, a camera pose and a recorded pixel transform
- Initial priority: P0
- Effort: Medium
- Risk: high; a silent trim or resize here moves every point in the scene.
- Depends on: F004-conform-plate.
- Planned at: `fe3bc4644bebeb2d83cc543897571a5612a054d3`, 2026-12-23
- Linear: ETH-174
- Local path: `docs/feats/reconstruct/F005-depth-camera-solve.md`

## Why this matters

A wrong solve looks plausible until the camera moves. Catch it here, before anyone edits a scene.

## Current state

Read the merged F003 and F004 code first. The runner's `solve` stage is still a JSON fixture. This
orb has no GPU, weights or approvals, so `bun run preflight` reports reconstruction as blocked.

Facts read from [Vista4D] at `0aebdee6384af74868c1ce392719bbe619a405ef`, file
`scripts/preprocess/recon_and_seg_single.py` unless another is named:

- It writes `video.mp4`, `depths/00000.exr` (16-bit float, channel `Y`), `cameras.npz`,
  `dynamic_mask/` and `sky_mask/`. `cameras.npz` holds `cam_c2w` (frames, 4, 4) and `intrinsics`
  (frames, 4) in the order fx, fy, cx, cy.
- `--num_frames` defaults to 121 and keeps the centre of a longer clip. `--height` and `--width`
  default to 720 and 1280, and other shapes are centre cropped without a record.
- `--seg_keywords` defaults to `_all_`, which marks every pixel as moving. The flag with no values
  skips SAM3 and writes two empty masks. Those are placeholders, not proof of an empty sky.
- `load_video` in `utils/media.py` trusts the container's frame count. If fewer frames decode, the
  remaining frames hold uninitialised memory.
- `init_pi3` in `utils/recon_and_seg/recon_pi3.py` loads Pi3X only if the model path ends in `Pi3X`.
  Any other name loads the older Pi3 class.
- Pi3X solves a 1280 x 720 clip at 672 x 378 and enlarges the depth. The first pose is the identity.
  The principal point is always the image centre.

## Approach

Replace the `solve` fixture with one job that runs the pinned script on the F004 plate. Then read
its output through one validator, which is the only way a solve becomes verified. Save a small solve
record with the settings, revisions, shapes, pixel transform and relative scale.

## Scope

- In: the solve stage, exact command, output validator, solve record, tests, README usage.
- In: refusing to start when permission, checkout, Python or the Pi3X checkpoint is not ready.
- Out: subject and sky masks (F006), points (F007), other solvers and remote GPU setup.
- Out: the real GPU run. It needs Ethan's approval, so ETH-174 stays open for it after this lands.

## Steps

1. **Gate the solve**. Block with the reasons from preflight. Require Vista4D and Pi3X only, since a
   solve without keywords never loads SAM3. Run offline so nothing can download weights.
2. **Pass every setting**. Give the decoded plate frame count, height, width, model path and an
   empty keyword list. Refuse a model folder whose name does not end in `Pi3X`.
3. **Account for every frame**. Decode the returned video and count it. Require one depth file and
   pose for each plate index, with no gap or extra. Do not trust container metadata.
4. **Reject bad geometry**. Check shapes, finite values, rigid poses, positive focal lengths and the
   share of usable depth per frame. Name the first bad frame.
5. **Record pixel transforms**. Save the crop and scale from plate pixels to solve pixels, and prove
   that they can be inverted.
6. **Keep failed evidence**. Keep the log and rejected output, and leave the last verified solve in
   place. Record scale as relative unless a supplied measurement sets it.

## Test plan

- Write small solve folders in the format above with test code that does not call the reader. Give
  each frame a different depth and pose, so swapped frames cannot pass.
- Point the stage at a stand-in Python program that saves its arguments and writes such a folder.
  Assert the exact arguments, then return each failure: 121 frames, a missing middle file, a short
  video, a wrong size, NaN depth, a negative focal length and a scaled rotation.
- Run take A's real 73-frame plate from F004 through the stage with the stand-in. Check the frame
  count, dimensions and crop. This proves the handling of real footage, not the depth.
- Kill the job partway. The last verified solve survives, and resume runs the job again.
- Run without permission. The job never starts and the reason names what is missing.

## Why this approach?

- Without this structure: each later stage reads raw model files and makes its own guess about them.
- This buys: one validator owns the format, so a Vista4D change breaks in one place.

## Files You'll Touch

| Path                   | Role         | Contains                             | Edit or Read |
| ---------------------- | ------------ | ------------------------------------ | ------------ |
| `src/shot/`            | Shot runner  | Stage table                          | Edit         |
| `src/solve/`           | Solve        | Command, validator, record and tests | Create       |
| `src/conform/`         | Conform      | Plate and frame map                  | Read         |
| `scripts/preflight.ts` | Readiness    | Permission and environment checks    | Read         |
| `pyproject.toml`       | Python tools | An EXR reader, if F003 added none    | Edit         |
| `README.md`            | Guide        | Solve usage and requirements         | Edit         |

## Initial state / preflight

| Command                    | Expected result                   |
| -------------------------- | --------------------------------- |
| `bun run check`            | Passes before the first edit      |
| `scripts/fetch-clips.sh`   | Take A passes its checksum        |
| `bun run preflight --json` | Reconstruction is blocked on orbs |

Take A is not in Git or CI. Fetch it in the worktree, run its checks locally and record the results
in the README. Committed tests must pass without it.

## Done when

- Every listed failure is rejected with its frame or setting named, and a valid folder is accepted.
- The stand-in job receives the exact plate frame count, dimensions and empty keyword list.
- Take A's 73-frame plate passes through the stage with every frame and pixel transform accounted
  for.
- Without permission the stage blocks, starts no process and downloads nothing.
- No output claims metres without a supplied measurement.
- `bun run check` and the cold review pass.

[Vista4D]: https://github.com/Eyeline-Labs/Vista4D
