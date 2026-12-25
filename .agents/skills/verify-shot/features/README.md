# Shot runner verification map

Read this before driving the runner, then follow the file for the feature you changed.

## Preconditions

- Take A is in `shots/source/`, and the doctor commands in [the skill](../SKILL.md) pass.
- `$VERIFY` and `$OUT` are set as the skill shows.
- `run` has finished once, so `$OUT/shot` holds a shot verified up to `pair`.

## Reporting

Report each feature as verified, blocked with the missing requirement, or failed with what you saw.
A feature with no line is not covered. Do not count a feature as verified through a different path.

## Features

- [Footage to guide](footage-to-guide.md) covers prepare, cloud, scene, coverage, guide and pair.
- [Run control](run-control.md) covers plan, status, approval, cancel and resume.
- [Vista4D export](vista4d-export.md) covers the 49-frame trial folder.

## Not mapped yet

- `assess`, local stand-in generation, `repair` and `upscale` have automated tests only.
- `finish` is not on `main` yet. Add it here with ETH-188, and judge its master as well as its
  guide.
- A real `solve`, SAM3 masks and generation need an NVIDIA GPU and the owner's approval.
