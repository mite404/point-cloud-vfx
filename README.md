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

## Script Blender through the contract

[`runBakuScript`](src/baku/contract.ts) runs a Psychoscript program against a short list of
[Baku] operations. Scripts can inspect the scene, duplicate a camera, change its lens and render
capped previews. They cannot edit the solved camera, overwrite a file or run other code.

The Zod schemas come from [`snapshot.json`](src/baku/snapshot.json), recorded from the installed
Baku and Blender. After an upgrade, run `bun run snapshot:baku` and review the diff.

[Baku]: https://github.com/anomalyco/baku

## Check the ComfyUI graph

Run the static probe from the repository root.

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
