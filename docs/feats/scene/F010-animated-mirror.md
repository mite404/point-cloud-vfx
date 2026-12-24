# F010-animated-mirror

## Status

- Goal: mirror the set, the performer or both across a plane the artist can move and animate.
- Outcome: A movable mirror plane reflects the set, performer or both and switches off exactly
- Initial priority: P0
- Effort: Medium
- Risk: medium; reflecting in local space looks right until an object moves.
- Depends on: F009-cloud-nodes.
- Planned at: `13a346ada10e922d56fd4a8c756e70be6147ec50`, 2026-12-24
- Linear: ETH-179
- Local path: `docs/feats/scene/F010-animated-mirror.md`

## Why this matters

This is the effect the project exists for. The near rail must move against the far wall, which a
flat flip of the picture cannot do.

## Current state

Read the merged F008 and F009 code first. One node group displays the cloud. Nothing reflects it.

## Approach

Add one shared Geometry Nodes group. An ordinary Blender object sets the plane, so the artist moves
it with normal tools. Reflect positions in world space: subtract twice the distance to the plane
along its normal. Keep the original points as a separate branch.

## Scope

- In: mirror group, plane object, target choice, keyed switch, keyed reveal and tests.
- Out: new cameras (F011), final passes (F012), and more than one mirror plane.
- Out: custom panels and add-ons.

## Steps

1. **Reflect known points**. Match hand-calculated positions for a moved and rotated plane.
2. **Work in world space**. Give the same result when the cloud or plane object has a transform.
3. **Choose the target**. Reflect the set, the performer or both.
4. **Animate the switch**. Key the mirror on and off, and key a reveal across the plane.
5. **Keep point data**. Carry colour, source frame and set or performer label to reflected points.
6. **Restore the original**. Switched off, output matches the scene without the group, point for
   point.

## Test plan

- Use asymmetric points, so that a swapped sign or axis cannot pass. Use a plane turned on two axes.
- Check that points on the plane stay fixed and that reflecting twice returns the start position.
- Give the cloud object a rotation and offset. Reflect in local space and prove that the test fails.
- Render a synthetic scene with a performer, near rail and far wall, once with only the performer
  mirrored and once with both. Count performers by colour. Check which surface is in front at the
  rail in the first, middle and last frames.
- Check that a plane perpendicular to the ground keeps reflected feet at the same height.

## Why this approach?

- Without this structure: a mirror made by scaling to -1 breaks as soon as the plane turns.
- This buys: one group for both clouds, controlled by moving one object.

## Files You'll Touch

| Path         | Role         | Contains                      | Edit or Read |
| ------------ | ------------ | ----------------------------- | ------------ |
| `src/scene/` | Scene        | Mirror group, plane and tests | Edit         |
| `src/baku/`  | Blender link | Session and safety contract   | Read         |
| `README.md`  | Guide        | Mirror settings and animation | Edit         |

## Initial state / preflight

| Command         | Expected result              |
| --------------- | ---------------------------- |
| `bun run check` | Passes before the first edit |

## Done when

- Reflected points match hand-calculated positions for a moved and rotated plane.
- Switching the mirror off restores the original points, colours and order.
- The rendered scene shows the intended number of performers and the correct order at the rail.
- Local-space reflection fails the test.
- `bun run check` and the cold review pass.
