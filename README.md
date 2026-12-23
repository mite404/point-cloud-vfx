# point-cloud-vfx

The goal is to turn a moving shot into an editable Blender point cloud and film it again from
a new angle. The original video guides appearance. The point render guides motion and layout.

This repository contains the [seven-stage PRD](docs/point-cloud-prd.md),
[source tutorial](docs/claude-point-cloud-mirror.md), [Blender notes](docs/blender-automation.md)
and [reference stills](references/contact.jpg). The full video pipeline is not implemented.

## Check the ComfyUI graph

Run the static probe with Python 3.9 or later from the repository root.

```sh
python3 experiments/meridian/graph_probe.py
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
