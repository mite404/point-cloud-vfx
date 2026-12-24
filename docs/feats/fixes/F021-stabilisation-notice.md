# F021-stabilisation-notice

## Status

- Goal: tell the artist that digital stabilisation was not assessed.
- Outcome: The capture report says plainly that digital stabilisation was not assessed
- Initial priority: P1
- Effort: small
- Depends on: F018-edit-master, so that it runs after every ticket already waiting.
- Planned at: `e3225b9ca1ccc9bf9867aa672101090a9dea0e80`, 2026-12-24
- Linear: ETH-199, found after ETH-172 landed
- Local path: `docs/feats/fixes/F021-stabilisation-notice.md`

## Why this matters

Stabilised footage can break the camera solve. Silence reads as a pass.

## Current state

**Not reproduced.** Reviewers reported it. The word appears only in the zoom finding's action text
in `src/capture/assess.py`. The PRD says to flag stabilisation. If the problem does not occur,
change no code. Report the ticket as blocked, with the evidence.

## Scope

In: the report and its tests. Out: detecting stabilisation.

Edit `src/capture/`.

## Steps

1. **Reproduce the silence**. Assess a stabilised clip and read the whole report as an artist would.
2. **State the gap**. Add one plain statement that stabilisation was not assessed, and what to
   check.
3. **Avoid false claims**. Do not report stabilisation as clear or detected.

## Done when

- The report states that stabilisation was not assessed, whatever the other findings say.
- No existing verdict changes.
- `bun run check` and the cold review pass.
