# Vista4D export

The export writes the input folder for a Vista4D trial. It refuses a scene edited beyond its camera.

## Sub-features

- `export` writes two videos, four mask folders, the camera file and `recipe.json`.
- `refuse` rejects a wrong length, a mirror, a missing mask or an edited scene.

## How to get to it (user POV)

- `bun run vista4d <shot-dir>/shot.json <new-folder-inside-the-shot>`

## Driving it with the export test

Preconditions: none. The test builds its own 49-frame shot and calls the public command.

- **Every case.** Run `uv run --locked --offline python -B -m src.vista4d.export_test`. It takes
  about 3 minutes and exits 0 with no output.
- **Allowed move.** A moved camera in its own collection still exports.
- **Refused edits.** A holdout, a hidden or a moved performer is refused, even out of frame.

## Gotchas

- Take A in the helper has 73 frames. This export needs exactly 49, so it needs its own shot.
- The test scene has two coloured dots, so its stills show alignment and not picture quality.
- Extract stills by frame number. Seeking by time can land one frame late.
