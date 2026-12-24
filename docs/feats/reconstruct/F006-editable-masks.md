# F006-editable-masks

## Status

- Goal: separate the moving subject and the sky from the set, and let an artist fix any frame.
- Outcome: Subject and sky masks can be corrected by hand without repeating the solve
- Initial priority: P0
- Effort: Medium
- Risk: medium; a wrong mask leaves performer trails in the set or cuts holes in it.
- Depends on: F005-depth-camera-solve.
- Planned at: `fe3bc4644bebeb2d83cc543897571a5612a054d3`, 2026-12-23
- Linear: ETH-175
- Local path: `docs/feats/reconstruct/F006-editable-masks.md`

## Why this matters

Automatic masks fail where people cross railings. An artist must be able to fix twelve frames
without paying for another solve.

## Current state

Read the merged F005 code first. Its solve skips SAM3, and the masks it writes are placeholders.

Facts read from [Vista4D] at `0aebdee6384af74868c1ce392719bbe619a405ef`:

- Masks are 8-bit greyscale PNG files named `00000.png`. A value above 127 means selected.
- `run_sam3_video` in `utils/recon_and_seg/seg_sam3_official.py` takes the frames and a keyword
  list. It prompts on frame 0 and tracks forward only.
- With Pi3X, the sky comes from a second SAM3 pass with the keyword `sky`.
- `init_sam3_video` names no checkpoint, so it may try to download one.

The runner hashes single named files as stage inputs. It cannot yet hash a folder of corrections.

## Approach

Add a `masks` stage after `solve`. It makes generated masks, then applies artist files on top, and
saves both the result and where each frame came from. One rule covers small fixes and hand-drawn
mattes: an artist's PNG replaces the generated mask for that frame. If artist files cover every
frame, the stage needs no SAM3 and runs without a GPU.

## Scope

- In: the masks stage, SAM3 call, artist replacements, edge overlays, report, tests, README usage.
- Out: a mask editor, soft edges, tracking one correction to other frames and training.
- Out: the real SAM3 run. It needs Ethan's approval and checkpoint access, so ETH-175 stays open for
  it after this lands.

## Steps

1. **Import complete mattes**. Accept a full set of artist subject and sky masks without SAM3.
2. **Generate missing masks**. Otherwise run SAM3 on the solve's video with the shot's keywords. Use
   the approved local checkpoint offline, and block with the preflight reasons if it is not ready.
3. **Replace corrected frames**. Read artist files from their own folder in the shot. Never write to
   that folder, and never edit a generated mask in place.
4. **Reject mismatched masks**. Refuse a wrong size, colour image, unknown index or missing frame,
   and name the file. If a pixel is both subject and sky, the subject wins and the report counts it.
5. **Draw edge overlays**. Outline both masks on the numbered plate frames. List frames with no
   subject, frames with a sudden change in area and frames an artist replaced.
6. **Keep the solve untouched**. A changed correction makes masks and later stages stale. The solve
   keeps its run ID, hash and files.

## Test plan

- Render a figure that crosses behind a foreground rail, leaves the frame and returns. Derive the
  true mask from the drawing code. The rail's pixels must stay in the set in every frame.
- Import masks for take A's real 73-frame plate and draw the overlays. Hand-draw the dancer on the
  first, middle and last frames, and inspect those overlays. Take A has no rail crossing, so the
  drawn figure covers that case.
- Replace one frame's mask. Compare the solve's files and run ID before and after, and prove that
  only that frame's final mask changed.
- Add, edit and delete a correction. Each one makes the stage stale, and deleting it restores the
  generated mask.
- Give SAM3's place to a stand-in that returns known masks, including empty ones. Assert the frames
  and keywords it receives.

## Why this approach?

- Without this structure: rerunning segmentation overwrites hand work, or a mask fix repeats a
  solve.
- This buys: one replacement rule, clear ownership of files and a path that needs no model.

## Files You'll Touch

| Path                   | Role        | Contains                             | Edit or Read |
| ---------------------- | ----------- | ------------------------------------ | ------------ |
| `src/shot/`            | Shot runner | Stage table and correction inputs    | Edit         |
| `src/masks/`           | Masks       | Generate, replace, overlay and tests | Create       |
| `src/solve/`           | Solve       | Frame count, size and video          | Read         |
| `scripts/preflight.ts` | Readiness   | SAM3 permission and checkpoint       | Read         |
| `README.md`            | Guide       | How to correct a mask                | Edit         |

## Initial state / preflight

| Command                    | Expected result                    |
| -------------------------- | ---------------------------------- |
| `bun run check`            | Passes before the first edit       |
| `scripts/fetch-clips.sh`   | Take A passes its checksum         |
| `bun run preflight --json` | SAM3 permission is blocked on orbs |

Take A is not in Git or CI. Fetch it in the worktree, run its checks locally and record the results
in the README. Committed tests must pass without it.

## Done when

- A full set of artist mattes completes the stage with no GPU, model or permission.
- Take A's overlays line up with the dancer on the three hand-drawn frames.
- The rail stays in the set and the subject is masked through the crossing and return.
- Changing one correction reruns masks only, and the solve is unchanged byte for byte.
- Every mismatched mask is refused by name, and no artist file is ever modified.
- `bun run check` and the cold review pass.

[Vista4D]: https://github.com/Eyeline-Labs/Vista4D
