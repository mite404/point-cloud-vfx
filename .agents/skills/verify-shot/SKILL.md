---
name: verify-shot
description: Proves the point-cloud-vfx shot runner still works on real footage. Runs Take A through
  the real `bun run shot` commands, checks that the point cloud looks like the plate, and saves
  stills. Use before landing a change to a pipeline stage, or when asked for stills or proof.
---

# Verify the shot runner

The product is a command line tool:
`bun run shot <plan|run|status|cancel|resume> <shot-dir> [stage]`.

Its result is a picture. A stage can report `verified` while the picture is unreadable, so every
proof here ends with stills that someone looks at.

Run every command from the repository root. In the commands below:

```sh
VERIFY=.agents/skills/verify-shot/scripts/take_a.py
OUT="$HOME/verify-$(date +%s)"
```

## Launch

There is no server. `.agents/setup` installs the tools, and `scripts/fetch-clips.sh` downloads
Take A. The helper creates its own shot directory, so runs do not share state.

## Doctor

```sh
sha256sum shots/source/mixkit-43213.mp4
bun run shot
```

The hash must start with `4bd91ddd`. The second command must print the usage line and exit 1.

## Gate

Run these first. None needs a live shot, and all of them also run in CI.

- `bun run format:check` checks formatting with Prettier and Ruff.
- `bun run lint` runs type-aware oxlint and Ruff.
- `bun run typecheck` runs TypeScript.
- `bun run fallow` finds dead code, duplicates and complex functions.
- `bun run test` runs the tests, including real Blender renders. It takes about 13 minutes here.

`bun run check` runs all five. The pre-commit hook runs all but the tests, and compares against
`HEAD`. CI skips the tests that need ComfyUI. Set `COMFYUI_URL`, `COMFYUI_PYTHON` and
`COMFYUI_UPSCALE_MODELS` to include them. No test judges whether a real clip stays recognisable.
That is what the drive below adds.

## Drive

```sh
PYTHONPATH=. uv run --locked --offline python -B "$VERIFY" run "$OUT"
```

It takes about 4 minutes on a two-core orb and must print `PASS`. Then open `$OUT/sheet.jpg`: the
plate is on the left and the point cloud on the right, for frames 0, 20, 44 and 72. Expect one
dancer with sharp edges, in the same pose on both sides.

Then play `$OUT/sheet.mp4`. It shows the same two pictures for all 73 frames, locked together, with
the frame number on both halves.

This tests data flow, not film quality. Keep test renders of the point cloud at or below 960 x 540.
The drive renders 640 x 360.

[The feature map](features/README.md) sets what to cover, not whichever command is convenient.

To judge a guide that another run made, with the camera unmoved. Pass `preview-master.mov` instead
of the frames folder to judge a neutral master:

```sh
PYTHONPATH=. uv run --locked --offline python -B "$VERIFY" \
  judge <guide-dir>/frames <prepare-dir>/plate.mov <sheet.jpg>
```

## Evidence

- Show `sheet.mp4` and `sheet.jpg` in the reply. The number alone is not proof of a good picture.
- Keep the printed JSON. `meanError` compares cloud and plate in 8-bit levels, and `wrongFrame`
  lists samples that match a different moment better than their own.
- Say what was made up. The helper replaces the GPU solve and the mattes with a flat room, one box
  around the dancer and a measured push-in. It proves nothing about real depth, real masks or a
  real generation. Everything from `cloud` to `pair` is the real code.
- Never raise `MAX_ERROR` to get a pass. Open the sheet and find the cause.

## Cleanup

Copy both sheets to `.amp/in/artifacts/` first, then run `rm -r "$OUT"`. Each run uses about 1 GB.
The runner closes its own Blender sessions, so do not kill Blender by name.
