# F008-blender-scene

## Status

- Goal: turn the point cloud and solved cameras into a portable Blender scene.
- Outcome: A reopenable Blender scene whose source camera lands known points within half a pixel
- Initial priority: P0
- Effort: Large
- Risk: high; a flipped axis or one-frame lag spoils every later stage.
- Depends on: F007-coloured-point-cloud.
- Planned at: `13a346ada10e922d56fd4a8c756e70be6147ec50`, 2026-12-24
- Linear: ETH-177
- Local path: `docs/feats/scene/F008-blender-scene.md`

## Why this matters

The artist directs the new shot in this scene. If the source camera does not match the plate here,
nobody can tell a bad solve from a bad import.

## Current state

Read the merged F005 and F007 code first. `src/baku/` drives Blender but builds no scene yet.

Measured on this orb on 2026-12-24 with Baku 0.7.5 and Blender 5.3:

- Baku runs JavaScript only, with `D` and `C` for `bpy`. It has no Python and no NumPy.
- `fs.read_bytes(path, {offset, length})` reads `.npy` files under the script's `root`. Each read
  has a size cap, so read large arrays in parts.
- `foreach_set` with typed arrays built a mesh of 1.5 million coloured points in 2.3 seconds.

The cloud's cameras look along +z with x right and y down. Blender cameras look along -z with y up.
The runner's `guide` stage names `camera.blend` as an input file. No stage writes a scene.

## Approach

Add a `scene` stage after `cloud`. Convert axes in one place. Write a `.blend` with a keyed, locked
source camera, one static object and the subject points by frame. Use relative paths.

## Scope

- In: scene stage, axis conversion, keyed camera, plate background, scale anchor, tests.
- Out: point display nodes (F009), mirrors (F010) and new cameras (F011).
- Out: landmark checks on a real solve. They need the approved GPU run, so ETH-177 stays open.

## Steps

1. **Convert axes once**. Match hand-calculated Blender positions for a turned and moved camera.
2. **Key the source camera**. Set focal length, sensor fit, shift and pixel aspect from intrinsics.
   Set the scene's render size to the plate's width and height at 100%, with a rate of 24 fps.
   Blender's pixel aspect may stand in for unequal focal lengths, but the plate's pixels are square.
3. **Load both clouds**. Keep static and subject points separate, with colour and source frame.
4. **Anchor the scale**. Accept a known distance and ground plane. Otherwise label scale as
   relative.
5. **Keep it portable**. Save relative paths and reopen the scene from another folder.
6. **Measure the overlay**. Report median, 95th percentile and worst frame against known landmarks.

## Test plan

- Use F007's synthetic scene. Project at least eight landmarks, near and far, through the Blender
  camera and compare with positions calculated by separate test code. The limit is 0.5 pixel.
- Use unequal focal lengths, an offset principal point and a non-square pixel aspect.
- Build scenes from 16:9, 9:16, 4:3, 1:1, 2.33:1 and 1:2.33 plates. Read each saved render size back
  and check the 0.5 pixel limit in a wide, a tall and a square one.
- Flip one axis, then shift the camera keys by one frame. Each must fail the test.
- Copy the shot to a new folder, remove the original and reopen. No file may be missing.
- Load take A's cloud with made-up depth from F007, and overlay its plate. Label it as made up.

## Why this approach?

- Without this structure: axis fixes spread across nodes, cameras and render code.
- This buys: import errors are ruled out before a real solve arrives.

## Files You'll Touch

| Path         | Role         | Contains                         | Edit or Read |
| ------------ | ------------ | -------------------------------- | ------------ |
| `src/shot/`  | Shot runner  | Stage table; guide follows scene | Edit         |
| `src/scene/` | Scene        | Axis conversion, build and tests | Create       |
| `src/baku/`  | Blender link | Session and safety contract      | Read         |
| `src/cloud/` | Point cloud  | Point files and metadata         | Read         |
| `README.md`  | Guide        | Scene stage and scale settings   | Edit         |

## Initial state / preflight

| Command                  | Expected result              |
| ------------------------ | ---------------------------- |
| `bun run check`          | Passes before the first edit |
| `scripts/fetch-clips.sh` | Take A passes its checksum   |

Take A is not in Git or CI. Run its checks locally and record the results in the README. Committed
tests must pass without it.

## Done when

- Blender frame 1 shows source index 0, and frame 73 shows index 72.
- The saved render size equals the plate's size for every shape in the test plan.
- Known landmarks land within 0.5 pixel, and both deliberate mistakes fail.
- The scene reopens from another folder with no missing files.
- Rebuilding never overwrites a scene the artist changed.
- `bun run check` and the cold review pass.
