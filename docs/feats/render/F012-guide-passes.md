# F012-guide-passes

## Status

- Goal: render the approved camera move as clean, repeatable image passes.
- Outcome: The approved camera renders colour, depth, coverage and subject passes that resume safely
- Initial priority: P0
- Effort: Large
- Risk: medium; a hidden colour transform changes the picture the generator must follow.
- Depends on: F011-reshoot-camera.
- Planned at: `13a346ada10e922d56fd4a8c756e70be6147ec50`, 2026-12-24
- Linear: ETH-181
- Local path: `docs/feats/render/F012-guide-passes.md`

## Why this matters

This render tells the generator what goes where. Wrong colours or a lost frame here cannot be fixed
by a better model.

## Current state

Read the merged F009 and F011 code first. The runner's `guide` stage is still a JSON fixture.

Measured on this orb on 2026-12-24 with Baku 0.7.5 and Blender 5.3:

- The default view transform is AgX, which changes the plate's colours. It must not be used here.
- Headless renders use Cycles on the CPU. One 832 x 480 frame of 1.5 million points took 5.0 seconds
  with 8 samples, so 73 frames need about six minutes for each pass rendered separately.
- `render.frame` writes PNG, JPEG and OpenEXR. `render.sequence` renders a range as a background
  job.

Meridian's prompt describes holes as "flat mid-grey areas". It gives no exact value.

## Approach

Replace the `guide` fixture. Render one frame at a time into a frame store, and record a hash for
each finished frame. A resumed run renders only frames that are missing or do not match. Take all
passes from one render when Blender allows it.

## Scope

- In: colour, depth, coverage and subject passes, colour handling, resume, review clip and tests.
- In: a point radius check and a mid-grey hole colour as a setting.
- In: the scene's own frame size. A quick preview may lower Blender's resolution percentage, which
  keeps the shape. The frame store records it, so a preview never passes for a full-size pass.
- Out: pairing with the plate (F013), generation, and proving which grey the model prefers.

## Steps

1. **Keep plate colours**. Turn off AgX, lighting, motion blur and depth of field.
2. **Write every pass**. Save lossless colour, depth in scene units, coverage and subject matte.
3. **Fill the holes**. Use the hole colour only where coverage is empty, and record its value.
4. **Check point size**. Compare radii with a reference and report holes against blurred edges.
5. **Resume by frame**. Render only missing or damaged frames of the same approved scene.
6. **Save a review clip**. Label it as a preview, with frame numbers.

## Test plan

- Render a colour chart of points and compare each patch with its source value. State the tolerance.
  Turn AgX back on and prove that the test fails.
- Render a near rail, a performer and a far wall. Check depth values and which surface is in front.
- Check that coverage is empty exactly where the colour pass shows the hole colour, for all frames.
- Stop the render halfway, damage one finished frame and resume. Only missing and damaged frames may
  be rendered again. Check their modification times and hashes.
- Change the camera path. Every old frame must become stale. Do the same with the percentage.
- Render a small tall scene and a small square one. Each pass must have the plate's shape
  and square pixels.

## Why this approach?

- Without this structure: a crash at frame 70 costs the whole render.
- This buys: passes that can be trusted frame by frame and reused by later stages.

## Files You'll Touch

| Path          | Role        | Contains                         | Edit or Read |
| ------------- | ----------- | -------------------------------- | ------------ |
| `src/shot/`   | Shot runner | Guide stage and its input hashes | Edit         |
| `src/render/` | Passes      | Settings, frame store and tests  | Create       |
| `src/scene/`  | Scene       | Nodes, camera and approval       | Read         |
| `README.md`   | Guide       | Passes, hole colour and timing   | Edit         |

## Initial state / preflight

| Command                  | Expected result              |
| ------------------------ | ---------------------------- |
| `bun run check`          | Passes before the first edit |
| `scripts/fetch-clips.sh` | Take A passes its checksum   |

Keep committed render tests small, in frame count and size, so that CI stays quick. Run take A's 73
frames locally with made-up depth, and record time and memory in the README.

## Done when

- Chart colours match within the stated tolerance, and AgX fails the test.
- Depth order, coverage and the subject matte are correct in every fixture frame.
- An interrupted render continues without repeating good frames.
- Take A's 73 frames render on this orb and are labelled as made-up geometry.
- `bun run check` and the cold review pass.
