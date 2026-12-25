# Run control

The runner remembers what is done, asks before it renders an unapproved move, and stops cleanly.

## Sub-features

- `plan` and `status` report each stage without running it.
- `approval` blocks a guide whose settings changed after review.
- `cancel` and `resume` stop a run and finish it later.

## How to get to it (user POV)

- `bun run shot plan <shot-dir> <stage>` and `bun run shot status <shot-dir>`
- `bun run shot cancel <shot-dir>` from another terminal
- `bun run shot resume <shot-dir>`

## Driving it with bun run shot

Preconditions: `$OUT/shot` is verified up to `pair`.

- **Status.** Run `bun run shot status "$OUT/shot"`. Stages from `prepare` to `pair` say `verified`.
- **Approval.** Copy `shot.json`, set `guide.percentage` to 25, then run `bun run shot run
  "$OUT/shot" guide`. It exits 1 with `Stale scene approval`, and `plan` shows only `guide` and
  `pair` as `stale`. Restore the copy, and `plan` shows both as `verified` again.
- **Cancel.** Make a second shot directory with `take.mp4` and a 73-frame `conform` trim. Start
  `prepare`, and run `cancel` from another terminal within 4 seconds. The run exits 1 with
  `Run cancelled`, and `status` shows `prepare` as `pending`.
- **Resume.** Run `bun run shot resume` on that directory. `prepare` becomes `verified`.
- **Errors.** `cancel` with nothing running says `No active run to cancel`. A misspelt stage says
  `Unknown stage`. Both exit 1.

## Gotchas

- Bun prints the command line on stderr. Read JSON from stdout only.
- A cancelled run leaves a `tmp-*` folder in `.shot/`. The runner ignores it.
