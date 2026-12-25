# Footage to guide

The runner turns a clip into a coloured point cloud in Blender and renders it as guide frames.

## Sub-features

- `prepare` conforms the trim to 24 fps.
- `cloud` and `scene` build the points and the Blender file.
- `coverage` shows gaps for approval.
- `guide` renders the point cloud, and `pair` writes it beside the source for the generator.

## How to get to it (user POV)

- `bun run shot run <shot-dir> <stage>` runs a stage and everything it needs.
- `bash scripts/edit-scene.sh <shot-dir>` opens the scene for a camera move.

## Driving it with take_a.py

Preconditions: none beyond the map's.

- **Whole path.** Run `$VERIFY run "$OUT"` as the skill shows. It prints `PASS`, and `meanError`
  stays under 6 for all four frames.
- **Right moment.** `wrongFrame` is empty. The dancer holds the same pose in both halves of a row.
- **No rerun.** The helper resumes `guide` and fails if a verified guide renders again.
- **Side by side.** Open `wipe.mp4` in `$OUT/shot/.shot/pair-*/`. The plate and cloud show the same
  frame.

## Gotchas

- Two dancers, or a slice of one, mean the subject matte missed her in some frames. The missed
  pixels became part of the room.
- Mush with no visible room means the depth or camera is wrong. ETH-188's rehearsal measured 20 to
  31 because each frame was a flat wall at a different distance.
- The room sliding against the plate means the camera path is wrong. That case measured 11.7 to
  17.2.
- Plate frames 0 and 1 both show the clip's first frame, because Take A runs at 23.976 fps and the
  plate at 24. So the plate and cloud run one frame behind the downloaded file.
- The guide stores sRGB and the plate is BT.709. Comparing them without converting adds about 12.
- `judge` assumes an unmoved camera. After a camera move, look at the stills instead.
- `judge` scores the central 1280 x 720 of the plate. In a full 1920 x 1080 frame, look at the edges
  yourself. The stand-in's flat wall lets near columns and floor drift there.
