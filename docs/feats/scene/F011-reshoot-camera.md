# F011-reshoot-camera

## Status

- Goal: let the artist move a copy of the camera and see where the cloud has holes.
- Outcome: A copied camera moves freely, reports holes in every frame and needs a current approval
- Initial priority: P0
- Effort: Large
- Risk: medium; checking only the first and last frame hides the worst holes.
- Depends on: F010-animated-mirror.
- Planned at: `13a346ada10e922d56fd4a8c756e70be6147ec50`, 2026-12-24
- Linear: ETH-180
- Local path: `docs/feats/scene/F011-reshoot-camera.md`

## Why this matters

The generator invents whatever the cloud does not cover. The artist must see how much that is before
anyone pays for a render.

## Current state

Read the merged F008 to F010 code first. `src/baku/contract.ts` already copies a camera with its own
data, removes the copied lens keys and refuses edits to the solved camera. Reuse it.

No code measures coverage. The runner records spend approvals but not scene approvals.

## Approach

Measure coverage with a small, fast render of every frame: a pixel with no point is a hole. Report
the numbers by frame and save a contact sheet of the worst frames. Bind approval to a hash of the
scene and camera path, checked by the runner before the `guide` stage.

## Scope

- In: working camera, two example moves, coverage by frame, holes on the subject, approval, tests.
- Out: final passes (F012), automatic camera moves, hole filling and any new editor interface.

## Steps

1. **Copy the camera**. Give the copy its own object, lens data and animation. It renders the same
   frame size as the source camera.
2. **Edit the move**. Set translation, roll, focal length and look-at target on the copy only.
3. **Add example moves**. Offer a small sideways move and a larger orbit.
4. **Measure every frame**. Report the uncovered share of each frame and of the subject area. Points
   outside the frame are expected and are not an error.
5. **Show the worst holes**. Mark them on a contact sheet with frame numbers and limits.
6. **Bind the approval**. Store who approved which scene and path. Any change to either cancels it.

## Test plan

- Compare the source camera's transforms, keys and lens before and after every edit. None may
  change.
- Build a move whose first and last frames are fully covered and whose middle frame is not. The
  report must name the middle frame. Sample only the end frames and prove that the test fails.
- Compare measured holes with a scene whose uncovered area is known from its geometry.
- Move the camera sideways and check that near points shift more than far points. Do the same for a
  flat mirrored picture, where the shifts are equal.
- Approve, change one key by a small amount, and check that the runner refuses to start `guide`.

## Why this approach?

- Without this structure: holes are found after the paid render.
- This buys: a number and a picture for each frame, tied to the exact move that was approved.

## Files You'll Touch

| Path         | Role         | Contains                          | Edit or Read |
| ------------ | ------------ | --------------------------------- | ------------ |
| `src/shot/`  | Shot runner  | Approval check before guide       | Edit         |
| `src/scene/` | Scene        | Camera moves, coverage and tests  | Edit         |
| `src/baku/`  | Blender link | Camera copy and protection        | Edit         |
| `README.md`  | Guide        | Camera moves, limits and approval | Edit         |

## Initial state / preflight

| Command                  | Expected result              |
| ------------------------ | ---------------------------- |
| `bun run check`          | Passes before the first edit |
| `scripts/fetch-clips.sh` | Take A passes its checksum   |

## Done when

- The source camera is unchanged after any edit to the working camera.
- A hole in the middle of a move is reported when both end frames are covered.
- A changed scene, lens or path cancels the approval.
- Time and memory for a 73-frame coverage check on take A, with made-up depth, are in the README.
- `bun run check` and the cold review pass.
