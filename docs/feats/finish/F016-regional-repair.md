# F016-regional-repair

## Status

- Goal: repair a marked region and frame range without touching the rest of the shot.
- Outcome: A repair changes only its marked region and frames, and can be declined without loss
- Initial priority: P1
- Effort: Large
- Risk: medium; a patch that slides or shows a seam is worse than the defect.
- Depends on: F013-paired-clips and F015-comfy-jobs.
- Planned at: `13a346ada10e922d56fd4a8c756e70be6147ec50`, 2026-12-24
- Linear: ETH-186
- Local path: `docs/feats/finish/F016-regional-repair.md`

## Why this matters

Faces and lettering are the most likely defects. The original clip often holds the correct pixels,
so a repair may not need another paid generation.

## Current state

Read the merged F007, F011, F012 and F015 code first. F007 and F011 hold the depth and both cameras,
so a pixel in the new view can be traced to the plate. F015's stand-in graph provides labelled
native frames. No stage records or repairs defects.

## Approach

Add a `repair` stage after `generation`. Read a small list of defects and the artist's mattes from
the shot folder. Copy plate pixels through the known projection where the plate can see the same
surface. Write a new version and keep the native frames unchanged.

## Scope

- In: defect list, mattes by frame range, plate projection, feathered blend, accept, decline, tests.
- Out: finding defects automatically, a painting tool, face models and new generations.
- Out: judging repairs on a real generated shot. ETH-186 stays open for that.

## Steps

1. **Record each defect**. Store type, likely stage, frame range, matte and decision.
2. **Find the plate pixels**. Project the region into the plate with the saved depth and cameras.
3. **Check visibility**. Refuse pixels that are hidden, outside the plate or at another depth.
4. **Blend the repair**. Feather inside a stated margin and keep each frame's own position.
5. **Route the rest**. Mark what cannot be repaired for a new mask, a new camera or a paid repair.
6. **Keep every version**. Accept or decline without changing the native frames.

## Test plan

- Damage a sign and an object edge for a few frames in a copy of a synthetic shot. Repair them and
  compare with the undamaged frames. State the tolerance.
- Compare all pixels outside the feathered matte, and all frames outside the range, before encoding.
  They must be identical.
- Put a nearer object in front of the sign in the plate for some frames. Those pixels must be
  refused, not copied. Remove the visibility check and prove that the test fails.
- Move the camera during the repair and measure the patch position against the sign. Use one fixed
  offset for all frames and prove that the slipping test fails.
- Decline a repair and check that the earlier version is unchanged.

## Why this approach?

- Without this structure: a small fix means regenerating and reviewing the whole shot.
- This buys: repairs that use real pixels where they exist and say plainly where they do not.

## Files You'll Touch

| Path          | Role        | Contains                           | Edit or Read |
| ------------- | ----------- | ---------------------------------- | ------------ |
| `src/shot/`   | Shot runner | Repair stage after generation      | Edit         |
| `src/repair/` | Repair      | Defects, projection and tests      | Create       |
| `src/cloud/`  | Point cloud | Projection maths                   | Read         |
| `src/render/` | Passes      | Depth and coverage of the new view | Read         |
| `README.md`   | Guide       | Defect list and matte format       | Edit         |

## Initial state / preflight

| Command         | Expected result              |
| --------------- | ---------------------------- |
| `bun run check` | Passes before the first edit |

## Done when

- The damaged sign and edge match the undamaged frames within the stated tolerance.
- Nothing changes outside the matte and frame range.
- Hidden plate pixels are never copied.
- A declined repair leaves the earlier version unchanged.
- `bun run check` and the cold review pass.
