# Architecture decisions

The first entries come from the [setup thread][setup] and the PRD it implements.

## Build the pipeline in seven stages

- Decision: Vista4D reconstructs, Blender directs, Meridian with H3 generates, then we finish.
- Why: The editable cloud controls motion and the source clip supplies appearance.
- Consequence: Each stage leaves output the editor can inspect. The PRD sets the order.
- Status: Accepted. Nothing after the Blender scene is built for real footage.

## Let scripts use only named Blender operations

- Decision: Scripts reach Blender through Zod-checked Baku operations in Psychoscript.
- Why: An agent must not change the solved camera, overwrite files or run other code.
- Consequence: Each new script capability needs a new operation in the contract.
- Status: Accepted and built.

## Run each shot as a resumable local command

- Decision: `bun run shot` runs hash-checked stages, with no new editor UI.
- Why: A stopped or edited shot must resume without repeating valid or paid work.
- Consequence: Paid approval binds to one input hash and a cost ceiling.
- Status: Accepted and built. Paid dispatch is still a fixture.

## Require approval for models and spending

- Decision: No weights, uploads or paid compute without the owner's recorded approval.
- Why: The H3 licence excludes the US, EU, UK and South Korea, including outputs.
- Consequence: Preflight blocks unapproved models and the solve runs with no network.
- Status: Accepted. Use is the owner's non-commercial tests. H3 is still not licensed in the US.

## Build without a GPU first

- Decision: Stand in for depth, masks and generation until real model runs are approved.
- Why: The owner wants the pieces built without renting a GPU or rendering on a MacBook.
- Consequence: Output that uses a stand-in is a preview and cannot pass release.
- Status: Accepted.

## Keep the source frame

- Decision: Plate, scene, guide and master use the source's size and shape, with square pixels.
- Why: The owner asked every tool to match the original video's frame settings.
- Consequence: Replaces the fixed 1920x1080 export. The point cloud is never trimmed.
- Status: Accepted. The padding decision below covers fitting Meridian's canvas.

## Refuse a changing focal ratio

- Decision: Reject a camera solve whose fx/fy ratio changes during the shot.
- Why: Blender cannot animate pixel shape, and the solver keeps the ratio constant.
- Consequence: Zoom and lens shift still animate. A changing ratio stops the scene build.
- Status: Accepted and built.

## Pin one toolchain

- Decision: Bun 1.5, Node 26.15.1, Python 3.13 with uv and Ruff.
- Why: Blender 5.3 embeds Python 3.13 and `bpy` accepts no other version.
- Consequence: A Blender upgrade can force a Python upgrade.
- Status: Accepted.

## Deliver tickets through the software factory

- Decision: One worker and a cold review build each ticket, which lands by PR after green CI.
- Why: The owner asked for autonomous delivery of all seven stages.
- Consequence: Factory PRs fast-forward `main`. Existing holds and ask-first warnings still apply.
- Status: Accepted. The PR step is the owner's answer as relayed from the factory thread.

## Pad to fit Meridian, never trim

- Decision: Pad footage onto Meridian's canvas and cut the bars off before upscaling.
- Why: No default size is exactly 16:9, and the model never generates trimmed edges.
- Consequence: 16:9 gets 6 px bars on 1344x768. The first real run must check for edge artifacts.
- Status: Accepted by the owner. ETH-182 builds it.

## Trial Vista4D while H3 has no US licence

- Decision: Test Vista4D as the generator, fed by our Blender passes, on a 49-frame clip.
- Why: H3 is not licensed in the US, and Vista4D's weights are labelled Apache 2.0.
- Consequence: Trial shots run about 2 seconds, and the mirror waits for a later ticket.
- Status: Queued as F024. Not yet qualified, and H3 stays the plan if MiniMax grants permission.

## Confine Blender before opening camera edits

- Decision: Run coverage in a private Baku daemon confined by Linux Landlock before opening a scene.
- Why: Blender can read linked files while opening a scene, before coverage can validate its assets.
- Consequence: Coverage permits the verified snapshot and required runtime files on Landlock ABI 2+.
- Status: Implemented for camera coverage and guide renders.

## Checkpoint each guide frame from one Cycles render

- Decision: Split one multipart EXR into four passes and save hashes after writing the full frame.
- Why: Passes must agree on visibility, and losing a late frame should not invalidate earlier ones.
- Consequence: Each checkpoint names its approval and frame. Publication verifies each frame.
- Status: Implemented for the approved working camera.

## Render the guide in two Blender sessions

- Decision: Two confined sessions share the queue of frame batches. Each saves one batch while it
  renders the next.
- Why: Building the ray index leaves cores idle, and Blender also waited on every save.
- Consequence: Frames finish out of order, so each checkpoint stands alone. Memory doubles. A failed
  frame stops both sessions from starting another batch.
- Status: Implemented. On the M4 Pro, a third session saved about 2 of 60 seconds, within the
  variation between runs, and raised peak memory from 5.8 to 6.3 GiB.

## Keep the set's ray index between coverage frames

- Decision: Coverage draws each set cloud as two instances, one beyond the camera's range, and keeps
  Cycles' render data between frames.
- Why: Cycles indexed the whole cloud again on every frame because the subject changed. It keeps a
  separate index only for geometry with more than one instance.
- Consequence: A static set is indexed once. A set the artist animates is still indexed per frame. A
  pixel's colour can shift by one level, but hole counts on Take A did not change.
- Status: Implemented for coverage. The guide does the same within each batch of frames.

## Render the guide in short animation batches

- Decision: Each guide session renders up to nine frames as one animation, once for the picture and
  once for the repair points, with the set drawn as two instances.
- Why: Cycles indexed the whole cloud twice per frame. It keeps the set's index only within one
  animation render.
- Consequence: A batch renders fully before its frames are saved, so a cancel or crash can lose up
  to two batches per session. Large frames use shorter batches to limit disk use. Colours can shift
  by a few levels in a few pixels, so old guides need a new approval.
- Status: Implemented. Frame one and the Vista4D check still render one frame at a time.

## Record ComfyUI submission before sending the prompt

- Decision: Save the client job ID before submission and the prompt ID before checking status.
- Why: A lost reply can hide an accepted job, and another submission can spend the budget twice.
- Consequence: Resume reads the same job and holds if its identity or status cannot be confirmed.
- Status: Implemented for loopback stand-ins. Meridian and paid dispatch remain out of scope.

## Record provider completion before collecting frames

- Decision: Persist known ComfyUI success before downloading or publishing any output.
- Why: Cancellation or a disconnect during collection must not hide a completed prompt.
- Consequence: Resume fetches the same prompt. A known invalid result requires a corrected plan.
- Status: Implemented for loopback stand-ins.

## Separate condition media from the guide preview

- Decision: Publish a lossless condition clip beside the annotated guide preview.
- Why: Review labels and padding change the framing and do not belong in generation inputs.
- Consequence: The default stand-in binds the verified clean clip and its native dimensions.
- Status: Implemented for conform shots.

## Verify Meridian pairs against pixels before encoding

- Decision: Pair the conform index with the verified guide PNG and hash each fitted frame.
- Why: Two clips can share frame counts and timestamps while showing different moments.
- Consequence: Publish only matching decoded hashes and record both crop rectangles.
- Status: Implemented for local conditioning. Meridian remains dry-run only.

## Upscale approved PNGs without generation dependencies

- Decision: Read an approved frame sequence and send separate, bounded ComfyUI prompts for upscale.
- Why: Changing enlargement models must not rerun a paid generation or change the approved frames.
- Consequence: Both output sequences use the same unpadded input and retain the plate indexes.
- Status: Implemented with a Lanczos control. Production model selection is still open.

## Pin checkpoints by digest and retain finishing prompts

- Decision: Submit a digest-named checkpoint and retain the exact request for each upscale batch.
- Why: ComfyUI caches loaders by name, and prompt history may disappear before a shot is reopened.
- Consequence: Only upscale reruns when weights change. The workflow can move with the shot.
- Status: Implemented for local finishing. Checkpoint snapshots stay in the local model directory.

## Keep validated upscale batches in the shot

- Decision: Checkpoint decoded PNGs and their digest before collecting the next batch.
- Why: ComfyUI history can vanish even after the runner has verified a batch.
- Consequence: Resume verifies and copies local frames without repeating completed prompts.
- Status: Implemented for upscale. The runner still holds prompts whose outcome is unknown.

## Export Vista4D inputs from the approved guide

- Decision: Compare scene geometry independently of the camera, then replay the Working Camera.
- Why: The source plate can show edits that the Working Camera cannot see.
- Consequence: Export both padded videos, all four masks, calibrated cameras and a pinned recipe. The
  replay uses Blender's exact camera matrix, so every compared pass must match the guide exactly.
- Status: Implemented as a local dry run for 49-frame shots with unedited geometry.

## Repair from the verified guide camera and plate

- Decision: Checkpoint each guide camera and visible point centres; exclude mirror copies.
- Why: Sphere fronts bias depth, and a mirrored point can match unrelated plate depth.
- Consequence: Repair checks the guide footprint and each plate tap against one local surface.
- Status: Implemented for the registered local stand-in. Real generated shot review is open.

## Verify published generation independently of dispatch

- Decision: Replay the published generation plan with its recorded endpoint for local repair.
- Why: Access to the original server is unnecessary once the frames have been verified and saved.
- Consequence: Repair checks provenance and frame digests without using the live dispatch address.
- Status: Implemented for the local stand-in. Generation approvals still bind the dispatch address.

## Export previews from verified picture and sound

- Decision: Finish encodes the approved upscale at the conformed plate size and uses its audio. It
  converts frames made from the guide from sRGB to BT.709.
- Why: The picture already uses the plate indexes, and the plate audio already covers the exact
  trim.
- Consequence: A camera edit invalidates derived approval, and a trim, crop or lens edit invalidates
  approval of external frames. A grade edit only replaces finish output.
- Status: Preview only. No local route can mark an export finished.

## Accept a depth solve made on the owner's Mac

- Decision: Run the pinned Vista4D solve on a Mac through `mac.py`, then import its raw files.
- Why: The owner has a 24 GB M4 Pro and no CUDA device, and the shot runner needs Linux.
- Consequence: A receipt binds the import to one plate and checkpoint. The Mac run has no network
  sandbox, so the owner starts it by hand.
- Status: Implemented. Take A solved on the M4 Pro with real weights on 2026-12-27.

## Run Pi3X on MLX in the Mac solve

- Decision: `mac.py` runs Pi3X in half precision on MLX through a pinned fastforks commit. Vista4D
  still prepares frames, fits focal lengths and saves files.
- Why: On Take A it peaked at 8.4 GiB against 19 GiB for PyTorch, and took 219 s against 681 s.
  PyTorch with its built-in attention matched the speed (224 s) but still peaked at 18.7 GiB.
- Consequence: The Mac solve depends on an alpha project and reads one of its private attributes, so
  the commit stays pinned. Depth differs from the PyTorch solve by a median 0.1%.
- Status: Implemented. Two full Take A runs on 2026-12-27 gave identical files and passed the solve
  validator.

## Run the shot on an Apple silicon Mac

- Decision: On macOS, `/.vol/<volume>/<inode>` paths replace `/proc/<pid>/fd` paths, the runner
  calls `flock` directly, and `sandbox-exec` confines the Blender that opens an artist's scene.
- Why: The owner composes in Blender on a Mac. It has no `/proc`, `flock` command or Landlock, and
  a `/.vol` path keeps naming the same file after its folder moves.
- Consequence: The Mac sandbox blocks the network, other programs, and files in home folders and on
  other volumes, but Blender can still read system files. `sandbox-exec` is deprecated by Apple.
- Status: Implemented. Take A ran from cloud to pair on the M4 Pro on 2026-12-29. CI tests Linux
  only.

## Link a pinned FFmpeg on the Mac

- Decision: `scripts/setup-mac.sh` links the FFmpeg from the `imageio-ffmpeg` package into
  `node_modules/.bin`. FFprobe still comes from Homebrew.
- Why: Homebrew's `ffmpeg` lacks `drawtext`, and its `ffmpeg-full` adds dozens of packages and can
  upgrade shared ones.
- Consequence: Only `bun run` commands find it. Running `src/shot/cli.ts` directly uses Homebrew's.
- Status: Implemented.

## Rebuild outlines when building the cloud

- Decision: The cloud stage moves blurred outline points onto one surface and trims the matte with
  fixed rules, on by default. `cleanEdges: false` restores the old rule of dropping both pixels.
- Why: Real depth ramps over 3 to 6 pixels at an outline, which left ragged pillars and a bright
  rim. The owner compared both on Take A and chose the clean version.
- Consequence: An outline point can differ from its source pixel in depth and colour. The pixel
  sizes come from one shot, and the cleanup can remove a prop smaller than 60 pixels.
- Status: Implemented. Only Take A has real depth to judge it on.

[setup]: https://ampcode.com/threads/T-01a2a192-f2ef-76a8-8cb3-097bf2ee1af0

## Route the Files pane LSP by language

- Decision: One bridge serves TypeScript and Python language servers on the socket Amp reads.
- Why: Amp opens one LSP endpoint per workspace, so each request must reach the server for its file.
- Consequence: The bridge rewrites reply ids and drops duplicate initialize replies. A new
  language needs one server command and one file-extension rule.
- Status: Accepted and built.
