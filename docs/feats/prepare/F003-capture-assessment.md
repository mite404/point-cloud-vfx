# F003-capture-assessment

## Status

- Goal: tell an artist whether a take can support a reshoot, and what to do when it cannot.
- Outcome: Each take gets a numbered contact sheet and an actionable capture verdict
- Initial priority: P0
- Effort: Medium
- Risk: medium; a false pass wastes reconstruction time, and a false metric claim misleads.
- Depends on: F002-resumable-shot.
- Planned at: `d3e8ccc93e9c91160bd584788aa0cd52ab83afae`, 2026-12-23
- Linear: ETH-172
- Local path: `docs/feats/prepare/F003-capture-assessment.md`

## Why this matters

Camera solving needs parallax. A locked-off shot looks clean but gives a solver nothing.

## Current state

`scripts/fetch-clips.sh` provides two takes of one dancer. Take A is 156 frames with a slow
push-in past columns at several depths. Take B is 192 frames from a locked-off camera. Neither has
signage or a hand crossing a rail, so neither can close the release gate in ETH-189.

## Approach

Add an assess stage to the shot runner. Measure cuts, blur, zoom, rolling shutter risk and
parallax. Report each finding with its evidence, its frame range and an action. Use uv and Ruff
for Python if OpenCV is needed, called through one narrow command.

## Scope

- In: the assess stage, contact sheet, shooting checklist, overrides saved with the shot, tests.
- Out: a camera solve, metric distance, lens calibration and any model download.

## Steps

1. **Number the contact sheet**. Label real source frame indexes and timestamps.
2. **Find cuts and blur**. A cut requires a new trim. Do not offer to continue across it.
3. **Separate zoom from translation**. Fit a homography and look for depth-dependent residuals. A
   pan or zoom without them is weak evidence, never proof of translation.
4. **Report actionable findings**. Say unknown when evidence is too weak to decide.
5. **Keep the user override**. Save who overrode what and why with the shot.
6. **Write the shooting checklist**. Cover the rail, signage and parallax a release take needs.

## Test plan

- Render synthetic takes with known motion: an arc past two depths, a locked pan, a pure zoom, a
  static camera and a hard cut. Derive expected verdicts from the camera path, not from output.
- Run takes A and B. Take B must be flagged for missing parallax.

## Why this approach?

- Without this structure: a single quality score hides why a take fails and what to reshoot.
- This buys: every finding names its frames and action, and unknown stays distinct from pass.

## Files You'll Touch

| Path                         | Role          | Contains                       | Edit or Read |
| ---------------------------- | ------------- | ------------------------------ | ------------ |
| `src/shot/`                  | Shot runner   | Stage table                    | Edit         |
| `src/capture/`               | Assessment    | Measurement, verdict and tests | Create       |
| `docs/shooting-checklist.md` | Artist guide  | What to shoot                  | Create       |

## Initial state / preflight

| Command                  | Expected result              |
| ------------------------ | ---------------------------- |
| `bun run check`          | Passes before the first edit |
| `scripts/fetch-clips.sh` | Both takes pass checksums    |

## Done when

- The arc, locked pan and cut each give the correct verdict and action.
- Weak translation evidence is flagged and no output claims a metric solve.
- Overrides persist with the shot, and both real takes have reviewed contact sheets.
- `bun run check` and the cold review pass.
