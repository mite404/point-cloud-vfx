# point-cloud-vfx

The goal is to turn a moving shot into an editable Blender point cloud and film it again from
a new angle. The original video guides appearance. The point render guides motion and layout.

**An editor must be able to finish a new camera move without wiring nodes.** A prettier point
cloud alone does not pass. The full video pipeline is not implemented.

- [What counts as a successful reshoot][success]
- [What the artist approves before paid inference][approval]
- [How to test the premise before paying for a render][premise]

For reference, see the [source tutorial](docs/claude-point-cloud-mirror.md) and
[Blender notes](docs/blender-automation.md).

[success]: docs/point-cloud-prd.md#release-requires-a-moving-shot
[approval]: docs/point-cloud-prd.md#who-controls-the-shot
[premise]: docs/point-cloud-prd.md#test-the-premise-before-paying-for-a-final-render

## Quick start

The `shot` command takes one clip through the stages below. It runs on x64 Linux or an Apple silicon
Mac. On a Mac, [solve the depth](#solve-on-an-apple-silicon-mac) with its own command.

```text
 take.mov
    |
 prepare     cut and convert the clip to 24 fps
 solve       recover depth and the camera
 masks       separate the performer and the sky
 cloud       build the coloured points
 scene       open them in Blender: mirror, new camera
 coverage    show the gaps your camera would see
    |        you approve the camera
 guide       render the new view
    |
    +-- pair          prepare clips for the Meridian model
    +-- generation    run a free stand-in, not a real model
            |
         repair       fix marked regions from the original
            |         you choose the frames to keep
         upscale      enlarge them
            |
         finish       export ProRes and H.264 previews
```

1. Install FFmpeg, then run `.agents/setup`. On a Mac, run `brew install ffmpeg jq uv` and install
   Bun 1.5, then run `scripts/setup-mac.sh` instead. Homebrew's FFmpeg cannot draw the labels on
   preview videos, so the script links one that can for `bun run` commands in this repository only.
2. Put your clip and this `shot.json` in `shots/my-shot/`. It selects 73 frames, about 3 seconds.

   ```json
   {
     "version": 1,
     "source": "take.mov",
     "conform": { "startSeconds": 0, "frameCount": 73 }
   }
   ```

3. Check the clip, then prepare it.

   ```sh
   bun run shot run shots/my-shot assess
   bun run shot run shots/my-shot prepare
   ```

   `assess` reports risks and does not fail the run. Even the test clip, Take A, gets `reshoot`.
   Only a detected cut stops you, and then you need a new trim.

4. [Solve the depth](#solve-depth-and-cameras-from-a-prepared-plate). This step needs approved
   model weights and either a CUDA GPU or a Mac.
5. Add [masks](#correct-subject-and-sky-masks-without-repeating-the-solve), then build the scene.

   ```sh
   bun run shot run shots/my-shot scene
   ```

6. [Move the camera and approve it](#review-a-camera-move), then run `guide`.

| Command                                  | What it does                                 |
| ---------------------------------------- | -------------------------------------------- |
| `bun run shot plan <shot> [stage]`       | Show what would run, without running it      |
| `bun run shot run <shot> [stage]`        | Run up to a stage, reusing finished work     |
| `bun run shot status <shot>`             | Show progress and where the outputs are      |
| `bun run shot cancel <shot>`             | Stop at the next safe point                  |
| `bun run shot resume <shot> [stage]`     | Continue a stopped run                       |
| `bun run preflight`                      | Check the tools, models and approvals        |
| `bash scripts/edit-scene.sh <shot>`      | Make the Blender file you edit the camera in |
| `bun run meridian <shot.json> <new-dir>` | Write a Meridian job without running it      |
| `bun run vista4d <shot.json> <new-dir>`  | Export a 49-frame Vista4D trial              |
| `uv run src/solve/mac.py`                | Solve depth on a Mac                         |

`<shot>` is the shot's folder. Without a stage, `plan` and `run` go all the way to `finish`, and
`resume` keeps the last run's stage.

## Video references

- [MIRROR](https://www.youtube.com/watch?v=8ufp9DB_oOU) by Masaki Mizuno shows the 3D mirror
  and camera moves that inspired this project.
- [WAVE](https://www.youtube.com/watch?v=43h61QAXjpY) by Masaki Mizuno uses animated trajectories
  to distort the city around the dancers.

### MIRROR breakdown

[Eight full-resolution stills](references/stills/) from the making-of video:

| Point cloud                           | Finished shot                                    |
| ------------------------------------- | ------------------------------------------------ |
| ![Gate rendered as points][gate]      | ![Finished gate with two performers][gate-final] |
| ![Mirrored walkway as points][points] | ![Walkway after Meridian and MiniMax H3][final]  |

| 3D reconstruction                            | Blender scene                              |
| -------------------------------------------- | ------------------------------------------ |
| ![Vista4D walkway and camera frame][walkway] | ![Shared mirror in Geometry Nodes][mirror] |

| Frame dimensions and length                    | Padding and resizing                     |
| ---------------------------------------------- | ---------------------------------------- |
| ![ComfyUI frame dimensions and length][length] | ![ComfyUI padding and resizing][padding] |

[walkway]: references/stills/c171581c-Screenshot-2026-12-19-at-8.56.41-PM.png
[mirror]: references/stills/1e85f1b5-Screenshot-2026-12-19-at-8.57.42-PM.png
[gate]: references/stills/b102a94a-Screenshot-2026-12-19-at-8.56.57-PM.png
[gate-final]: references/stills/52744124-Screenshot-2026-12-19-at-8.57.09-PM.png
[points]: references/stills/5221c488-Screenshot-2026-12-19-at-8.58.16-PM.png
[final]: references/stills/c4aaa3d6-Screenshot-2026-12-19-at-8.58.29-PM.png
[length]: references/stills/9c5dbff8-Screenshot-2026-12-19-at-8.57.59-PM.png
[padding]: references/stills/f6bbf29b-Screenshot-2026-12-19-at-8.58.49-PM.png

## Set up and check

`.agents/setup` installs the pinned Bun, Node, Python and Baku versions, then the locked
dependencies. Python stays on 3.13 because Blender 5.3 embeds it and `bpy` accepts no other
version. Run every check with `bun run check`. The Blender tests need no GPU.

`scripts/fetch-clips.sh` downloads two test takes of one dancer into `shots/source/`. Take A is a
6.5 second wide shot with a slow push-in. Take B is an 8 second locked-off shot. Take B has no
camera parallax, so it cannot test a camera solve.

## Check readiness before touching footage

Run `bun run preflight` from the repository root. Add `--json` for the same versioned report as
JSON. A report can contain blocked stages and still exit successfully; automation should check the
status of the stage it needs. Preview only needs FFmpeg, FFprobe and Blender through Baku.

The command checks `COMFYUI_URL` (default `http://127.0.0.1:8188`) and refuses non-loopback origins
and redirects. Set `VISTA4D_ROOT` to your local Vista4D checkout and `VISTA4D_PYTHON` to the
interpreter in its prepared CUDA environment. Preflight imports the reconstruction modules in
offline mode without initializing models. Generation checks the Meridian graph's loader inputs,
including model filenames and the encoder type, against ComfyUI's schemas. It also checks free
VRAM on the primary ComfyUI CUDA device: 88 GiB for 73 frames or 113 GiB with
`--frames=243`. These [PRD reference peaks](docs/point-cloud-prd.md#setup-comes-first) are screening
thresholds. They do not guarantee that a ComfyUI job fits.

Set `MERIDIAN_ASSETS_DIR` to the same local directory used as `MeridianFrozenPrompt.assets_dir`
in your ComfyUI graph. Preflight checks `fixed_embed_73.pt` or `fixed_embed_243.pt`, according to
the selected frame count. For reconstruction, set `PI3X_CHECKPOINT` and `SAM3_CHECKPOINT` to the
local checkpoint files you intend to use. Preflight checks that these files are readable,
nonempty regular files on its filesystem. It does not open or validate their contents.

Record each approved use in the Git-ignored `.amp/in/preflight-approvals.json`. Use model keys
`minimax-h3`, `vista4d`, `pi3x` and `sam3`. Give each approved entry a nonempty `licenseBasis` and
`intendedUse`. For `sam3`, also set `checkpointAccess` to `true` after confirming access. Leave
unapproved entries out. For H3, confirm that the licence covers the operator, the intended use and
the outputs. Do not put tokens in this file. A ready result only covers the checks listed in the
report and does not authorize inference, downloads, uploads of footage or spending.

Preflight judges generation and finishing separately, so one can be ready while the other is
blocked. It makes no ComfyUI writes unless at least one of them has met all its other
prerequisites. Use `bun run preflight --stage=generation` or `bun run preflight --stage=finishing`
to allow a probe based on that stage alone. The report still lists all stages. Generation and
finishing require a successful roundtrip through `LoadImage` and `SaveImage`, which checks the
dimensions and RGBA pixels of a generated 2 × 2 PNG by prompt ID. The probe leaves its
`preflight-*.png` input and output on the server. To check transport alone on a trusted local CPU
ComfyUI, run the live test. Default CI skips it.

```sh
COMFYUI_URL=http://127.0.0.1:8188 bun test src/comfy/client.test.ts -t 'real ComfyUI'
```

CPU orb report, version 1, recorded at `2026-12-23T07:14:14.005Z` for 73 frames:

- Preview: **ready**. FFmpeg, FFprobe and Blender via Baku passed.
- Reconstruction: **blocked**. Vista4D, Pi3X and SAM3 approvals were absent, and the Vista4D
  environment and both checkpoint paths were not configured.
- Generation: **blocked**. H3 approval, `MeridianFrozenPrompt` and six model files were absent, and
  ComfyUI reported no CUDA device for the 88 GiB check. The frozen-prompt path was not configured.
- Finishing: **blocked**. ComfyUI advertised the required nodes and no local upscale model.
- Roundtrip: **skipped** by the command. The separate live test on ComfyUI 0.50.0 retrieved
  prompt `78f16351-2a80-4d45-b55f-667867e3bacf` and matched all four RGBA pixels.

## Plan and resume a local shot

The shot runner requires macOS, or Linux with `/proc` and util-linux `flock`. An unconfigured shot
writes small JSON fixtures without running Blender, contacting a provider or spending money. The
`assess` target and an explicit `prepare` trim read video locally using FFmpeg, FFprobe and OpenCV.
With an explicit trim, `solve` runs the local depth and camera job described below. For
`generation`, set `standIn` to run the free local ComfyUI job. Meridian is planning-only. `finish`
exports a preview from an approved sequence; it never queues generation.

Put a source clip and this `shot.json` in a shot directory, for example `shots/take-a/`:

```json
{ "version": 1, "source": "take.mov" }
```

Use a path relative to the shot directory and do not use symlinks. The runner pins the source hash
on the first run. It never writes to the source or to the optional artist-owned `camera.blend`
and `grade.json` files. An edited camera invalidates the guide and its descendants, while an edited
grade only invalidates finishing.

```sh
bun run shot plan shots/take-a guide
bun run shot run shots/take-a guide
bun run shot status shots/take-a
bun run shot cancel shots/take-a
bun run shot resume shots/take-a
```

Stages run in dependency order: `prepare`, `solve`, `masks`, `cloud`, `scene`, `coverage`, `guide`,
then `pair` for Meridian conditions or `generation` for the local stand-in. Run `repair` after
verifying local generation. Select the native or repaired frames you want to keep, then run
`finish` to upscale and export them. You can also run `upscale` separately to review its frames.
`plan` and `run` target `finish` unless you name a stage. `resume` defaults to the last run's
target. Use `cancel` from another terminal to request a stop at the next safe boundary. The runner
accepts cancellation through final verification and refuses it once it starts saving completion.
`status` shows the run state and last published paths. If the source changes or goes missing, it
reports `inputError` and marks published outputs stale. `run` and `resume` still refuse to execute.
The runner ignores uncommitted staging files left by unsuccessful runs. Keep
`.shot/` and the runner-managed fields in `shot.json` intact so resume can verify results and
account for attempts.

## Repair a marked region

Use a verified generation made from the shot's own guide (leave `standIn.guide` unset). It must
have one native frame for each conformed plate frame. If your guide predates the repair EXR pass,
refresh its approval and rebuild the guide and generation before repair. Repair verifies the
saved generation locally, even if `COMFYUI_URL` is unset or has changed. It never submits a
generation or downloads a model.

Add a `repair` array to `shot.json`. Each entry names a defect, its likely pipeline stage, its
inclusive zero-based plate range, and the shot-relative folder that holds its mattes:

```json
{
  "repair": [
    {
      "id": "sign",
      "type": "lettering",
      "likelyStage": "generation",
      "firstFrame": 12,
      "lastFrame": 14,
      "matte": "repair-mattes/sign",
      "feather": 3,
      "decision": "accept"
    }
  ]
}
```

Save one 8-bit grayscale PNG at native canvas size for each accepted frame (`00012.png` through
`00014.png` above). Use 255 inside the defect and 0 outside. Accepted mattes cannot overlap.
`feather` is the inward blend width in native pixels; `0` uses a hard edge. Pixels in padding,
without a point centre, outside the source view, or without matching plate depth stay untouched.
Repair projects against the sampled cloud point centre, using a local slope when neighbouring
centres support it. All contributing guide taps must agree with that surface, and each plate tap
must match its own expected depth at the solve's half-float precision. Reflected samples have no
confirmed plate correspondence and prevent repair even if they contribute only part of a pixel.
A guide pixel that mixes two surfaces, such as a rail and the wall behind it, also stays untouched.
Plate colours are converted from BT.709 to sRGB, as the guide does. If your guide was built before
this check, rebuild it and the generation first.
Repair uses perspective working cameras and routes other camera types to a new camera.

Run `bun run shot run shots/take-a repair`. Find the new zero-based PNG sequence in `frames/` beside
the reported `result.json`. That record preserves the defect decisions and gives per-defect,
per-frame counts for repaired pixels and pixels routed to a new mask, new camera, or paid repair.
These routes are recommendations only. Change a decision to `decline` and run again to leave that
region native in a new version. Both the native frames and every prior repair remain unchanged.

## Upscale approved frames

Export one approved native or repaired sequence into a shot-relative folder such as `approved/`.
The folder must contain only consecutive PNGs starting at `00000.png` in plate order. Set
`upscale.frames` in `shot.json` to that folder. The runner uses the shot's pair record when one
exists. Set `upscale.pairRecord` to a shot-relative copy of the pair's `result.json` if you imported
the sequence from a different working folder. Use the record that produced those frames. The runner
removes the recorded bars before enlargement and drops any holds added at the end of the clip. With
no pair, it fits the whole image to the plate, padding if needed to keep its shape. The frame count
must match the trim. If neither a conform nor a pair record supplies the count, the runner counts
decoded frames in the source plate.

Set `upscale.model` to a filename already listed by the local ComfyUI `UpscaleModelLoader`, for
example `approved_2x.safetensors`. Set `COMFYUI_UPSCALE_MODELS` to the writable model directory on
that same machine. The runner hashes the selected file and keeps a digest-named local copy so
ComfyUI cannot reuse a cached model after replacement under the same filename. Omit the model for
a Lanczos-only run. The runner does not download weights.

```sh
bun run shot run shots/take-a upscale
```

The stage runs batches of up to four frames on loopback ComfyUI (`COMFYUI_URL`, default
`http://127.0.0.1:8188`). It uses smaller batches for larger plates, and for larger frames when a
model is selected, to stay within a 1 GiB buffer budget. The budget assumes a 4x model. The runner
checks dimensions against the installed nodes. The published folder contains
lossless plate-sized PNGs under `control/` for Lanczos and `frames/` for any selected model. Both
use the same plate indexes. `resume` verifies and reuses validated local batches even after
ComfyUI loses its history. If a saved batch is damaged, it fetches the same job's frames again
without sending a new job. It checks unfinished prompts by ID and retries only a known invalid
batch, keeping its failure report in `.shot/`. Changing the model invalidates upscale and any
preview made from it. Neither action queues generation.

Open `workflow.json` in ComfyUI to edit the first finishing batch. `prompts/` records every exact
API request by the batch's first plate index, with the uploaded filenames, original paths and
input hashes. To replay on another instance, copy the frames to its input directory under those
uploaded names and install the same checkpoint bytes under the name recorded in `result.json`.

To test the real model graph without production weights, set `COMFYUI_PYTHON` to the Python from the
ComfyUI environment and `COMFYUI_UPSCALE_MODELS` to its `models/upscale_models` directory. The test
creates and removes two small random ESRGAN networks there.

```sh
COMFYUI_URL=http://127.0.0.1:8188 bun run test:upscale
```

## Export an edit preview

Set `upscale.frames` to the approved sequence, and put `grade.json` in the shot directory. Use
`{}` for a neutral grade. The optional fields are `brightness` (-1 to 1), `contrast` (0 to 2),
`saturation` (0 to 3), `grain` (integer 0 to 100), and `redistort` (boolean, off by default).
Redistortion uses the conform lens map once. No lens map means redistortion is unavailable.

```sh
bun run shot run shots/take-a finish
```

Open `stages.finish.output` for the report. Beside it are `preview-master.mov` (ProRes 422 HQ,
PCM) and `preview-review.mp4` (H.264, AAC). Both have square pixels, a limited-range Rec.709
picture and one frame for each conformed index at 24 fps. Upscale removes conditioning bars and
tail holds first. Finish keeps the artist's conform crop at its actual plate size. If requested,
it applies the lens map once in the crop's coordinates. It takes sound from the conformed
source range or adds digital silence. Changing only `grade.json` reruns finish and keeps the
previous exports intact. An unchanged, verified upscale can be reused with `COMFYUI_URL` unset.
The report lists rejected attempts for the stages used, with reasons or evidence files when
available.

Set `finishNotes` in `shot.json` before exporting. Declare `standIns`, `generatedRegions`, and
`aiAssistance` as arrays of strings. Use an empty array when you have nothing to add to the known
provenance. For a local generated or repaired sequence, set `finishNotes.origin` to
`{"stage":"generation","outputHash":"<stages.generation.outputHash>"}` or use `repair` and its
corresponding hash. Finish checks the approved PNGs against that output and refuses stale approval
when the guide changes. It accepts only local generation that used the verified shot guide;
`standIn.guide` overrides remain available for standalone generation. The CLI reports
`delivery: "preview"`; real generation and editor approval remain open under ETH-188 and ETH-189.

A shot with external frames and no guide or stand-in has no output to check them against. Run
`prepare`, check the frames against `plate.mov`, then copy `stages.prepare.inputHash` into
`finishNotes.plateInputHash`. Moving the trim, crop or lens changes that hash, so finish refuses
the old frames until you approve them again.

Frames from a local generation or repair are sRGB, like the guide, so finish converts them to
BT.709. It treats external frames as BT.709 already, because `pair` gives a generator BT.709 clips.
If your external frames are sRGB, convert them first or the master comes out too bright.

The master copies the conformed sound unchanged. The review copy is resampled to 48 kHz and padded
or cut to end exactly on the last frame.

For an approved local origin, upscale reads the fit from the verified generation or repair.
It ignores the Meridian pair and checks that every approved PNG matches the declared output.
Published generation provenance can be checked without a live generation endpoint.

### Rehearse Take A on the CPU orb

Use a local checksum-pinned Take A, Baku and loopback ComfyUI 0.50.0. The fixture uses a made-up
flat room, one box around the dancer in every frame, a measured push-in, the no-model generation
graph, an explicit decline of regional repair, and the Lanczos upscale control. It kills the
coverage run before publication and resumes from the verified scene. It verifies both Meridian
condition clips against that guide, then upscales the approved repair frames using the repair's
fit. It changes only the grade and checks that upstream outputs stay the same. It requests no
weights or paid compute.

The rehearsal fails if the guide or the neutral master does not look like the plate. It scores the
central 1280 × 720. Near columns and floor drift towards the edges, because the made-up room is one
flat wall. A real solve has real depth there.

```sh
scripts/fetch-clips.sh
mkdir -p .amp/in/artifacts/take-a-preview
COMFYUI_URL=http://127.0.0.1:8188 \
TEST_SOLVE_TAKE_A=shots/source/mixkit-43213.mp4 \
TEST_TAKE_A_PREVIEW=.amp/in/artifacts/take-a-preview \
  /usr/bin/time -v bun test src/solve/solve.test.ts -t "stays recognisable"
```

The command prints the path to a fresh shot directory inside the evidence directory. Its
`guide.jpg` and `master.jpg` show the plate on the left and the result on the right.
`rehearsal.json` holds their scores and points to the neutral export report (`neutralFinish`) and
the current grade's stage outputs. The reports sit beside their respective movies. To regrade the
retained shot, edit its `grade.json` and run `bun run shot run <shot-directory> finish`.

The separate finish tests decode wide, tall and square pictures. They allow six 8-bit RGB code
values of error on the neutral patches, check frame order after dropping a tail hold, and locate
a click within one frame of its expected position. They also check digital silence.

On 2026-12-25, one CPU rehearsal with Baku 0.7.5, ComfyUI 0.50.0 and FFmpeg 7.1.6 took
**8 minutes 30 seconds** on a two-core orb, with a 768 × 432 guide. The run included the pair,
interruption, resume and regrade. `/usr/bin/time` reported **775,216 KiB** maximum resident
memory for the timed job, excluding the already-running ComfyUI service. Published outputs and
approved frames used **1.74 GiB** on disk, excluding ComfyUI's cache. The guide scored 0.5 to 3.4
and the neutral master 2.3 to 4.6, against a limit of 6. Both files decoded at
**1920 × 1080, 24 fps and 73 frames** with digital silence because Take A has no source audio.

## Run a stand-in on local ComfyUI

Use a private ComfyUI 0.50.0 instance on this machine. Add `standIn` to `shot.json` with the target
canvas and expected frame count. Omit `guide` to use the verified guide stage's `condition.mov`,
or set it to a self-contained clip relative to the shot directory. The numbered `preview.mp4`
is for review only.

```json
{ "standIn": { "guide": "guide.mp4", "width": 1344, "height": 768, "frameCount": 73 } }
```

```sh
export COMFYUI_URL=http://127.0.0.1:8188
bun run shot plan shots/take-a generation
```

Review `stages.generation.dryRun` for the graph, clip hash, loopback address, output dimensions,
frame count and zero-cent estimate. The plan identifies which graph inputs receive the reserved
upload name and output prefix, and which node provides the frames. Copy
`stages.generation.inputHash` into `approval.inputHash` and set `approval.ceilingCents` to `0`.
Changes to the graph, clip, address or approved ceiling require a new approval.

```sh
bun run shot run shots/take-a generation
bun run shot status shots/take-a
```

Read `stages.generation.output` for the job record and the sibling `frames/` directory for the
ordered PNGs. ComfyUI fits the guide proportionally, pads any gaps with gray, and runs no model.
Before upload, the runner checks that the guide has square pixels, fixed dimensions, 24 fps
timing, and exactly the approved number of frames. It stops checking at the first bad frame.
It limits the upload to 100 MiB and the decoded sequence to 96 Mi
pixels at either size. The record labels the frames `stand-in`. ComfyUI keeps its own copies of
the uniquely named upload and PNGs in its local input and output directories.

Use `shot resume` after a disconnect. The runner checks the saved prompt ID and never resubmits an
unresolved job. If the reply contained no prompt ID, or ComfyUI no longer knows the prompt, stop
and inspect the recorded attempt on the original server before deciding what to do. Keep the
attempt record intact. Use `shot cancel` to stop an active or disconnected job even if the source
clip is offline. Cancellation targets only that job. If the runner cannot confirm the stop, it
keeps the attempt blocked. If collection stops after ComfyUI records success, `resume` fetches
frames from that same prompt. If the runner confirms invalid output, it first writes the reason,
prompt ID, and a bounded sample of frame identifiers and hashes to the private
`.shot/generation-failure-<attempt-id>.json` record. It then discards the staged frames and does
not fetch them again. Correct the inputs or settings and approve the new plan. If the local
decoder cannot run or times out, fix the local issue and resume the same prompt.

## Assess a take before reconstruction

Prepare a shot directory as above with the exact continuous clip or exported trim to assess.
Use a self-contained MP4, MOV or Matroska video. Playlists and external tracks are unsupported.
Install FFmpeg and FFprobe with `fd:` input support and run `uv sync --locked`, then run:

```sh
bun run shot run shots/take-a assess
```

Open `stages.assess.output` for the report and `contact-sheet.jpg` beside it. The sheet labels
zero-based frame indexes and source presentation times in seconds. Finding ranges are inclusive.
`unmeasuredMotion` lists intervals where the tool could not fit scene motion. The tool cannot detect
digital stabilization, so `stabilization` always says that it was not assessed and what to check.
The report distinguishes a candidate for review, weak parallax that warrants a reshoot, an
inconclusive result, and a cut that requires a new trim. It estimates image cues only. It does
not solve a camera, calibrate a lens or estimate distance.

To record a decision to accept a risk, add `assessmentOverrides` to `shot.json` while the runner
is idle, then rerun `assess`. Each entry names a finding (`parallax`, `zoom`, `blur`, or
`rollingShutter`), who accepted it, and why. The runner keeps the original verdict and publishes
the decision alongside the findings. A detected cut cannot be overridden.

```json
{
  "version": 1,
  "source": "take.mov",
  "assessmentOverrides": [
    { "finding": "parallax", "who": "Camera operator", "why": "Use for a source preview only" }
  ]
}
```

Use the [shooting checklist](docs/shooting-checklist.md) when planning a replacement take.

## Conform a working plate to 24 fps

Add `conform` to `shot.json` to select a trim from a self-contained SDR MP4, MOV or Matroska video.
Use a decimal number of seconds or an exact fraction such as `"1/24"` for `startSeconds`. The offset
starts at the first video presentation timestamp. `frameCount` sets the duration at 24 fps.

```json
{
  "version": 1,
  "source": "take.mp4",
  "conform": { "startSeconds": 0, "frameCount": 73 }
}
```

```sh
bun run shot run shots/take-a prepare
```

Open `stages.prepare.output` for `result.json`. The same directory contains `plate.mov` and the
numbered `contact-sheet.jpg`. Each map row records the zero-based output index and source index,
plus the integer `sourcePts` in `sourceTimeBase` units. At each 24 fps instant, the plate holds the
last source picture presented at or before that instant. A source picture can repeat or be skipped.
The first audio stream, if present, uses the same time range and keeps its sample rate.
`sourceStart` and `sourceEnd` record the exact half-open range in seconds. The runner leaves the
master unchanged.

The plate uses square pixels and limited-range Rec.709. Conform records the input colour tags and
assumes Rec.709 limited range for missing tags. HDR conversion is out of scope. Conform corrects
pixel aspect first, then applies an unmirrored right-angle rotation. If you have calibration, add
`lens` with `fx`, `fy`, `cx`, `cy` and `distortion: [k1, k2, p1, p2, k3]` in upright square-pixel
coordinates. `lens.npz` stores `distorted_to_undistorted` and `undistorted_to_distorted` as float
arrays indexed by `[y, x]`, with `(x, y)` values. The maps must round-trip within 0.25 px wherever
both sides are in bounds. Conform applies optional `crop: { x, y, width, height }` after the lens
correction. Add the crop origin back to a plate coordinate before using the inverse map.

A joined H.264 file can mix pixel shapes under one label. Conform refuses a trim whose shape does
not match that label. Before publishing, it also compares the plate's pictures and sound with the
source.

Set `track` inside `conform` to a shot-relative file path to preserve a supplied track. Conform
copies the track byte for byte as `track`. It does not solve, retime or convert camera data.
To use the rendered guide for the stand-in, [review coverage](#review-a-camera-move) and run `guide`
before taking the job approval hash from `plan`. Scene approval and job approval are separate.

To rerun the Take A acceptance check, run `bash scripts/verify-take-a.sh` with `jq` installed.
The script uses the checksum-pinned `shots/source/mixkit-43213.mp4` by default. Pass a local path
if you keep the master elsewhere. The script decodes and counts the plate frames, checks the first
and last mappings, and compares the source hashes before and after conform. It saves the numbered
contact sheet, frame map and verification report under `.amp/in/artifacts/`.

## Solve depth and cameras from a prepared plate

Use a shot with a `conform` trim. Before running a real solve, get approval to run inference on
the selected footage and CUDA device. From the repository root, use the Git-ignored approvals
file described above to record approved Vista4D and Pi3X use. The harness always reads approvals
from its own checkout, even if you invoke it from the shot directory. Point `VISTA4D_ROOT` at a clean
checkout at `0aebdee6384af74868c1ce392719bbe619a405ef`, `VISTA4D_PYTHON` at its CUDA interpreter,
and `PI3X_CHECKPOINT` at the existing `model.safetensors` file in a folder ending in `Pi3X`.
The solve-only gate needs neither SAM3 nor ComfyUI. It probes the local environment without
loading weights. Both the probe and the job need Linux user and network namespaces and util-linux
`unshare`. They refuse to run if they cannot start in an isolated network namespace. The job
also disables model downloads and passes an empty keyword list.

```sh
bun run preflight --stage=solve
bun run shot run shots/take-a solve
```

Read `stages.solve.output` for `result.json`. Its directory contains `video.mp4`, `cameras.npz`,
zero-indexed `depths/*.exr` and `solve.log`. The runner decodes the video and checks its frame
count, dimensions and 24 fps timing, and compares each frame with the prepared plate using a
compression-tolerant luma check. Each frame needs a rigid camera pose, positive focal lengths, a
principal point at the plate centre, and a half-float Y depth map with finite values and at least
95% positive pixels. The record gives Pi3X's internal dimensions and both directions of the
saved pixel transform. The saved solve uses the prepared plate's pixels without another crop or
resize. Vista4D may write empty mask folders or empty masks as placeholders. The solve does not
verify masks.

The solve record saves the Vista4D revision and checkpoint SHA-256. A verified solve can travel
with its shot to a machine without Vista4D, CUDA or the checkpoint. To request specific weights,
set `solve.checkpointSha256` in `shot.json` to the expected SHA-256. This setting changes the solve
input hash, and a new job refuses to use different bytes. Changing the local runtime paths alone
does not invalidate a published solve.

Depth and camera translation use relative units. If a measurement establishes metres per solve
unit, set `solve: { "metersPerUnit": 2.5 }` in `shot.json` with that measured factor. Vista4D then
scales depth and camera translation, and the record names the factor. A preserved track alone
does not set the scale. Failed jobs keep their log and rejected outputs under `.shot/tmp-*` and
leave the last verified solve intact. If the runner dies, the solver stops and holds the shot lock
until it exits. Use `bun run shot resume shots/take-a` to retry once the lock is released.

### Solve on an Apple silicon Mac

The `solve` stage needs CUDA, so a Mac solves with this command instead. Use the prepared
`plate.mov` from the folder named by `stages.prepare.output`. The Mac also needs `uv`, a clean
Vista4D checkout at the revision above, and the approved Pi3X weights in a local folder ending in
`Pi3X`.

```sh
uv run src/solve/mac.py ~/Vista4D ~/models/Pi3X ~/plate.mov ~/take-a-solve
```

The script runs Pi3X on MLX, Apple's machine learning library, through a pinned commit of
[fastforks](https://github.com/kleinicke/fastforks). Vista4D still prepares the frames, fits the
focal lengths and writes the files. The script disables Hugging Face downloads but does not block
the network. Record both approvals, then publish the finished folder into the shot:

```sh
PI3X_SOLVE=take-a-solve bun run shot run shots/take-a solve
```

The runner refuses a solve made from a different plate, then applies the same checks as a local
solve. Mac solves have relative scale only.

On 2026-12-27, Take A's 73 frames took 3 min 39 s on a 24 GB M4 Pro with the real weights. Memory
peaked at 8.4 GiB and swap did not grow. The earlier PyTorch version took 11 min 21 s and peaked at
19 GiB. Depth differs between the two by a median 0.1%, and by more than 1% on 0.5% of the sampled
pixels.

The PyTorch solve holds still. Hall points placed from frame 0 land within a median 0.4% of the
depth in frame 72, and the solved push-in enlarges the far windows by 3.1%, against 2.9% measured on
the plate.

To repeat the local acceptance check with the checksum-pinned Mixkit master, run:

```sh
TEST_SOLVE_TAKE_A=shots/source/mixkit-43213.mp4 bun test src/solve/solve.test.ts -t 'Take A'
```

On 2026-12-24, the checksum-pinned Take A passed with 73 frames at 1920 × 1080 and 24 fps, with
zero crop and unit scale in the plate-to-solve pixel transform. The stand-in test checks the
media and artifact handling without CUDA or model weights.

## Correct subject and sky masks without repeating the solve

With a verified solve, put artist mattes in `mattes/subject/` and `mattes/sky/` under the shot
directory. Name them after the zero-based output frame, such as `00000.png`. Use 8-bit grayscale
PNG at the prepared plate's exact size. Values from 0 to 127 leave a pixel unselected; 128 to 255
select it. A black matte explicitly selects nothing. Each file replaces one layer on one frame.
Each encoded PNG may use at most two bytes per plate pixel plus 64 KiB. If a file exceeds the
limit, re-export it without extra metadata. The runner never writes to `mattes/`.

```sh
bun run shot run shots/take-a masks
```

If both layers cover every frame, the stage needs no GPU, model, or new approval. Otherwise it
runs the missing layers on the solved video using approved Vista4D and SAM3 access and the local
`SAM3_CHECKPOINT`. It refuses to start without an offline network namespace. Set
`"masks": { "keywords": ["dancer"] }` in `shot.json` to change the subject prompt from `person`.
Sky uses a separate `sky` pass. Adding, changing, or removing a matte invalidates masks and later
stages, leaving the solve intact. Removing a correction lets SAM3 supply that frame again.

Open the directory containing `stages.masks.output` for the final binary `subject/` and `sky/`
PNGs and the numbered `overlays/` on the prepared plate. Yellow outlines the subject; cyan outlines
the sky. Subject pixels win overlaps. `result.json` counts those pixels, records which source each
layer used on every frame, and flags artist replacements, empty subjects, and subject area changes
greater than half the larger of two adjacent areas.

The Take A acceptance command above imports both layers for the checksum-pinned 73-frame plate.
It uses hand-traced dancer mattes on frames 0, 36 and 72, and deliberately empty test mattes
elsewhere. Those three overlays were inspected against the dancer on 2026-12-24; the command saves
the crops under `.amp/in/artifacts/f006-take-a/`. A stand-in checks the SAM3 call without
downloading weights. Real SAM3 inference still needs owner approval and local checkpoint access.

## Build the coloured point cloud

With a verified plate, solve and masks, run `bun run shot run shots/take-a cloud`. The cloud stage
works offline without model weights. Changing an artist matte rebuilds masks and the cloud while
reusing the solve. Changing `cloud` settings rebuilds the cloud without changing its inputs.

Set `"cloud": { "density": "preview", "pointSpacing": 0.04, "subjectMarginPixels": 3 }` in
`shot.json` for a smaller cloud. The default `full` mode does not thin the subject, and it merges
the set at 0.01 solve units. Preview defaults to 0.04 solve units and also samples subject points at
that spacing within each frame. Both modes keep the first point in each set voxel, even outside the
first camera's view. Spacing is the width of a voxel, not a minimum distance between neighbouring
points. A square margin around the subject mask excludes a further three solve pixels
from the set by default. Set `subjectMarginPixels` to 0 through 256 to adjust it.

The cloud drops sky and non-positive or non-finite depth. The solve blurs depth across an outline,
so points there would float between the two surfaces. The cloud cleans outlines by default. An
outline is a depth jump greater than 5% of the nearer depth between two usable neighbours:

- In the set, it moves nearby points onto the near or far surface. It takes their colour from
  further inside the near surface, and drops the few that match neither.
- In the subject, it trims one pixel from the matte, then rim pixels that match the colour of a
  distant wall, then loose specks. It moves stray points inside the body to the nearest body depth.
  This also fills pixels whose depth is missing.

The pixel sizes were tuned on Take A at 1920 × 1080 and shrink with a smaller solve. Set
`"cleanEdges": false` under `cloud` if the cleanup removes a small prop or part of a performer. The
cloud then only drops both pixels at each jump, and every point keeps its own plate colour.

The cloud samples the nearest prepared plate pixel to each transformed solve pixel centre. The
projection follows [Vista4D](https://github.com/Eyeline-Labs/Vista4D)'s Apache-2.0 unprojection in
`utils/point_cloud/point_cloud.py` at `0aebdee6384af74868c1ce392719bbe619a405ef`. It treats depth
as camera Z.

Open `stages.cloud.output` for `result.json`, which records axes, scale, colour space, the
solve-to-plate transform, sampling settings and point counts. Coordinates use the solve scale
as saved, with +X right, +Y down and +Z forward from the first camera. The same folder contains
three `set-*.npy` arrays and three `subject/NNNNN-*.npy` arrays for every zero-based plate frame,
including frames with no subject. Each uncompressed NumPy v1.0 array is row-major with shape
`(pointCount, 3)`. The three files for each cloud have the same row order:

| Suffix       | Type   | Columns                                           |
| ------------ | ------ | ------------------------------------------------- |
| `xyz.npy`    | `<f4`  | World X, Y, Z                                     |
| `rgb.npy`    | `\|u1` | Full-range red, green, blue with Rec.709 transfer |
| `source.npy` | `<u4`  | Plate frame index, solve pixel X, solve pixel Y   |

### Take A measurement with made-up geometry

Run `uv run --locked --offline python -B -m scripts.measure_cloud` after fetching Take A. The
script checks the master hash, conforms 73 frames at 24 fps with a 1280 × 720 centre crop, and
supplies made-up cameras, depth and masks. It turns `cleanEdges` off so that every point keeps its
own plate colour. **This is not a reconstruction.** It checks every
saved RGB triple against the prepared plate at the point's recorded source pixel.

One run per density on 2026-12-30 in an orb with 4 cores:

| Density | Set points | Subject points | Output bytes | Peak RSS (KiB) | Wall time (s) |
| ------- | ---------: | -------------: | -----------: | -------------: | ------------: |
| Preview |     13,644 |         14,280 |      783,828 |        459,252 |          4.23 |
| Full    |    214,215 |      6,186,312 |  172,844,253 |        516,152 |          4.88 |

Every RGB triple matched in both runs. GNU `time` measured the cloud worker only; the figures
exclude plate preparation and colour verification. Output bytes exclude the temporary file that
holds the set's points. The run does not predict real solve costs: the 1920 × 1080 Take A solve took
28 s and 1.2 GB with `cleanEdges` on.

## Build the Blender scene

Run `bun run shot run shots/take-a scene` after the cloud verifies. Open `camera.blend` beside
`stages.scene.output`. Keep `plate.mov` and `cloud-full/` beside it when you move the bundle. The
scene uses the relative movie path for the **Source Camera** background. Blender frame 1 is prepared
plate index 0. The camera is transform-locked and keyed at 24 fps. The render uses the plate's
dimensions at 100%. Blender uses one pixel aspect for the entire scene and leaves the movie file
square-pixel. Focal length and principal point can change, but the scene refuses the first frame
whose horizontal-to-vertical focal ratio differs from frame 1 beyond float32 rounding tolerance.

The `Set` and `Subject` objects share the **Cloud Points** Geometry Nodes group. The set stays
visible and the subject selects one source mesh at a time. Both use an emission material that
reads the stored `color` in linear light without scene lighting. The scene saves Blender's
Standard view transform so the display does not apply AgX tone mapping to the point colours.
Preview meshes and full-density files both retain the zero-based `source_frame` attribute.

Select `Set` or `Subject` and open the **Cloud Points** modifier:

- **Frame** on `Subject` defaults to 0 and follows the timeline. Enter a positive Blender frame
  number to hold that subject frame while moving the camera.
- **Radius** changes point size in scene units without moving the points.
- **Density** defaults to **Auto**, which previews in the viewport and uses every available point
  in renders. Choose **Preview** or **Full** to override it on that object. **Full** uses the
  verified cloud as built. Rerun `cloud` at full density if it was built in preview mode.
- **Edge Filter** on `Subject` hides the one-pixel rim of the subject matte. It leaves the source
  mesh and static set unchanged. With `cleanEdges` on, the cloud has already dropped most of it.
- **Mirror Enabled** adds reflected points and leaves the originals in place. It starts off on
  both objects. Turn it on for `Set`, `Subject`, or both to choose what reflects.
- **Mirror Reveal Distance** limits the reflection to points within that distance of the plane,
  in scene units. Use `0` to hide the reflection, or leave it at `-1` to show all reflected points.

Move or rotate **Mirror Plane** in the viewport or Outliner. Its local XY plane extends beyond
the circle guide. Keep it upright to preserve the performer's foot height. To animate it, key
the guide's location and rotation with Blender's regular transform keyframes. Hover over
**Mirror Enabled** or **Mirror Reveal Distance** in the modifier and press `I` to key the switch
or reveal. Key the reveal from `0` to a positive distance to grow the reflection outward from
the plane. The reflected points keep their source color, `source_frame`, and `is_subject` label.

The `.blend` stores at most 1,000,000 source vertices across the set and all subject frames, with
at least one sample per nonempty mesh. Full mode reads the set and the selected subject frame
from the relative PLY cache in `cloud-full/`. Auto scrubbing does not read that cache. The runner
verifies each cache file with the bundle. `result.json` gives the resident counts under `preview`
and the full counts at the top level.

Rebuilds publish a new bundle when inputs or the previous output change, preserving the previous
bundle and any artist-owned `camera.blend`.

The scene inherits the solve's scale. Without a measurement, `result.json` labels it `relative`.
Use the optional `scene` settings in `shot.json` to set a measured distance, a ground plane, or
both. All coordinates are in the solve's basis: x right, y down, z forward. `metres` is the measured
distance between the two points. The ground `origin` becomes the Blender origin and `normal` points
toward Blender +Z.

```json
{
  "scene": {
    "distance": { "fromPoint": [0, 0, 0], "toPoint": [0, 0, 2], "metres": 3 },
    "ground": { "origin": [0, 1, 0], "normal": [0, -1, 0] }
  }
}
```

`bun test src/scene/scene.test.ts` reopens the synthetic scenes in Baku and reports the median,
95th percentile and worst landmark error by plate size. The limit is 0.5 px. It checks every frame
of the 73-frame calibration with varying intrinsics and seeks from frame 73 back to 37 and 1. It
also checks the combined preview cap and compares Blender's linear point colours with the plate.
An axis flip and a one-frame camera offset both exceed the error limit. The test renders the same
marker frame before and after reopening and verifies that bypassing the frame selector exposes old
markers. An over-budget bundle keeps its retained landmark at the same pixel and shows a full-only
marker in the Auto render after moving. Real-solve landmarks still need an approved GPU run.

On 2026-12-24, before preview sampling, the checksum-pinned Take A plate reopened from a moved
bundle with 214,215 set points and 6,186,312 subject points. This used **made-up geometry**, not a
reconstruction. The overlay projected 431 subject samples per frame and compared them with their
recorded plate pixels.

| Blender frame | Prepared plate index | Median error (px) | P95 error (px) | Worst error (px) |
| ------------: | -------------------: | ----------------: | -------------: | ---------------: |
|             1 |                    0 |          0.000150 |       0.000164 |         0.000169 |
|            73 |                   72 |          0.000151 |       0.000165 |         0.000174 |

With the same 73-frame made-up Take A cloud (6,400,527 points), Baku 0.7.5 on the CPU orb peaked
at **405,136 KiB RSS** during build and save. Reopening and scrubbing frames 1, 73, 37 and 1 in
Auto kept 1,000,000 resident vertices and peaked at **323,460 KiB RSS**. An Auto Cycles render of
frame 37 at 832 × 468 and eight samples peaked at **751,936 KiB RSS**. Each figure is one fresh
Blender host process's Linux `VmHWM`. They exclude input preparation and cloud generation.

### Review a camera move

With a verified scene, run `bash scripts/edit-scene.sh shots/take-a` and open the printed
`camera.blend`. The command creates a shot-root working copy and links `plate.mov` and
`cloud-full/` from the verified scene bundle. It never overwrites your edits. **Working Camera**
is active and starts with its own copy of the source camera's lens data and animation. Key its
Location and Rotation, including local Z roll, and key Focal Length
in Camera Data. To aim at a target, add a **Track To** constraint to the working camera with
Track Axis `-Z`, Up `Y`, and an Empty as the target. For roll while tracking, key roll on a camera
parented to a tracking rig, or key Rotation directly without the constraint. Leave the locked
**Source Camera** alone. Both cameras use the scene's plate dimensions.

To start from a preset, set `scene.move` in `shot.json` before running `scene`. Use
`{"kind":"slide","amount":0.15}` to slide along camera-right in Blender units, or use
`{"kind":"orbit","amount":30,"target":[0,4,0]}` to turn around a world-space target in degrees,
looking at it as the angle increases. Positions are in the Blender scene's basis, with Z up.
The amount ramps from zero over the shot. Replace the example target with one in your scene.

Save edits in place beside `shot.json` so `//plate.mov` and `//cloud-full/` keep resolving when you
reopen the working file. Keep **Working Camera** active and remove any markers that switch to
another camera. After rebuilding `scene`, move the old asset links aside and rerun the setup command
to link the new assets. To start editing a new preset, move the old `camera.blend` aside as well.
Coverage reads a private copy of the edited file and the verified plate and cache. Coverage requires
macOS, or Linux with Landlock ABI 2 or newer, and confines Baku before opening the file. On a Mac,
the confined Baku can still read system files. ABI 2 (kernels before 6.2) blocks reading and writing
outside files but not emptying them, so open scenes only from people you trust there. Keep other
assets embedded and leave the bundled references and Cloud Points modifiers intact. Coverage refuses
linked Blender libraries, external images and fonts, disk caches, and non-bundle clip or PLY inputs.
Append linked objects or make them local before review. To review the unedited move or a generated
preset, leave the shot-root `camera.blend` absent.

```sh
bun run shot run shots/take-a coverage
```

Open `stages.coverage.output` for one row per frame and `coverage.png` beside it for the three
worst frames by each metric, with duplicates shown once. The CPU check renders the full cloud,
and each subject copy and its reflection separately, at up to 192 pixels on the long edge, using
four samples. Magenta shows pixels with no point hit. Orange shows gaps in the union of the
separate convex hulls of those subjects, even if the set fills those pixels. The
space between disjoint hulls does not count. Each hull can still include intentional gaps and
cannot locate a wholly missing subject or missing silhouette edges. A frame with no subject hits
reports `null` for the subject share. Off-screen points do not count. The preview can miss small
gaps; it is neither a final pass nor an automatic quality threshold.

If you accept the gaps, copy `stages.guide.inputHash` from that coverage run into `shot.json` as
`"sceneApproval": {"inputHash": "<hash>", "approvedBy": "<name>"}`, then run `guide`. A change to
the scene bundle, working file, lens or motion keys needs a fresh coverage run and approval, even
if all reported shares stay the same. The runner never saves over the artist's file. Each coverage
report keeps its exact reviewed `camera.blend`, `plate.mov`, and `cloud-full/` beside it. The guide
result records the approver and the reviewed report's path and bundle hash. Use that path to reopen
the approved move after editing the working file. Copy the bundle elsewhere before editing it.

On 2026-12-25, one cold CPU run of `shot run … coverage` on the checksum-pinned 73-frame Take A
took **35.3 seconds**. The confined Blender daemon peaked at **634,000 KiB RSS**. The run used Baku
0.7.5 on a two-core orb that was also running another build (load average 5.5), so expect less time
on an idle machine. The working camera matched the source. The scene held 6,400,527 made-up points
from the same fixture as the scene benchmark, and the report had 73 rows at 192 × 108. The time
includes snapshotting, rendering and writing the report. It excludes building the scene and is no
claim about real reconstruction quality. Each extra copy of the subject adds two render passes.

## Render guide passes

Set `guide` in `shot.json` before copying the approval hash. The default hole colour is sRGB
`[128, 128, 128]` and the default resolution percentage is `100`. For a quick draft, set
`"guide": {"holeColour": [128, 128, 128], "percentage": 50}`. After changing only these settings,
copy the new guide hash from `shot plan`; the camera coverage is still current. An edited camera
needs a new coverage run. Each size or settings change gets its own frame store.

```sh
bun run shot run shots/take-a guide
bun run shot resume shots/take-a guide
```

Open `stages.guide.output` for the approval, dimensions, depth units and radius check. The
`frames/` folder holds one numbered set per Blender frame, starting at `00001`:

- `colour.png`: lossless 8-bit sRGB from unlit points. The chart test allows two code values per
  channel and rejects a real AgX render of the same chart.
- `depth.exr`: float32 `Z` in scene units. Empty pixels are positive infinity. At edges where
  Cycles' depth sample misses, the renderer uses the mean distance of the covered samples.
- `coverage.png`: 255 where any sample hit a point, 0 elsewhere. Only the latter receives the
  hole fill. Use this mask to detect holes; an actual point can have the same RGB as the fill.
- `subject.png`: sample coverage of the visible subject, including the reflection where enabled.
  A set point in front of the subject occludes it in the matte too.

The renderer uses the verified plate's width and height at the requested Blender percentage.
It keeps the approved camera calibration when rendering and exports square display pixels.
It disables lighting, depth of field, motion blur, and display tone mapping. It
renders all four passes from the same samples in one Cycles render per frame. The first frame
also compares 0.75×, 1× and 1.5× the approved point radii. Compare the hole share with the share of
partially covered pixels as a measure of edge softness. The comparison does not change the radius.

Two confined Blender sessions share the frames in batches of up to nine. Each splits and saves one
batch while it renders the next, so frames can finish out of order. Each session holds the whole
cloud in memory. A cancel waits for the batches already rendering, and resume renders any of their
frames that were not saved.

The runner checks frame hashes on resume and rerenders missing or damaged frames in the same
input-hash store. Open `preview.mp4` beside the result for a numbered 24 fps review clip. It is a
lossy preview and must not stand in for the lossless guide sequence or a conformed plate.
The verified `condition.mov` encodes the colour pass losslessly without resizing or labels.

On 2026-12-25, one cold CPU run rendered all **73 Take A frames** at **1280 × 720** and 24 fps
from the made-up geometry fixture, using its `preview` cloud density and 100% guide resolution.
It took **283.4 seconds** wall time and **457,936 KiB** peak RSS (`/usr/bin/time`) on the two-core
orb with Baku 0.7.5. Other checks shared the orb. The time includes snapshotting, the two extra
radius renders, and guide publication. It excludes conform, cloud build, and coverage review.
For 0.75×, 1×, and 1.5× radius, frame one had 77.6%, 64.8%, and 34.8% holes, while its partial
coverage rose from 17.0% to 22.1% to 30.1%. This measures the fixture, not reconstruction quality.

## Prepare the Meridian condition pair

After approving the camera coverage and rendering the guide, run:

```sh
bun run shot run shots/take-a pair
```

Open `stages.pair.output` for `result.json`. Beside it, `cond_source.mp4` and `cond_render.mp4`
contain the conformed plate and clean guide at 24 fps. Open `wipe.mp4` to review the same moments
with the source on the left, the guide on the right, and a zero-based plate index above them.
The wipe is for review only. The runner decodes both condition clips before publishing and checks
each frame's pixels, timestamp, size and limited-range Rec.709 tags.

The stage keeps supported lengths unchanged. For a trim that falls between lengths, set
`"pair": { "padTail": true }` in `shot.json` to hold both last frames up to the next allowed length.
For example, 74 frames holds to 90. The stage never trims clips and refuses more than 243 frames.

The report records the `content` rectangle on each canvas as `x`, `y`, `width` and `height` in
pixels from the top left. A 16:9 plate uses an 832 × 480 condition canvas and a 1344 × 768 target.
The whole plate fits inside both rectangles; a square plate needs no bars. For delivery, crop the
generated frame to `target.content` before scaling back to `plate.width` and `plate.height`.
Canvas raster rounding is within one pixel per axis for the six tested aspects. Cropping and
scaling the test chart back recovered its marked edges and smooth interior within two 8-bit luma
levels. This is a framing check, not a bound on resampling detail or model output.

## Script Blender through the contract

[`runBakuScript`](src/baku/contract.ts) runs a Psychoscript program against a short list of
[Baku] operations. Scripts can inspect the scene, duplicate a camera, change its lens and render
capped previews. They cannot edit the solved camera, overwrite a file or run other code.

The Zod schemas come from [`snapshot.json`](src/baku/snapshot.json), recorded from the installed
Baku and Blender. After an upgrade, run `bun run snapshot:baku` and review the diff.

[Baku]: https://github.com/anomalyco/baku

## Dry-run a Meridian shot

Add `meridian` to the existing `shot.json` while the runner is idle. Use the shot's intended width
and height. Meridian selects the nearest target canvas by log aspect ratio and reports the matched
condition canvas for the two prepared clips. The dry run does not resize or retime them.

**Footage is padded to fit the canvas, never trimmed.** This is needed because Meridian picks from
nine default sizes and none is exactly 16:9, so a 1920 × 1080 shot gets thin bars on 1344 × 768.
The bars come off before upscaling, which keeps your whole picture and its shape. Trimming would cut
edges that the model then never generates. The [pair stage](#prepare-the-meridian-condition-pair)
writes the padded inputs and reports the plate dimensions and final frame count to use below.

```json
{
  "version": 1,
  "source": "take.mov",
  "meridian": {
    "width": 1920,
    "height": 1080,
    "frames": 73,
    "seed": 1234,
    "plate": "take-a/cond_source.mp4",
    "guide": "take-a/cond_render.mp4",
    "inputDir": "/absolute/path/to/ComfyUI/input",
    "assetsDir": "/absolute/path/to/Meridian/assets",
    "outputPrefix": "take-a/native",
    "quality": "turbo"
  }
}
```

Point `inputDir` and `assetsDir` at directories accessible to both the CLI and ComfyUI.
`plate` and `guide` are distinct files relative to ComfyUI's input directory. Use 73, 90, 107,
124, 141, 158, 175 or 243 frames and supply the matching `fixed_embed_<frames>.pt` in `assetsDir`.
The command checks file presence and readability. It does not inspect the video or embedding
contents. Use a relative `outputPrefix` under the ComfyUI output directory.

Omit `quality` or use `"turbo"` for the 3-step pass with the teacher and turbo adapters. Use
`"best"` for the 49-step teacher-only pass with video shift 12 and audio shift 3. Both use the same
pinned graph as their source. Turbo keeps the `frames` and `movie` output names. Best uses
`frames-best` and `movie-best` under the same `outputPrefix`.

```sh
bun run meridian shots/take-a/shot.json shots/take-a/meridian-dry-run
```

On glibc Linux and macOS, the command publishes a new directory only after writing both the exact
API `graph.json` and a `recipe.json`. It refuses to replace an existing destination. The recipe lists
quality, steps, adapters, inputs, sizes, frame count and outputs. Open `graph.json` directly in the
ComfyUI editor. The PNG and MP4 branches both use the decoded images, so the PNGs do not pass
through movie compression.
The output directory must be inside the shot's own directory. The dry run never submits a job, edits
`shot.json` or loads weights.

Meridian remains dry-run only. The Meridian generation input hash covers the `meridian` settings
and the contents of the plate, guide and embedding files. For conformed shots it also tracks the
verified pair. Replacing an external file under the same name changes the hash without invalidating
the guide or earlier stages. Switching between passes requires a new spend approval.

If you have an estimate from an approved route, add `generationEstimate` inside `meridian` with
`route`, `amountMinor`, and a three-letter `currency` code. For example,
`"generationEstimate": { "route": "my-approved-route", "amountMinor": 1250, "currency": "AUD" }`
records an estimate of AUD 12.50 for generation. The recipe marks missing estimates as `unpriced`.
Use zero only for a route known to be free. The estimate does not authorize spending.

Without `COMFYUI_URL`, validation uses the [node schema snapshot][meridian-schema]. It verifies
wiring against the official graph without claiming the server has the models. With a loopback
`COMFYUI_URL` set, the command also refuses missing installed nodes, values outside the server's
numeric limits, and missing or malformed menus or unavailable choices, including model and video
filenames. Run preflight separately for permissions and VRAM. On the stock orb,
`MeridianFrozenPrompt` is absent. The editor opens the API graph but cannot restore
that node's two outgoing links until the node is installed. Reopen the original API JSON after
installation rather than saving over it from the incomplete canvas.

[meridian-schema]: src/comfy/meridian-object-info.json

The snapshot records the input and output signatures from ComfyUI 0.50.0 `/object_info`, without
local file inventories or display metadata. The `MeridianFrozenPrompt` entry comes from
`comfyui/meridian_embed.py` in the pinned [Meridian] source. Set `COMFYUI_URL` when running
`bun test src/comfy/meridian.test.ts` to compare the installed entries with the snapshot.

The earlier static probe remains available as an upscale experiment:

```sh
uv run python experiments/meridian/graph_probe.py
```

The probe reads the [Meridian graph](experiments/meridian/graph.json) and adds a second output
in memory. It checks the reference order and upscale path without loading weights or rendering.
The model filename and asset directory are examples.
Check the [licence](experiments/meridian/LICENSE) before using weights.

## Prepare a Vista4D trial

Conform exactly 49 frames, review and approve the working camera, then run `guide`. Keep the
scene geometry unedited. Export checks geometry even outside the working camera's view, then
replays the approved camera on the original geometry and checks the guide passes before publishing.
An enabled mirror is refused. Choose a new output folder inside the shot directory.
Add this setting to `shot.json` and choose `720p` if needed:

```json
"vista4d": { "size": "384p", "prompt": "A person walks past a shop.", "seed": 42 }
```

```sh
bun run vista4d shots/my-shot/shot.json shots/my-shot/trial-384p
```

The new folder contains the plate and point guide as 24 fps MP4s, four PNG mask sequences,
and `cameras_tgt.npz`. It pads both videos without cropping. On a 16:9 plate, the default
672 × 384 canvas adds three black rows at the top and bottom. The 1280 × 720 canvas adds none.
Guide holes and padding are black. Both alpha masks exclude padding.

After approval for the GPU trial and footage transfer, place the folder in the root of the pinned
[Vista4D] checkout without renaming it. From that root, run the `command` in `recipe.json` with
the files listed in `modelFiles` already in place. The recipe also records the canvas, seed, and
padding. The export itself runs locally and does not download weights or run inference.

## Research snapshots

[Temporary files](research/temp/) include the earlier PRD export, working notes, page captures,
and the Tear experiment. The YouTube snapshots keep public video details without player sessions
or signed URLs. The Claude capture omits a personal location. Use the PRD for current requirements.

`upstream.tar.gz` preserves the inspected files and licences from [Vista4D], [ComfyUI] and
[Meridian]. `tear-check/node_modules.tar.gz` preserves the Linux install for reference. For a
fresh install, use `npm ci` in `research/temp/tear-check` instead of unpacking binaries.
Neither archive is needed to run the probe.

[Vista4D]: https://github.com/Eyeline-Labs/Vista4D/tree/0aebdee6384af74868c1ce392719bbe619a405ef
[ComfyUI]: https://github.com/Comfy-Org/ComfyUI
[Meridian]: https://huggingface.co/Viggle/Meridian/tree/9c57d46fbb3924cdac553a1005a8597b574b7225
