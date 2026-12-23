# Point cloud mirror video: step-by-step tutorial

[Original Claude tutorial] · Source copy with a location removed. The scripts and claims are the
author’s. See the [PRD](point-cloud-prd.md) for verified camera keys and the two-video graph.

Dec 20, 2026 · @someone

## At a glance

You can recreate the effect from one ordinary shot: Vista4D turns it into a 3D point
cloud, Blender mirrors it and moves a new camera through it, and Meridian + MiniMax H3
repaint the rough render so it looks like real footage again.

> **In short:** the point cloud gives you a camera you can move after the shoot, but it
> looks like confetti. The video model’s job is to turn that confetti back into
> photography, using your original clip as the reference for how everything should look.

\[Diagram omitted: Claude requires sign-in to view it.\]

point cloud mirror pipeline · 7 stages, 2 inputs to the model

Read top to bottom. The model at stage 6 takes two inputs: the render tells it where
everything goes, and the original clip, carried around the side, tells it what everything
looks like.

## What you need

The hard requirement is GPU memory: the generation stage wants an 80 GB-class card, so
plan on a rented cloud GPU unless you own one.

> **In short:** Blender and ComfyUI run anywhere. Vista4D’s reconstruction and the
> Meridian + MiniMax H3 generation step are the heavy parts, and both expect a Linux box
> with a big NVIDIA GPU.

- [Vista4D] (Netflix Eyeline Labs, CVPR 2026) What it does here: Turns your clip into
  per-frame depth, camera poses and dynamic/sky masks Where it runs: Linux, CUDA 12.8,
  PyTorch 2.10 Notes: Code is Apache-2.0. Uses Pi3X (default) or Depth Anything 3 for
  depth and SAM3 for masks. No VRAM figure published.
- [SAM3][Vista4D] What it does here: Segments the moving subject Where it runs: Inside
  Vista4D Notes: Gated on Hugging Face: request access, then `hf auth login`.
- [Blender] 4.2 or newer What it does here: Holds the point cloud, mirror effect and new
  camera move Where it runs: Your Mac is fine Notes: Geometry Nodes and numpy are built
  in.
- [ComfyUI] 0.30.0 or newer What it does here: Runs the cleanup model Where it runs: GPU
  machine Notes: Native MiniMax H3 support since Aug 3, 2026.
- [MiniMax H3] What it does here: The video model that paints over the point cloud render
  Where it runs: GPU machine Notes: Open weights, 24 fps, up to 15 s, shorter side 768 px.
- [Meridian] (Viggle AI) What it does here: Two LoRA adapters that teach H3 to re-film an
  event from a new camera using a geometry render Where it runs: GPU machine Notes: Peak
  memory on one B200: 88 GiB at 73 frames, 113 GiB at 243 frames. Consumer cards are not
  validated.
- [Meridian-Comfy] + [T8 node pack] What it does here: Community INT8 build (about 34 GB)
  and ComfyUI nodes Where it runs: GPU machine Notes: Lower memory than the reference
  build. The pack’s author says a 16 GB card is not guaranteed.
- DaVinci Resolve or similar What it does here: Final grade and edit Where it runs: Your
  Mac Notes: You already know this part.

### Licences to read before you start

- **MiniMax H3 and Meridian weights** use the MiniMax H3 Community License. [Meridian’s
  model card][Meridian] and [this setup guide] both say its territory excludes the US, EU,
  UK and South Korea, and the [H3 model card][MiniMax H3] links an application form for
  those regions. Read the licence text itself before running the weights.

- **VGGT-Omega** (used by Meridian’s own geometry step) is FAIR non-commercial research
  only.

- **Depth Anything 3** large models are CC BY-NC 4.0; the base and small models are
  Apache-2.0.

- Client work raises all of these at once, so treat this pipeline as personal or R&D until
  the licences are settled.

## Set up ComfyUI

Run two copies of ComfyUI: one on your Mac for learning the interface, and one on a rented
NVIDIA GPU for the actual Meridian + MiniMax H3 work.

> **In short:** ComfyUI is a node editor, like Resolve’s Fusion page, that runs AI models
> instead of compositing operations. The app itself is light. What decides quality and
> speed is which model files you load into it, and the GPU underneath.

### Which machine does what

- Your Mac (Apple Silicon, ComfyUI Desktop) Good for: Learning nodes, building and testing
  graphs, partner (cloud API) nodes Not good for: Meridian and full MiniMax H3. Meridian’s
  reference build targets one high-memory CUDA GPU, and Macs have no CUDA.
- Rented Linux GPU, 80 GB-class (H100, H200, B200) Good for: Running this pipeline’s Stage
  6 Not good for: Paying for idle time: shut it down between sessions
- Comfy Cloud Good for: Stock MiniMax H3 templates with no setup Not good for: Meridian: I
  couldn’t confirm you can load its adapters there

### A. ComfyUI Desktop on your Mac

From [Comfy’s macOS guide][]: macOS 13 or later on an M1 or newer.

1.  Download the `.dmg` from comfy.org/download and drag **Comfy Desktop** into
    Applications. Pick the plain macOS Desktop installer, not a larger build bundled with
    models: ComfyUI itself is small, and the models this pipeline needs are separate
    downloads that live on the GPU machine.

2.  If macOS blocks the first launch, open **System Settings → Privacy & Security** and
    click **Open Anyway**.

3.  Models and outputs live in a shared library at `~/ComfyUI-Shared`.

4.  Open **Templates**, load any image template and run it once to learn the basics: Load,
    model loader, sampler, Save.

### B. ComfyUI on a rented Linux GPU

Comfy’s [system requirements] ask for Python 3.13 (3.12 if a custom node fails) and a
PyTorch build for CUDA 13.0 on NVIDIA. A typical manual install:

```bash
git clone https://github.com/comfyanonymous/ComfyUI.git
cd ComfyUI
python3.13 -m venv .venv && source .venv/bin/activate
pip install torch torchvision torchaudio --index-url https://download.pytorch.org/whl/cu130
pip install -r requirements.txt
python main.py --listen 127.0.0.1 --port 8188
```

Then, on your Mac, open a tunnel and use ComfyUI in your own browser:

```bash
ssh -L 8188:127.0.0.1:8188 you@your-gpu-host
# then open http://localhost:8188
```

Move clips back and forth with `rsync` or `scp`. Many GPU rental services also offer a
ready-made ComfyUI image, which skips the install.

### C. Where the files go

- `diffusion_models/` What goes there: MiniMax H3 transformer, such as
  `minimax_h3_fl2va_bf16.safetensors`
- `text_encoders/` What goes there: Qwen3-VL encoder for H3 (Meridian doesn’t use one at
  inference)
- `vae/` What goes there: H3 video VAE
- `loras/` What goes there: `meridian_teacher_lora.safetensors`,
  `meridian_turbo_lora.safetensors`
- `meridian/` What goes there: Only for the T8 INT8 route: the INT8 Meridian build and
  VGGT-Omega

Custom node code goes in `ComfyUI/custom_nodes/`. When you drag a workflow JSON onto the
canvas and nodes show red, install ComfyUI-Manager and use its **Install Missing Custom
Nodes**, then restart ComfyUI.

### D. First test before Meridian

Run the stock **MiniMax H3 image-to-video** template at 73 frames. If that renders
cleanly, the GPU, drivers and H3 files are right, and any later problem is in the Meridian
wiring.

### Why your Nano Banana results looked bad

I can’t see which node you used, so these are the likely causes, most likely first:

1.  **An older model through a community node.** Nodes that take a Google AI Studio key,
    such as [ComfyUI-NanoBanano], call Gemini 2.5 Flash Image, which that repo says is
    capped at about 1024 px on the long side. That’s well below what the current Nano
    Banana models produce.

2.  **Low default settings.** ComfyUI’s own [Nano Banana 2 node] offers 1K, 2K or 4K
    output and a thinking level. [Comfy’s Nano Banana 3 guide] notes that `MINIMAL`
    thinking reasons less before drawing. Set resolution to 2K or 4K and thinking to
    `HIGH` for hero work.

3.  **Different billing path.** ComfyUI’s built-in Nano Banana nodes are partner nodes
    that run on your Comfy account credits, not on a Google AI Studio login. If you went
    the AI Studio route, you were likely on a community node (cause 1).

None of this affects the mirror pipeline, which uses MiniMax H3 for video, not Nano
Banana.

## Stage 1: Shoot and prep the footage

Ordinary single-camera video is enough. No depth camera, LiDAR or multi-cam rig is needed:
Pi3X and Depth Anything 3 estimate depth and camera motion from the pixels alone.

> **In short:** the model rebuilds 3D from parallax, the way your eye does. Give it a
> clean pinhole image (no warping), real camera movement, and a subject that stays sharp.

### How to shoot it

1.  **Move the camera.** A slow push, arc or walk gives the background parallax, which is
    what turns it into solid 3D. A locked-off shot only ever sees one side of everything.

2.  **Keep the focal length fixed.** No zooming or focus breathing mid-shot.

3.  **Turn off digital stabilization and in-camera lens correction.** Both warp the frame
    in ways a pinhole model can’t explain. Optical stabilization is less of a problem.

4.  **Use a fast shutter and avoid heavy rolling shutter.** Motion blur on the subject
    becomes smeared points.

5.  **Shoot or conform to 24 fps.** Meridian and H3 work at 24 fps only.

6.  **Keep the take short.** One generation covers 73 to 243 frames (about 3 to 10
    seconds).

7.  **Leave room around the subject.** Anything the camera never saw becomes a hole when
    you swing the virtual camera around. Expect to see grey gaps behind your subject.

8.  **Shoot a display-referred image, or make a Rec.709 proxy.** The models were trained
    on normal-looking video. Keep the log original for your final grade.

**What MIRROR’s own footage shows:** the source shots are wide-angle and handheld, under
flat overcast light, and the moves are slow walks and arcs. The finished mirrored twins
still carry small generation artifacts, such as a doubled hairline on one twin, so plan a
cleanup pass in Stage 7.

### Does a lens solve or camera track help?

Yes for undistortion, probably for focal length, and only with code changes for a full
camera track.

- **Undistort the plate** (lens grid, ST map, or Nuke/SynthEyes/3DEqualizer distortion
  model) Likely gain: High for wide or cheap lenses. Straight railings and window edges
  stay straight in the cloud. How it plugs in: Render an undistorted plate and feed that
  to Vista4D. Keep the distortion model to re-apply at the end if you want the original
  lens look.
- **Known focal length** (from metadata, a lens solve, or [fSpy] vanishing-point
  calibration) Likely gain: Medium. Fixes the scene’s depth “squash”, which shows up when
  you orbit far. How it plugs in: [Pi3X] says it supports optional camera intrinsics,
  poses and depth. [Depth Anything 3] lists pose conditioning. Vista4D’s README doesn’t
  expose either, so you’d edit its recon script.
- **Solved camera track** (SynthEyes, PFTrack, Blender’s tracker) Likely gain: Medium on
  long or tricky moves, low on short clean ones. Mostly reduces drift and gives you
  real-world scale. How it plugs in: Same route: inject poses into Pi3X or DA3. Easier
  win: use the solve in Blender to line up the ground plane and scale (Stage 3).
- **Vanishing-point calibration** (fSpy on one frame) Likely gain: Low to medium. Good for
  a quick focal estimate and a true horizon. How it plugs in: Use its focal length as
  above, and its horizon to level the scene in Blender.

I couldn’t find any published numbers on how much each step improves Vista4D’s output.
These ratings come from how the models work, so test on your own clip: run reconstruction
once raw and once undistorted, and compare the railings.

## Stage 2: Reconstruct the 4D point cloud with Vista4D

Vista4D’s preprocess step gives you, per frame, a depth map, a camera, a mask of what
moves and a mask of the sky. Turning those into points is a short script.

> **In short:** a depth map says how far away each pixel is. Push every pixel out along
> its camera ray by that distance and you get a 3D point with the pixel’s colour. Do it
> for every frame and you have an animated point cloud. The dynamic mask splits it into a
> frozen set (the set) and a moving set (the performer).

### 2a. Install Vista4D (Linux GPU box)

From the [Vista4D README][Vista4D]:

```bash
conda create -n vista4d python=3.12 && conda activate vista4d
pip3 install torch==2.10.0 torchvision==0.25.0 --index-url https://download.pytorch.org/whl/cu128
pip3 install -r requirements.txt
export TORCH_CUDA_ARCH_LIST="8.0;8.9;9.0+PTX" # skip this and Flash Attention can run out of memory
pip3 install flash-attn==2.8.3 --no-build-isolation
pip3 install "xfuser[flash-attn]==0.4.5"
hf auth login   # after SAM3 access is approved
```

### 2b. Run reconstruction and segmentation

Put your clip where the example script expects it, then run the example with your clip’s
name:

```bash
EXAMPLE=my-clip RECON_METHOD=pi3 bash scripts/preprocess/example_recon_and_seg_single.sh
```

Results land in `./results/single/my-clip/recon_and_seg/`: `video.mp4`, `depths/00000.exr`
and so on, `dynamic_mask/*.png`, `sky_mask/*.png`, and `cameras.npz` with intrinsics and
extrinsics. Pi3X is the default and uses less VRAM than Depth Anything 3.

Open two or three depth EXRs in Resolve or Nuke and scrub them. Flicker or a bent subject
here will show up in every later stage.

### 2c. Convert depth to points

Vista4D doesn’t document a point cloud export, so this script builds one. I tested it on a
small fake recon folder, not on real Vista4D output: the folder names come from the
README, but the key names inside `cameras.npz` aren’t documented. Run it once, read the
printed keys, and fix the two marked lines. Install its two libraries first with
`pip install opencv-python-headless OpenEXR` (current OpenCV wheels can’t read EXR, so
OpenEXR does that part).

```python
# vista4d_to_points.py  -  python vista4d_to_points.py <recon_and_seg folder> [pixel step]
import os, sys, glob
import cv2, numpy as np, OpenEXR

root = sys.argv[1]
step = int(sys.argv[2]) if len(sys.argv) > 2 else 2    # 2 = every other pixel

cams = np.load(f"{root}/cameras.npz")
print("cameras.npz keys:", cams.files)
K = cams["intrinsics"]          # FIX: (N,3,3) intrinsics key
E = cams["extrinsics"]          # FIX: (N,4,4) extrinsics key
C2W = np.linalg.inv(E)          # delete if E is already camera-to-world

def read_depth(path):
    channels = OpenEXR.File(path).channels()
    first = channels.get("Z") or channels.get("R") or next(iter(channels.values()))
    d = np.asarray(first.pixels, np.float32)
    return d[..., 0] if d.ndim == 3 else d

depth_files = sorted(glob.glob(f"{root}/depths/*.exr"))
cap = cv2.VideoCapture(f"{root}/video.mp4")
sp, sc, dp, dc, df = [], [], [], [], []
for i, path in enumerate(depth_files):
    ok, bgr = cap.read()
    depth = read_depth(path)
    h, w = depth.shape
    bgr = cv2.resize(bgr, (w, h))
    name = os.path.basename(path).replace(".exr", ".png")
    moving = cv2.imread(f"{root}/dynamic_mask/{name}", 0) > 127
    sky = cv2.imread(f"{root}/sky_mask/{name}", 0) > 127
    v, u = np.mgrid[0:h:step, 0:w:step]
    z = depth[v, u]
    keep = np.isfinite(z) & (z > 0) & ~sky[v, u]
    u, v, z = u[keep], v[keep], z[keep]
    rays = np.linalg.inv(K[i]) @ np.stack([u + .5, v + .5, np.ones_like(z)])
    world = (C2W[i][:3, :3] @ (rays * z) + C2W[i][:3, 3:4]).T
    rgb = bgr[v, u][:, ::-1] / 255.0
    m = moving[v, u]
    dp.append(world[m]); dc.append(rgb[m]); df.append(np.full(m.sum(), i))
    if i % 5 == 0:                  # the set doesn't move: sample it every 5th frame
        sp.append(world[~m]); sc.append(rgb[~m])

np.savez("vista4d_points.npz",
         static_xyz=np.concatenate(sp), static_rgb=np.concatenate(sc),
         dyn_xyz=np.concatenate(dp), dyn_rgb=np.concatenate(dc), dyn_frame=np.concatenate(df),
         c2w=C2W, K=K, width=w, height=h)
print("frames:", len(depth_files))
```

The script assumes OpenCV camera axes and depth measured along the optical axis, which is
the usual convention for these models. If the cloud looks like it’s curving into a bowl,
the depth is distance along the ray instead: divide `rays` by its length before
multiplying by `z`.

## Stage 3: Bring it into Blender and split static from dynamic

You end up with two objects and a camera: `Vista4D_Static` (the set, frozen),
`Vista4D_Dynamic` (the performer, every frame stored in one mesh) and `Vista4D_SourceCam`
(the original camera move). That matches the collection names in the video.

> **In short:** the static cloud is like a set built once. The dynamic cloud is like a
> flipbook: all its pages sit in one object, and Geometry Nodes shows only the page for
> the current frame.

### 3a. Run the import script

Open Blender’s **Scripting** tab, paste this, set `NPZ` to your file, and press **Run
Script**. I checked the syntax and the axis maths outside Blender; I haven’t run it inside
Blender.

```python
# import_vista4d.py  -  paste into Blender's Scripting tab, set NPZ, press Run
import bpy, numpy as np
from mathutils import Matrix

NPZ = "/path/to/vista4d_points.npz"
d = np.load(NPZ)

# OpenCV world (x right, y down, z forward) -> Blender world (z up)
CV_TO_BL = np.array([[1, 0, 0, 0], [0, 0, 1, 0], [0, -1, 0, 0], [0, 0, 0, 1]], float)

def make_cloud(name, xyz, rgb, frames=None):
    xyz = (CV_TO_BL[:3, :3] @ xyz.T).T.astype(np.float32)
    mesh = bpy.data.meshes.new(name)
    mesh.vertices.add(len(xyz))
    mesh.vertices.foreach_set("co", xyz.ravel())
    col = mesh.color_attributes.new("Col", 'FLOAT_COLOR', 'POINT')
    rgba = np.c_[rgb, np.ones(len(rgb))].astype(np.float32)
    col.data.foreach_set("color", rgba.ravel())
    if frames is not None:
        fa = mesh.attributes.new("src_frame", 'INT', 'POINT')
        fa.data.foreach_set("value", frames.astype(np.int32))
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.scene.collection.objects.link(obj)
    return obj

make_cloud("Vista4D_Static", d["static_xyz"], d["static_rgb"])
make_cloud("Vista4D_Dynamic", d["dyn_xyz"], d["dyn_rgb"], d["dyn_frame"])

# Source camera, keyed per frame
w, h = int(d["width"]), int(d["height"])
scene = bpy.context.scene
scene.render.resolution_x, scene.render.resolution_y = w, h
scene.render.fps = 24
scene.frame_start, scene.frame_end = 1, len(d["c2w"])
cam_data = bpy.data.cameras.new("Vista4D_SourceCam")
cam_data.sensor_fit = 'HORIZONTAL'
cam_data.sensor_width = 36.0
cam = bpy.data.objects.new("Vista4D_SourceCam", cam_data)
scene.collection.objects.link(cam)
FLIP = np.diag([1.0, -1.0, -1.0, 1.0])          # OpenCV camera axes -> Blender camera axes
for i, (c2w, K) in enumerate(zip(d["c2w"], d["K"])):
    cam.matrix_world = Matrix((CV_TO_BL @ c2w @ FLIP).tolist())
    cam.keyframe_insert("location", frame=i + 1)
    cam.keyframe_insert("rotation_euler", frame=i + 1)
    cam_data.lens = K[0, 0] * 36.0 / w
    cam_data.shift_x = (w / 2 - K[0, 2]) / max(w, h)
    cam_data.shift_y = (K[1, 2] - h / 2) / max(w, h)
    cam_data.keyframe_insert("lens", frame=i + 1)
scene.camera = cam
```

**Check it:** look through `Vista4D_SourceCam` at frame 1 and lay the source clip over it
as a camera background image. The cloud should sit on the plate. If the camera snaps 360°
between frames, select its rotation curves in the Graph Editor and run **Channel →
Discontinuity (Euler) Filter**.

### 3b. Make the dynamic cloud play back

Add a Geometry Nodes modifier to `Vista4D_Dynamic` and build this chain:

1.  **Named Attribute** (Integer, `src_frame`) into **Compare** (Integer, *Not Equal*)
    input A.

2.  **Scene Time** → *Frame*, through a **Math** *Subtract 1*, into Compare input B
    (Blender frame 1 is source frame 0).

3.  **Delete Geometry** (domain *Point*) with Compare as the selection. Only the current
    frame’s points survive.

4.  **Mesh to Points** with a small radius (start around 0.005 and adjust to your scene
    scale).

5.  **Set Material** with a material whose **Color Attribute** node reads `Col` and feeds
    an **Emission** shader. Emission keeps the render flat, like the source pixels.

Give `Vista4D_Static` the same last two nodes (Mesh to Points, Set Material). Render with
Cycles if Eevee doesn’t draw the points.

### 3c. Tidy the cloud

- Delete stray points floating in front of the camera; these are depth errors at object
  edges.

- If you solved a camera track in Stage 1, use it to level the floor and set real scale
  now. A level ground plane makes the mirror in Stage 4 easier to place.

## Stage 4: Mirror the scene with Geometry Nodes and design the new camera move

The mirror is one reusable node group that copies the points, reflects the copy across a
plane you place with an Empty, and joins the two. The video’s group is called
`C06 | Shared Grounded Mirror` with a `Mirror Enabled` switch; my reading of the name is
that one group is shared by the static and dynamic clouds, with the plane standing on the
ground.

> **In short:** a mirror is a plane. For every point, measure how far it sits in front of
> the plane, then place a twin the same distance behind it. Move or rotate the plane and
> the whole reflection slides with it, which is how the effect animates.

### 4a. Place the mirror plane

1.  Add an Empty (Plain Axes) named `Mirror_Plane` where you want the seam, standing on
    the floor.

2.  Rotate it so its local X axis points across the seam. X is the mirror’s normal: points
    are reflected along it.

### 4b. Build the node group

Create a node group with inputs `Geometry`, `Mirror Object` (Object), `Mirror Enabled`
(Boolean):

1.  **Object Info** on `Mirror Object` gives the plane’s Location (`O`) and Rotation.

2.  **Rotate Vector** turns (1, 0, 0) by that Rotation to get the normal `n`.

3.  With **Position** `P`: Vector Math *Subtract* `P − O`, then *Dot Product* with `n`
    gives the distance `d`.

4.  *Scale* `n` by `2d`, then *Subtract* that from `P`. This is the reflected position,
    `P − 2((P − O)·n)n`.

5.  **Set Position** with that vector on a copy of the geometry, then **Join Geometry**
    with the untouched original.

6.  **Switch** (Geometry) between the original and the joined result, driven by
    `Mirror Enabled`.

Add the group to both clouds, before Mesh to Points, and point both at the same
`Mirror_Plane`.

### 4c. Animate the mirror (optional)

- Keyframe `Mirror_Plane`’s location or rotation to sweep the seam through the scene.

- Keyframe `Mirror Enabled` for a hard on/off cut.

- For a growing reflection, delete mirrored points whose distance `d` is above an animated
  threshold before the Join.

### 4d. Design the reshoot camera

1.  Duplicate `Vista4D_SourceCam` as `ReshootCam` and clear its keys, or keep them and
    offset them.

2.  Keyframe the new move. The screenshots show a camera rolled about 90° and tilted up,
    which turns the walkway railings into a kaleidoscope.

3.  Stay near the original viewpoint where you can. Every surface the source camera never
    saw is a hole that H3 has to invent, and large orbits invent the most.

4.  Scrub the whole range in the viewport with points drawn large. Holes that are fine in
    one frame can open up mid-move.

## Stage 5: Render the passes

You need two clips of exactly the same length: the original source clip, and the point
cloud rendered through `ReshootCam`. Meridian reads them as a pair.

> **In short:** the render is the blueprint (where things are and how the camera moves),
> and the source clip is the paint sample (what things really look like). The model
> repaints the blueprint with the sample’s look.

- Frame rate Value: 24 fps Why: Meridian and H3 only work at 24 fps.
- Length Value: 73, 90, 107, 124, 141, 158, 175 or 243 frames Why: Meridian’s allowed
  lengths (all 17k + 5). 243 frames is about 10 s, the longest.
- Render size Value: 832 × 480 for 16:9, or render 1344 × 768 and let ComfyUI shrink it
  Why: Meridian conditions at the 480-class canvas and outputs at the 768-class canvas.
  Sides must divide by 32.
- Background Value: World colour mid grey (about 0.5) Why: Meridian’s own geometry render
  shows unseen areas as grey holes. Matching that should look familiar to the model; this
  is my inference, not documented.
- Colour management Value: View transform *Standard*, not AgX or Filmic, Look *None* Why:
  AgX and Filmic tone-map the emission colours away from the plate’s real pixel values.
- Shading Value: Emission only, no lights, no motion blur, no depth of field Why: The
  render should carry the plate’s colours unchanged.
- Format Value: PNG sequence or ProRes 422 HQ Why: Avoids compression blocks that the
  model could read as texture.

Also export the source clip trimmed to the same frame count, conformed to 24 fps,
undistorted if you undistorted for Stage 2.

Render one extra copy with points drawn larger and holes filled in black. It’s handy for
the before/after split screen, like the “POINT CLOUD” side in the video.

## Stage 6: Clean it up in ComfyUI with Meridian + MiniMax H3

Start from Meridian’s own ComfyUI workflow and swap its built-in geometry step for your
source clip and Blender render. Neither Viggle nor the video’s author documents this swap;
it follows from how Meridian’s node is built, so treat it as the likely method rather than
a confirmed recipe.

> **In short:** MiniMax H3 is a video model that can take reference videos. Meridian is a
> pair of adapters that teach H3 one job: “here is the real footage, here is a rough
> render from a new camera, now film the real thing from that camera.” Your Blender render
> is the rough render, and your source clip is the real footage.

### 6a. Why the swap works

Meridian’s [`MeridianGeometry` node] only runs Meridian’s own reconstruction (VGGT-Omega)
and camera flags such as `--boom 0.35 --pivot 0.5,0.55`, then returns two image batches:
`source` and `render`, plus `width`, `height` and `length`. Nothing after it knows where
those frames came from. So you replace that node with two **Load Video** nodes: your
source clip into the `source` path and your Blender render into the `render` path. You get
Blender’s full control (mirror, any camera) instead of Meridian’s preset moves.

### 6b. Install

1.  Update ComfyUI to 0.30.0 or newer.

2.  Download the H3 base files from [Comfy-Org/MiniMax-H3]. Meridian’s card says to use
    `minimax_h3_fl2va_bf16.safetensors`, not the `ref2va` file, plus the H3 video VAE.

3.  From [Viggle/Meridian][Meridian], get the `comfyui/` folder:
    `meridian_teacher_lora.safetensors`, `meridian_turbo_lora.safetensors`, the two node
    files (`meridian_geometry.py`, `meridian_embed.py`) and the two workflows
    (`meridian_workflow.json`, `meridian_workflow_geometry.json`). Follow its
    [installation guide] for where each goes.

4.  Lower-memory alternative: [t8star/Meridian-Comfy][Meridian-Comfy] has an INT8 Meridian
    build (about 34 GB, DMD already merged, so don’t add the DMD LoRA again) that runs
    with the [T8 node pack] and its `examples/workflows/37-meridian` workflow.

### 6c. Wire the graph

1.  Open `meridian_workflow_geometry.json`.

2.  Delete `Meridian Geometry`. Add two **Load Video** nodes (from Video Helper Suite or
    ComfyUI’s native video loader): one for the source clip, one for the Blender render.

3.  Connect them where `source` and `render` used to go. Feed the frame count into
    anything that took `length`, and the canvas size into anything that took `width` and
    `height`.

4.  Leave **Meridian Frozen Prompt** where it is, between `MiniMaxH3ReferenceToVideo` and
    the sampler. It swaps in a fixed prompt embedding for your frame count
    (`fixed_embed_{frames}.pt`), so a length that isn’t on Meridian’s list fails here.

5.  Sampling: Meridian’s CLI default is 4 steps with both adapters at weight 1.0 and flow
    shift 3. Its card says the ComfyUI `steps` value is one less than the CLI’s `--steps`.
    For a higher-quality pass, the CLI runs the teacher adapter alone at 50 steps, flow
    shift 12.

### 6d. What the nodes in the video are doing

The screenshots show the author’s own helper nodes (labelled Khaki) doing the bookkeeping
for step 3:

- **RND Tensor Shape Dim** reads a tensor’s size: dim 0 is frame count, dim 1 is height,
  dim 2 is width. That’s where `Set_SOURCE_LENGTH`, `Set_ORIG_HEIGHT` and `Set_ORIG_WIDTH`
  come from.

- **Meridian Length** plus the **Math Expression** ending in `+ 16)//17 * 17 + 5` snap the
  frame count onto H3’s 17k + 5 grid, with the **Int** of 243 as the cap.

- **EndPadding** pads the clips out to that length so source and render match.

- **Resize Image/Mask** at multiplier 0.70 shrinks the frames, most likely to reach the
  480-class conditioning canvas.

### 6e. Hardware for this stage

Meridian’s reference build peaked at 88 to 113 GiB on one B200, depending on length, and
an RTX 4090 is not a validated setup. The realistic options are a rented 80 GB+ cloud GPU,
the INT8 T8 build on the biggest card you can get, or a shorter clip (73 frames uses the
least).

### 6f. If Meridian won’t run

- **Vista4D’s own model** is built for exactly this job: it takes a point cloud render
  plus the source clip and generates the reshot video. Its documented route uses its own
  renderer and camera UI (`bash cam_ui/startup.sh`, then `example_render_single.sh` and
  `example_inference_single.sh`), so the Blender mirror needs extra work to fit in.

- **Plain MiniMax H3 reference-to-video** with the Blender render as the reference video
  and a source frame as an image reference. [ComfyUI has shown this pattern] with a
  Blender blockout. Expect looser geometry than Meridian.

- **H3 on Comfy Cloud** runs the standard templates without your own GPU. I couldn’t
  confirm whether the Meridian adapters can be loaded there.

## Stage 7: Finish, grade and edit

The model hands back 24 fps video on a 768-class canvas (1344 × 768 for 16:9), so
finishing is mostly upscaling, matching and hiding seams.

> **In short:** treat the generated clip like a VFX plate from a vendor: check it frame by
> frame, upres it, match it to the hero footage, then cut.

1.  **Review for drift.** Scrub for faces that change, text that melts and railings that
    bend. The video’s own result shows a slightly different face on the mirrored twin, so
    expect some.

2.  **Upscale.** H3’s model card names a separate H3-Regenerate-2K model for 2K output; a
    conventional upscaler works too.

3.  **Re-apply lens distortion** if you undistorted in Stage 1 and want the original lens
    character back.

4.  **Grade.** Match the generated clip to your original log footage in Resolve. The
    models saw a Rec.709 proxy, so this is where your real grade happens.

5.  **Drop the generated audio.** H3 makes stereo sound in the same pass; you’ll likely
    replace it.

6.  **Longer shots.** One pass tops out at 243 frames. Split longer moves into overlapping
    chunks and dissolve across the overlap, or cut on motion.

## Gotchas

- **Frame counts are strict.** Use exactly 73, 90, 107, 124, 141, 158, 175 or 243 frames
  at 24 fps, for both clips. Anything else breaks the frozen prompt or the H3 length grid.

- **The source and render must line up frame for frame.** Same first frame, same length,
  same frame rate.

- **Holes are the model’s to invent.** The further `ReshootCam` strays from the source
  camera, the more the result is guessed rather than recovered.

- **Depth errors at edges** turn into floating “curtains” of points behind the subject.
  Trim them in Blender or tighten the dynamic mask before export.

- **Scale is arbitrary.** Vista4D’s and Meridian’s translation units are relative to the
  reconstruction, not metres, so set point radius and mirror placement by eye or from a
  camera solve.

- **Licences:** the H3 territory clause, VGGT-Omega’s non-commercial terms and SAM3’s
  gated access all apply before you touch client work.

- **Unverified bits in this guide:** the two scripts haven’t run on real Vista4D output,
  the `cameras.npz` key names are undocumented, and the Load Video swap in Stage 6 is
  inferred from the node code and the video’s screenshots.

## Sources

The effect is from MIRROR by AM4 studio (Masaki Mizuno, Oct 5, 2026). I watched sampled
frames of MIRROR and of WAVE (Oct 31, 2025), the second link. Neither shows the breakdown
captions from your screenshots in the frames I checked, and neither description links a
workflow, so the pipeline steps still come from your screenshots. WAVE is an earlier piece
that deliberately induces AI hallucination in live footage, not the mirror technique.

- [Vista4D project page] and [GitHub README][Vista4D]

- [Vista4D paper (arXiv 2604.21915)]

- [Vista4D eval data layout]

- [Meridian model card][Meridian], [inference guide], [ComfyUI folder],
  [`meridian_geometry.py`][`MeridianGeometry` node], [`meridian_embed.py`]

- [t8star/Meridian-Comfy][Meridian-Comfy] and [T8 node pack]

- [MiniMax H3 model card][MiniMax H3] and [ComfyUI day-0 post][ComfyUI]

- [MiniMax H3 in ComfyUI: VRAM and licence notes (vdf.ai)][this setup guide]

- [Comfy’s MiniMax H3 page]

- [Pi3X README][Pi3X] and [Depth Anything 3 README][Depth Anything 3]

- [fSpy]

- [ComfyUI system requirements][system requirements] and [macOS Desktop
  install][Comfy’s macOS guide]

- [ComfyUI Nano Banana 2 node][Nano Banana 2 node], [Nano Banana 3
  guide][Comfy’s Nano Banana 3 guide] and [ComfyUI-NanoBanano]

  [Original Claude tutorial]: https://claude.ai/artifact/MBLnY5EYNHyix5XjHAuM5C#c02d74ca-4fc3
  [Vista4D]: https://github.com/Eyeline-Labs/Vista4D
  [Blender]: https://www.blender.org/
  [ComfyUI]: https://blog.comfy.org/p/minimax-h3-day-0-support-in-comfyui
  [MiniMax H3]: https://huggingface.co/MiniMaxAI/MiniMax-H3
  [Meridian]: https://huggingface.co/Viggle/Meridian
  [Meridian-Comfy]: https://huggingface.co/t8star/Meridian-Comfy
  [T8 node pack]: https://github.com/T8mars/comfyui-minimax-h3-audio-T8
  [this setup guide]: https://vdf.ai/blog/minimax-h3-local-comfyui/
  [Comfy’s macOS guide]: https://docs.comfy.org/installation/desktop/macos
  [system requirements]: https://docs.comfy.org/installation/system_requirements
  [ComfyUI-NanoBanano]: https://github.com/ShmuelRonen/ComfyUI-NanoBanano
  [Nano Banana 2 node]: https://docs.comfy.org/built-in-nodes/GeminiNanoBanana2V2
  [Comfy’s Nano Banana 3 guide]: https://docs.comfy.org/tutorials/partner-nodes/google/nano-banana-3
  [fSpy]: https://github.com/stuffmatic/fSpy
  [Pi3X]: https://huggingface.co/yyfz233/Pi3X/blob/main/README.md
  [Depth Anything 3]:
    https://raw.githubusercontent.com/ByteDance-Seed/Depth-Anything-3/main/README.md
  [`MeridianGeometry` node]:
    https://huggingface.co/Viggle/Meridian/blob/main/comfyui/meridian_geometry.py
  [Comfy-Org/MiniMax-H3]: https://huggingface.co/Comfy-Org/MiniMax-H3
  [installation guide]: https://huggingface.co/Viggle/Meridian/blob/main/docs/installation.md
  [ComfyUI has shown this pattern]: https://x.com/ComfyUI/status/2092679517588574690
  [Vista4D project page]: https://eyeline-labs.github.io/Vista4D
  [Vista4D paper (arXiv 2604.21915)]: https://arxiv.org/abs/2604.21915
  [Vista4D eval data layout]: https://huggingface.co/datasets/Eyeline-Labs/Vista4D-Eval-Data
  [inference guide]: https://huggingface.co/Viggle/Meridian/blob/main/docs/inference.md
  [ComfyUI folder]: https://huggingface.co/Viggle/Meridian/tree/main/comfyui
  [`meridian_embed.py`]: https://huggingface.co/Viggle/Meridian/blob/main/comfyui/meridian_embed.py
  [Comfy’s MiniMax H3 page]: https://comfy.org/minimax-h3/
