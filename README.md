# point-cloud-vfx

The goal is to turn a moving shot into an editable Blender point cloud and film it again from
a new angle. The original video guides appearance. The point render guides motion and layout.

This repository contains the [seven-stage PRD](docs/point-cloud-prd.md),
[source tutorial](docs/claude-point-cloud-mirror.md) and
[Blender notes](docs/blender-automation.md). The full video pipeline is not implemented.

## Video references

- [MIRROR](https://www.youtube.com/watch?v=8ufp9DB_oOU) by Masaki Mizuno shows the 3D mirror
  and camera moves that inspired this project.
- [WAVE](https://www.youtube.com/watch?v=43h61QAXjpY) by Masaki Mizuno uses animated trajectories
  to distort the city around the dancers.

### MIRROR breakdown

[Eight full-resolution stills](references/stills/) from the making-of video:

| Point cloud | Finished shot |
| --- | --- |
| ![Gate rendered as points][gate] | ![Finished gate with two performers][gate-final] |
| ![Mirrored walkway as points][points] | ![Walkway after Meridian and MiniMax H3][final] |

| 3D reconstruction | Blender scene |
| --- | --- |
| ![Vista4D walkway and camera frame][walkway] | ![Shared mirror in Geometry Nodes][mirror] |

| Frame dimensions and length | Padding and resizing |
| --- | --- |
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

General preflight makes no ComfyUI writes if any prerequisite is blocked. Use
`bun run preflight --stage=generation` or `bun run preflight --stage=finishing` to allow a probe
based on that stage's prerequisites alone. The report still lists all stages. Generation and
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

## Plan and resume a local fixture shot

The shot runner requires Linux with `/proc` and util-linux `flock`. The pipeline stages write
small JSON fixtures without running Blender, contacting a provider or spending money. The optional
`assess` target reads video locally using FFmpeg, FFprobe and OpenCV. Run preflight separately to
check the tools for future pipeline stages.

Put a source clip and this `shot.json` in a shot directory, for example `shots/take-a/`:

```json
{"version": 1, "source": "take.mov"}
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

Stages run in dependency order: `prepare`, `solve`, `guide`, `generation`, `finish`. `plan` and
`run` target `finish` unless you name a stage. `resume` defaults to the last run's target. Use
`cancel` from another terminal to request a stop at the next safe boundary. The runner accepts
cancellation through final verification and refuses it once it starts saving completion. `status`
shows the run state and last published paths. If the source changes or goes missing, it reports
`inputError` and marks published outputs stale. `run` and `resume` still refuse to execute.
The runner ignores
uncommitted staging files left by unsuccessful runs and does not delete them automatically. Keep
`.shot/` and the runner-managed fields in `shot.json` intact so resume can verify results and
account for attempts.

To try fixture generation, copy `stages.generation.inputHash` from `plan` into an `approval` object
in `shot.json` while the runner is idle. Set `ceilingCents` on that object to at least `800`. Each
fake dispatch reserves 800 cents for that exact input hash, even if it fails. A changed input needs
new approval. An unknown attempt blocks further dispatches. This fixture runner has no provider
reconciliation command. `SHOT_FIXTURE_RESULT=failed` or `unknown` lets you exercise those paths
without a remote service.

## Assess a take before reconstruction

Prepare a shot directory as above with the exact continuous clip or exported trim to assess.
Use a self-contained MP4, MOV or Matroska video. Playlists and external tracks are unsupported.
Install FFmpeg and FFprobe with `fd:` input support and run `uv sync --locked`, then run:

```sh
bun run shot run shots/take-a assess
```

Open `stages.assess.output` for the report and `contact-sheet.jpg` beside it. The sheet labels
zero-based frame indexes and source presentation times in seconds. Finding ranges are inclusive.
`unmeasuredMotion` lists intervals where the tool could not fit scene motion.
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
    "outputPrefix": "take-a/native"
  }
}
```

Point `inputDir` and `assetsDir` at directories accessible to both the CLI and ComfyUI.
`plate` and `guide` are distinct files relative to ComfyUI's input directory. Use 73, 90, 107,
124, 141, 158, 175 or 243 frames and supply the matching `fixed_embed_<frames>.pt` in `assetsDir`.
The command checks file presence and readability. It does not inspect the video or embedding
contents. Use a relative `outputPrefix` under the ComfyUI output directory.

```sh
bun run meridian shots/take-a/shot.json shots/take-a/meridian-dry-run
```

On glibc Linux and macOS, the command publishes a new directory only after writing both the exact
API `graph.json` and a `recipe.json`. It refuses to replace an existing destination. The recipe lists
inputs, sizes, frame count and outputs. Open `graph.json` directly in the ComfyUI editor. The PNG
and MP4 branches both use the decoded images, so the PNGs do not pass through movie compression.
The dry run never submits a job, edits `shot.json` or loads weights. The fixture runner includes
the `meridian` settings in the generation input hash. Changing them invalidates generation and
downstream results and requires a new spend approval. It leaves the guide and earlier stages intact.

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
