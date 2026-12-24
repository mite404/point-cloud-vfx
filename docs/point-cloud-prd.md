# Point cloud reshoot harness

Give an editor one moving shot and a way to film it again in Blender. The editor can move the
camera, mirror the set and duplicate a performer. The harness turns the approved 3D preview into
a finished shot using the original video for appearance, identity and timing.

**The first release succeeds when an editor can finish a new camera move without wiring a single
node.** The editor keeps the editable scene, both ComfyUI workflows, intermediate frames and a
master they can cut against the original. A prettier point cloud alone does not pass.

## Follow the shot through Linear

The [point-cloud-vfx project] lists the 22 tickets as top-level issues.
Each ticket names the evidence to attach.
The two setup tickets precede the seven stages. The first release ends at ETH-189.

| Step | Tickets | What the editor can inspect |
| --- | --- | --- |
| Setup | ETH-170 to 171 | Readiness report and resumable shot |
| 1. Prepare | ETH-172 to 173 | Original, proxy, timestamps and lens map |
| 2. Reconstruct | ETH-174 to 176 | Depth, solve, masks and coloured points |
| 3. Import | ETH-177 to 178 | Editable Blender scene and camera overlay |
| 4. Direct | ETH-179 to 180 | Animated mirror and an independent camera |
| 5. Render | ETH-181 to 182 | Matched reference clips and coverage review |
| 6. Regenerate | ETH-183 to 185 | Generated ComfyUI graph and native footage |
| 7. Finish | ETH-186 to 189 | Repairs, upscale graph, master and two-shot review |

If H3 is unavailable, use ETH-191 at Stage 6 to qualify an alternative before accepting any
generated shot. ETH-190 covers longer shots after the first release.

## What the references establish

In [MIRROR], Masaki Mizuno rebuilt the scene with Vista4D, edited it in Blender and used Meridian
with MiniMax H3 to generate the new view. His [production notes] describe a separate repair pass
for faces and lettering. The eight supplied stills show the scene, mirror controls, timing nodes
and a comparison wipe. They do not establish the full graph or prove temporal consistency.

In [WAVE], Mizuno [describes] tracking the camera, animating vertices in Blender and passing
trajectories to Wan 2.1 ATI in ComfyUI. He masked foreground people by hand. That is evidence for
3D control of video, not proof that those distortions required a point cloud. Defer trajectory
effects, character training and relighting. The first product is a point cloud reshoot tool.

## Test the premise before paying for a final render

An upscaler can enlarge an image. It cannot tell which face belongs behind a railing or recover
the unseen side of a building. The editable cloud controls placement and motion. The original
clip supplies evidence for appearance. The generator invents missing views. Restoration, scaling
and grading follow as separate operations. The final video does not make the cloud more accurate.

Use one rights-cleared take with a moving person, a textured wall, a foreground rail and readable
signage. Keep one short section where a hand crosses the rail. Compare these versions at the
same timecodes, framing where applicable, and delivery size:

- Run a source-camera round trip without an effect. Camera drift here invalidates the 3D edit.
- Compare a flat mirror against an off-axis 3D mirror. In the latter, the near rail must move
  against the far wall and occlude the correct body. If a flat flip suffices, skip inference for
  that shot. It cannot qualify the harness for release.
- Compare a resized point render, the two-input reconstruction and the repaired upscale. Retain
  the first failing frame for each defect. Record defects by stage, region and frame range.
  If the guide has the wrong silhouette, fix the mask or camera before another generation.

## Who controls the shot

An artist or an agent runs a shot from a local command with a clip, trim, lens settings, effect
and output target. They can stop after any stage, inspect its outputs, edit a copy of the Blender
scene and resume. The artist approves the camera move before paid inference and judges the final
shot at normal speed. The agent may propose alternatives within the approved render budget.

Keep the original media and solved camera read-only. Accept only named operations on the current
shot. Reject path escapes and unexpected graph nodes. No arbitrary scripts from an agent or
downloaded workflow. No new editor UI, model training, public GPU endpoint or Clipper dependency.

Each run records the source hash, timestamps, frame map, crop, colour transform, lens maps, scale,
revisions, model hashes, seed, graph, device, time, peak memory, cost and output hashes.
Record a reason and resume action for blocked, failed or cancelled stages. Publish outputs only
after validation. A changed grade reuses the scene and inference. A new camera reuses the solve,
but invalidates the guide and everything derived from it. Never overwrite an artist's changes.

## Setup comes first

Use the [tutorial] order. Check FFmpeg, Blender, the reconstruction environment and ComfyUI before
processing a shot. Run a small local image through ComfyUI, save it and retrieve it by job ID.
Show separate readiness for local previews, reconstruction, generation and finishing.

The 24 GB M4 Pro and 8 GB RTX 3060 Ti are candidates for prep, preview and graph authoring.
Measure what fits. Do not promise local full inference. [Meridian] reports 88 GiB peak for 73
frames and 113 GiB for 243 on a B200 in its reference implementation. These are not ComfyUI
memory guarantees. Test one short take on approved hardware before sizing a longer job.

Before any weight download, upload or paid run, verify permitted use, data destination, available
memory, retention, estimated charge and an approved spend ceiling. Check SAM3 access separately.
The [H3 licence] excludes the US, EU, UK and South Korea from its standard grant. A remote GPU
does not settle that question. Without permission, block H3. Qualify a separately permitted
two-input alternative or stop at preview. Do not label preview output as a finished shot.

## Stage 1. Shoot and prep the footage

Prefer one continuous, sharp take with visible parallax, fixed focal length and room around the
subject. Flag cuts, strong blur, rolling shutter, zoom, digital stabilisation and weak parallax.
Explain the risk and offer another trim, a smaller camera move or a reshoot. No mandatory LiDAR.

Preserve the master and audio. Select an explicit range, decode by timestamp and conform to 24 fps
without changing playback speed. Make a display-referred Rec.709 working copy. If calibrated,
undistort once and retain the inverse map. A supplied track can set scale or check the solve.
Use 73 frames for the first proof. Save a numbered contact sheet and the source-to-shot map.

The source sets the frame, and every output has square pixels. Convert a source with other pixels to
square ones once, in the plate. The plate, Blender scene, guide and master use the source's
upright size and shape, whether it is 16:9, 9:16, 4:3, 1:1, 2.33:1 or 1:2.33. Only a crop the artist
asks for changes that. The point cloud may extend past the frame. Never trim it to fit, because the
new camera needs those points. Meridian picks from nine default canvas sizes, so generation alone
pads the frame to the nearest one and delivery restores the source frame. Never trim to fit a
canvas. The model cannot generate what was cut off.

## Stage 2. Reconstruct the 4D point cloud with Vista4D

Run [Vista4D] reconstruction and segmentation on the exact prepared range. Start with Pi3X and an
authorised SAM3 checkpoint. Inspect the processed video, depth, subject mask and sky mask. Allow
corrected masks without repeating the solve. Fail on silent centre trims or unexplained crops.

The [Vista4D writer] saves `cam_c2w` and `intrinsics` in `cameras.npz`. The Pi3 path uses
`fx, fy, cx, cy`. Read the EXR Y channel and indexed PNG masks. Reuse [unprojection] where it
fits. Reject invalid depths, exclude sky and retain colour, frame and membership. Build a static
set plus frame-specific subject points. Preserve scale as relative unless a measurement fixes it.

## Stage 3. Bring the scene into Blender and split motion from the set

Create a portable `.blend` with a keyed source camera, static environment and dynamic subject.
Convert axes, camera direction, principal point and pixel aspect explicitly. Frame 1 in Blender
must show source index 0. Generate Geometry Nodes for frame selection, radius and emissive colour.
Bound memory with sampled preview points and frame loading when needed.

Scrub forwards, backwards and out of order. Reopen on a second machine. No duplicate performer
trails or missing files. Overlay the source camera on the plate. Distinguish a bad camera solve
from an import error by checking independent static landmarks across near and far surfaces.

## Stage 4. Mirror the scene and design the new camera move

Generate one shared Geometry Nodes group with a movable mirror plane. Reflect positions across
the plane in a common coordinate space. Preserve the original branch. Support set only, subject
only or both, with an animated enable or reveal. Keep ground contact when the plane moves.

Duplicate the camera, lens data and animation independently. Edit translation, roll, look and
focal length on the copy. Show coverage holes across the entire path, including the worst frame.
The artist can reduce the move or approve the risk. Save the approved scene revision and path.

## Stage 5. Render the passes

Render the approved view in the plate's frame as an unlit, colour-controlled image sequence. Save a
coverage mask, depth, subject matte and review movie. Preserve the original plate outside the
model's resolution limits. Test the hole colour against a known guide rather than assuming grey is
correct.

Produce `cond_source.mp4` and `cond_render.mp4`. They must describe the same moment at every
index. Check first and last frames, frame identity, cadence, geometry and colour. Use [Meridian's
canvas sizes][canvas]. For a wide test the condition pair is 832 × 480 and the target is
1344 × 768. Pad to fit, never crop. Record the padding so finishing can cut the bars before
upscaling and restore the framing without stretch.

Allow only 73, 90, 107, 124, 141, 158, 175 or 243 frames for this profile. When padding is
explicitly selected, extend both tails identically and trim once after generation. Reject a
one-frame offset even if both files have the same duration. Approve the guide before queueing.

## Stage 6. Generate the live-action shot in ComfyUI

Start with the official [two-video graph]. It already reads both clips. Skip `MeridianGeometry`
because Blender has already rendered the new camera. The harness generates the graph from the
shot manifest. It need not recreate private Khaki helper nodes or install a second geometry model.

1. Read the installed node schemas from `/object_info`. Match loader names, model files, VAEs,
   encoder, embedding, dimensions, seed and output paths. Fail before queueing on a mismatch.
2. Connect source to reference 0 and render to reference 1. Use the `fl2va` base, teacher then
   turbo adapters at strength 1, `MeridianFrozenPrompt` and the matching frame embedding. Preserve
   the official turbo settings of three ComfyUI steps, shift 3, Euler, simple schedule and CFG 1.
3. Save an importable workflow and the exact API JSON. Offer a dry run that shows all inputs,
   dependencies, output sizes and cost. Require no manual cable edits or per-shot Python.
4. On approval, submit through the [ComfyUI API]. Track the prompt ID, recover after a disconnect,
   retrieve that job's outputs and preserve native frames before compression. Never submit a
   second paid job when the first job's status is unknown. Keep intermediate evidence on failure.

On the first approved real run, compare that turbo pass with a best-quality pass. Generate the same
take again with the teacher adapter alone, at 49 ComfyUI steps and shift 12, using the same clips,
seed and frame count. The harness generates this graph too, so the editor wires nothing. Price both
passes in the approved spend ceiling. Compare them at the same timecodes and record time and cost
for each. Turbo stays the default until the artist picks.

Dry-run evidence only. A local probe expanded the official 17-node graph to 22 nodes with a
second output for upscaling. It detected a wrong reference, missing link and bypassed upscale.
It did not run ComfyUI, load weights or establish that the model respects a mirrored dancer.

## Stage 7. Finish, grade and edit

Review the native output against source and guide. Mark problem regions by frame range. Preserve
unaffected pixels during local repairs. Use tracked source detail where the views correspond.
If they do not, approve a bounded regeneration or send the shot back for a smaller camera move.

Generate a second, independently runnable ComfyUI graph from the accepted native frames. Connect
`UpscaleModelLoader` to `ImageUpscaleWithModel`, then fit to the plate's size and save frames.
Keep a conventional resize as a control. Test moving hair, railings and small text for shimmer.
Reject an upscale that invents detail or flickers. Rerun finishing without paying for H3 again.

For the master, restore framing and any requested lens distortion, match the plate's grade and
grain, and export ProRes 422 HQ at the plate's size plus an H.264 review copy. Preserve trimmed
source audio or intentional silence. Discard generated sound. Keep a native sequence and a report
of generated regions, rejected attempts and model versions. Mark the result as AI-assisted.

Defer long takes until one shot passes. Then use overlapping windows, compare motion across the
seam and require review before joining. Never hide an identity jump with an automatic dissolve.

## Release requires a moving shot

These are proposed acceptance thresholds, not measured results. Retain the same test take across
changes. Use a second, previously unseen authorised take to catch shot-specific tuning.

- On a synthetic calibrated fixture, project known points within 0.5 pixel. On the real take,
  track at least eight independent static landmarks across the shot. Target median error at most
  2 pixels and 95th percentile at most 5 at 1080p. Report missing tracks and inspect peak drift.
- Deliver a no-effect control and a genuine off-axis mirror with foreground occlusion. The editor
  must see the intended performer count, motion beats and seam throughout. Reject identity swaps,
  extra limbs, sign changes, rail breaks, visible flicker or a change in the approved camera path.
- Review at speed and frame by frame. Keep the source, guide, native result and master in sync.
  Record pass or fail for each defect class, with frame ranges. A still image cannot pass this gate.
- Decode the master. Verify dimensions, colour tags, delivery count, 24 fps and audio sync within
  one frame. For the first test, 73 input frames must yield 73 output frames without padding.
- Replay after interruption. Prove that changing only grade or upscale queues zero new generation
  jobs. Report actual cost, peak memory, elapsed time and manual repairs for both takes.

If only the graph validates, mark the run **dry**. If only the guide renders, mark it **preview**.
Only a reviewed master earns **finished**. No approved inference route means a blocked release.

## Sources

The [tutorial] sets the order. The camera fields come from [Vista4D's source][Vista4D writer]
at `0aebdee6384af74868c1ce392719bbe619a405ef`. The [Meridian graph][two-video graph] inspected
for the dry run comes from revision `9c57d46fbb3924cdac553a1005a8597b574b7225`.

[point-cloud-vfx project]: https://linear.app/mite404-workspace/project/point-cloud-vfx-28165e1e2c1c
[tutorial]: claude-point-cloud-mirror.md
[MIRROR]: https://www.youtube.com/watch?v=8ufp9DB_oOU
[production notes]: https://www.linkedin.com/in/masakimizuno/
[WAVE]: https://www.youtube.com/watch?v=43h61QAXjpY
[describes]: https://www.stashmedia.tv/masaki-mizuno-drives-ai-with-cg-in-new-short-film-wave/
[Vista4D]: https://github.com/Eyeline-Labs/Vista4D
[Vista4D writer]: https://github.com/Eyeline-Labs/Vista4D/blob/main/utils/media.py
[unprojection]: https://github.com/Eyeline-Labs/Vista4D/blob/main/utils/point_cloud/point_cloud.py
[Meridian]: https://huggingface.co/Viggle/Meridian
[H3 licence]: https://huggingface.co/Viggle/Meridian/blob/main/LICENSE
[canvas]: https://huggingface.co/Viggle/Meridian/blob/main/recam/h3.py
[two-video graph]: https://huggingface.co/Viggle/Meridian/blob/main/comfyui/meridian_workflow.json
[ComfyUI API]: https://docs.comfy.org/development/comfyui-server/comms_routes
