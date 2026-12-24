# F020-moving-shot-cuts

## Status

- Goal: recognise a hard cut between two moving shots.
- Outcome: A hard cut between two panning shots is reported as a cut, and a fast pan is not
- Initial priority: P1
- Effort: medium
- Depends on: F018-edit-master, so that it runs after every ticket already waiting.
- Planned at: `e3225b9ca1ccc9bf9867aa672101090a9dea0e80`, 2026-12-24
- Linear: ETH-197, found after ETH-172 landed
- Local path: `docs/feats/fixes/F020-moving-shot-cuts.md`

## Why this matters

Most footage moves. Today a cut is found only when the picture is almost still on both sides.

## Current state

Reproduced on `main` at `e3225b9`: two unrelated textured walls, each panning 6 pixels per frame at
480 x 320 and joined at frame 23, gave `unknown` with verdict `review`. The same clip without the
pan gave a cut. The likely cause is `discontinuity` in `src/capture/assess.py`, which returns `cut`
only when both neighbouring frame pairs move 1 pixel or less.

## Scope

In: hard cuts between tracked shots. Out: dissolves, fades and wipes.

Edit `src/capture/`.

## Steps

1. **Reproduce the miss**. Build the two panning walls as a failing test.
2. **Separate cuts from pans**. Use the loss of matching detail across the join, not the amount of
   motion.
3. **Keep uncertain cases unknown**. Report `unknown` when either side cannot be tracked.
4. **Check the real takes**. Run takes A and B locally. Neither contains a cut.

## Done when

- The two panning walls are reported as a cut at the right frame.
- One continuous fast pan over the same texture is not reported as a cut.
- Takes A and B still report no cut.
- `bun run check` and the cold review pass.
