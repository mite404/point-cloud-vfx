# F022-preflight-isolation

## Status

- Goal: stop one blocked preflight stage from blocking another.
- Outcome: Finishing can be reported ready while generation is blocked in the default preflight
- Initial priority: P1
- Effort: small
- Depends on: F018-edit-master, so that it runs after every ticket already waiting.
- Planned at: `e3225b9ca1ccc9bf9867aa672101090a9dea0e80`, 2026-12-24
- Linear: ETH-200, found after ETH-170 landed
- Local path: `docs/feats/fixes/F022-preflight-isolation.md`

## Why this matters

Finishing work should go ahead while generation waits for a licence or a GPU.

## Current state

**Not reproduced.** Read from the code: `canProbe` in `scripts/preflight.ts` needs every check in
every stage to be ready before the shared image roundtrip runs. A default run therefore reports
finishing as blocked too. `--stage=finishing` avoids it. If the problem does not occur, change no
code. Report the ticket as blocked, with the evidence.

## Scope

In: when the roundtrip runs, and its tests. Out: new checks and changes to approvals.

Edit `scripts/preflight.ts`, `src/preflight/`.

## Steps

1. **Reproduce the block**. Use a local test server where finishing is ready and generation is not.
2. **Judge each stage alone**. Run the roundtrip when any stage that uses it is otherwise ready.
3. **Protect blocked stages**. Give a blocked stage no ready result from it, and send nothing when
   none is eligible.

## Done when

- Finishing is ready and generation is blocked in the same default report.
- With no eligible stage, there is no upload, queued prompt or download.
- `bun run check` and the cold review pass.
