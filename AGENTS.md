# Agent instructions

- Load the `poteto-mode` skill before starting a task. Skip it for casual questions or when the
  user opts out.
- Run `.agents/setup` once. The pre-commit hook checks format, lint, types and dead code.
- Give each commit one full test run, in CI. Before pushing, run only the tests that cover your
  change and those that need ComfyUI, which CI skips. CI does not repeat on `main` for a commit that
  already passed on its pull request. Run `bun run check` only when CI is unavailable.
- Use Bun as runtime and package manager, and uv for Python. Versions are pinned in `.bun-version`,
  `.node-version` and `.python-version`.
- Start each behaviour with a failing test. Prefer the live Baku tests over fakes for anything
  Blender does.
- Before landing a change to a shot stage, follow the `verify-shot` skill and show its stills.
- Tickets are ETH-170 to ETH-191 in the Linear project point-cloud-vfx. The
  [PRD](docs/point-cloud-prd.md) sets their order.
- The software factory implements tickets. Its settings are in `factory/config/`, its queue in
  `.factory-tickets.json` and its ticket files in `docs/feats/`. It runs one worker, then a cold
  review.
- Fit footage to Meridian's canvas by padding, never trimming, and cut the bars off before
  upscaling. Why: no default canvas is exactly 16:9, and the model never generates trimmed edges, so
  delivery could not restore them.
- Ship by committing to `main` and pushing. No pull request is needed.
- Log each major architectural decision in [docs/ADR.md](docs/ADR.md) as part of the change that
  makes it. An entry is a heading and four lines: decision, why, consequence and status. When a
  decision is replaced, mark the old entry superseded. Keep one log until it is hard to navigate.
- Never download model weights, upload footage or start paid compute without the owner's approval.

## GitHub follow-ups in Amp

- After every push, subscribe the working Amp thread to CI results for the exact pushed commit
  and branch using `create_github_subscription` with `filter_kind: ci` and `automatic: true`.
- Before handing back work, verify matching subscriptions exist and are active. Reuse equivalent
  active subscriptions; do not treat a paused subscription as active. If subscription tools or
  access are unavailable, report that CI feedback will not return automatically.
- On CI failure, inspect the failed checks and logs, fix failures caused by your changes, and
  subscribe to the new commit after pushing an authorized fix. A subscription grants no new
  permission to push, merge, deploy, or change unrelated code.
