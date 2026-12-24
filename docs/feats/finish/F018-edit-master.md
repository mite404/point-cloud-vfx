# F018-edit-master

## Status

- Goal: export a master that cuts against the original, and prove the whole pipeline on take A.
- Outcome: Take A runs from clip to labelled preview master with matching frames, colour and audio
- Initial priority: P0
- Effort: Large
- Risk: medium; this ticket finds every mismatch between earlier stages.
- Depends on: F016-regional-repair and F017-upscale-graph.
- Planned at: `13a346ada10e922d56fd4a8c756e70be6147ec50`, 2026-12-24
- Linear: ETH-188
- Local path: `docs/feats/finish/F018-edit-master.md`

## Why this matters

This is the file the editor uses. It is also the first run of every stage together, before anyone
rents a GPU.

## Current state

Read the merged F004, F013, F015 and F017 code first. The runner's `finish` stage is a JSON fixture
that reads `grade.json`. F004 holds the audio range, colour tags and lens map. FFmpeg 7.1.6 on this
orb includes `prores_ks` and `libx264`.

Take A has 156 frames at 23.976 fps. F004 conforms 73 of them to 24 fps.

## Approach

Replace the `finish` fixture with one FFmpeg export from the upscaled frames. Then run take A
through every stage on this orb, with made-up depth, hand-drawn masks and stand-in generation. The
report names each stand-in, and the result is `preview`, never `finished`.

## Scope

- In: framing, optional lens distortion, grade, grain, ProRes, H.264, audio, report and tests.
- In: one documented command sequence for the full stand-in run.
- Out: automatic colour matching, generated sound, and a finished shot. ETH-188 and ETH-189 stay
  open for a real generation and Ethan's review.

## Steps

1. **Restore the framing**. Undo recorded crop, and apply lens distortion once if requested.
2. **Apply grade and grain**. Read them from `grade.json`, with a fixed grain seed.
3. **Export both files**. Write ProRes 422 HQ and an H.264 review copy with Rec.709 tags. Both use
   the plate's size and square pixels.
4. **Attach the source audio**. Use the exact plate range, or silence when the source has none.
5. **Report the result**. List stand-ins, generated regions, versions, settings and AI assistance.
6. **Run the whole pipeline**. Take one real clip from source to preview master on this orb.

## Test plan

- Decode both files. Check the plate's size, 24 fps, frame count, codec profile and colour tags. Use
  a wide, a tall and a square plate, and check for square pixels. Take A must give 1920 x 1080.
- Read visible frame numbers back from the decoded master. Padded frames must be gone.
- Place an audio click on a known frame and find it within one frame in the output. Repeat with a
  silent source.
- Compare a colour chart before and after export with a neutral grade. State the tolerance.
- Change only the grade. Expect no new solve, cloud, guide, generation or upscale work.
- Mark any stage as a stand-in and prove that the shot cannot be reported as `finished`.
- Stop the full run halfway and resume it. Completed stages must not run again.

## Why this approach?

- Without this structure: stages that pass alone meet for the first time on rented hardware.
- This buys: a full rehearsal, so that a GPU run replaces stand-ins and changes nothing else.

## Files You'll Touch

| Path           | Role        | Contains                           | Edit or Read |
| -------------- | ----------- | ---------------------------------- | ------------ |
| `src/shot/`    | Shot runner | Finish stage and preview status    | Edit         |
| `src/finish/`  | Finish      | Export, audio, report and tests    | Create       |
| `src/conform/` | Conform     | Audio range, tags and lens map     | Read         |
| `README.md`    | Guide       | Full run commands, time and memory | Edit         |

## Initial state / preflight

| Command                                        | Expected result              |
| ---------------------------------------------- | ---------------------------- |
| `bun run check`                                | Passes before the first edit |
| `scripts/fetch-clips.sh`                       | Take A passes its checksum   |
| `curl -fsS http://127.0.0.1:8188/system_stats` | ComfyUI answers              |

Keep the committed full-pipeline test small and synthetic. Run take A locally.

## Done when

- Both files decode with the right size, rate, tags, frame count and audio position.
- A changed grade reruns only the finish stage.
- Take A completes every stage on this orb, and its report lists each stand-in.
- A run with any stand-in is reported as `preview`.
- Total time, peak memory and disk use for take A are in the README.
- `bun run check` and the cold review pass.
