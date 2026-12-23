# F002-resumable-shot

## Status

- Goal: run named stages of one shot, stop anywhere and resume without touching the source.
- Outcome: One shot can be planned, run, inspected, cancelled and resumed safely
- Initial priority: P0
- Effort: Large
- Risk: high; this owns file safety, resume and spend approval for every later stage.
- Depends on: F001-readiness-preflight.
- Planned at: `d3e8ccc93e9c91160bd584788aa0cd52ab83afae`, 2026-12-23
- Linear: ETH-171
- Local path: `docs/feats/setup/F002-resumable-shot.md`

## Why this matters

Generation will cost money and artists will edit scenes by hand. A lost job, an overwritten scene
or a repeated paid submission is the worst failure this tool can have.

## Current state

Read the merged F001 code first. No shot record exists. `shots/` is Git-ignored and holds the test
takes from `scripts/fetch-clips.sh`. The [PRD](../../point-cloud-prd.md) section "Who controls the
shot" lists what each run records and what each kind of change invalidates.

## Approach

Add `bun run shot` with plan, run, status, cancel and resume. Keep one validated manifest per shot
directory. Declare stages and their inputs in one table, and derive staleness by comparing input
hashes with the last verified run. Do not write invalidation rules for each change by hand.

## Scope

- In: manifest schema, stage table, runner, command, approval check, tests, README usage.
- Out: real reconstruction, rendering and generation. Use small local stages to prove the runner.
- Out: a database, a server, a plugin system or a new editor interface.

## Steps

1. **Record one shot manifest**. Parse it with Zod. Hash the source and keep it read-only.
2. **Publish outputs atomically**. Write to a temporary directory, validate, then rename. A crash
   leaves the previous verified output in place.
3. **Resume from verified input**. Kill a real process mid-stage, then resume without repeating
   verified stages.
4. **Derive stale stages**. A grade change reuses inference. A camera edit keeps the solve and
   makes the guide and everything after it stale.
5. **Refuse unsafe requests**. Reject path escapes, symlinks that leave the shot, unknown stage
   names and any script supplied by a manifest.
6. **Bind spend approval**. Tie approval to the job's input hash and a ceiling. Count retries
   against it. Refuse stale or exceeded approval before dispatch, and pause on unknown status.

## Test plan

- Drive the command as a subprocess against temporary shot directories and real files.
- Interrupt with SIGKILL, not with a mocked error.
- Race two 8 dollar jobs against a 10 dollar approval with a fake provider. At most one dispatches.
- Edit an artist-owned file between runs and prove that it survives.

## Why this approach?

- Without this structure: every stage invents its own cache rule, and one missed rule ships a stale
  guide or pays twice.
- This buys: one table owns dependencies, and one function guards every paid dispatch.

## Files You'll Touch

| Path                        | Role             | Contains                     | Edit or Read |
| --------------------------- | ---------------- | ---------------------------- | ------------ |
| `src/shot/`                 | Shot runner      | Manifest, stages and tests   | Create       |
| `src/preflight/`            | Readiness        | Facts a stage may require    | Read         |
| `package.json`, `README.md` | Entry and guide  | Script and usage             | Edit         |

## Initial state / preflight

| Command              | Expected result                       |
| -------------------- | ------------------------------------- |
| `git status --short` | Clean worktree                        |
| `bun run check`      | Passes before the first edit          |

## Done when

- An interrupted stage resumes from its last verified input.
- Path escapes, outside symlinks and arbitrary scripts are refused with no file changed.
- The grade and camera invalidation cases hold, and the source hash never changes.
- Stale or exceeded approval is refused before dispatch, including on retry.
- `bun run check` and the cold review pass.
