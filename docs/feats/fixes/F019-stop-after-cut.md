# F019-stop-after-cut

## Status

- Goal: stop the shot runner from solving a clip that contains a cut.
- Outcome: A detected cut blocks the solve until the artist picks a new trim
- Initial priority: P1
- Effort: small
- Depends on: F018-edit-master, so that it runs after every ticket already waiting.
- Planned at: `e3225b9ca1ccc9bf9867aa672101090a9dea0e80`, 2026-12-24
- Linear: ETH-196, found after ETH-172 landed
- Local path: `docs/feats/fixes/F019-stop-after-cut.md`

## Why this matters

Every later stage assumes one continuous take. A cut gives a wrong solve that looks finished.

## Current state

Reproduced on `main` at `e3225b9`: `assess` returned `new-trim-required`, then `run solve` ran
`prepare` and `solve` and exited 0. No stage in `src/shot/cli.ts` reads the verdict. Later tickets
change that file, so read it again first.

## Scope

In: the runner's check and its tests. Out: detecting more kinds of cut (F020).

Edit `src/shot/`.

## Steps

1. **Reproduce the run**. Assess a clip with a cut, then run `solve`, as a failing test.
2. **Block on the verdict**. Refuse `prepare` and every later stage while a current assessment
   reports a cut.
3. **Say what to do**. Name the frames of the cut and ask for a new trim. An override cannot waive
   it.
4. **Keep other runs working**. A new source clears the block. A shot that was never assessed runs
   as before.

## Done when

- `run solve` exits with an error after a detected cut, and no later stage runs.
- A clean clip and an unassessed clip still run.
- `bun run check` and the cold review pass.
