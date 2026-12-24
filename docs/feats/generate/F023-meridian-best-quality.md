# F023-meridian-best-quality

## Status

- Goal: build a 49-step best-quality Meridian graph to compare with the 3-step turbo graph.
- Outcome: One shot setting switches the Meridian graph between turbo and a 49-step best pass
- Initial priority: P1
- Effort: Small
- Risk: medium; a wrong shift or adapter still produces a plausible video.
- Depends on: F014-meridian-graph and F015-comfy-jobs.
- Planned at: `325eb821`, 2026-12-24
- Linear: ETH-211
- Local path: `docs/feats/generate/F023-meridian-best-quality.md`

## Why this matters

The owner wants the best quality H3 can give. Stage 6 of the PRD compares it with turbo on the
first approved real run. The editor must not wire that second graph by hand.

## Current state

Read the merged F014 and F015 code first. `src/comfy/meridian.ts` builds only the turbo graph from
`experiments/meridian/graph.json`.

Facts read from Meridian at `9c57d46fbb3924cdac553a1005a8597b574b7225`:

- The teacher runs alone, without the turbo adapter.
- ComfyUI needs `steps` 49, which is `--steps 50` in Meridian's own command.
- `recam/h3.py` uses `--flow-shift` for video only and keeps the audio shift at 3. So
  `MiniMaxH3SigmaShift` takes `shift_video` 12 and `shift_audio` 3.
- Sampler `euler`, scheduler `simple`, CFG 1 and teacher strength 1 stay the same.

## Approach

Add `meridian.quality`, either `turbo` or `best`, with `turbo` as the default. Derive the best
graph from the same official graph. Do not commit a second hand-edited graph file.

## Scope

- In: the setting, the best graph, its checks, its recipe, output names and tests.
- Out: running either pass, comparing pictures, and changes to VRAM thresholds or preflight.
- Out: downloading weights or adapters.

## Steps

1. **Add the setting**. Accept `turbo` or `best` and refuse other values.
2. **Build the best graph**. Remove the turbo adapter, feed the shift from the teacher, and set
   video shift 12, audio shift 3 and 49 steps. Fix node titles that would still say turbo.
3. **Keep turbo unchanged**. A shot without the setting builds the same graph as before.
4. **Keep results apart**. A best pass writes under its own output names.
5. **Record the pass**. Name the quality, steps and adapters in the recipe.

## Test plan

- Build both graphs from one shot. Only the adapter, shift, steps, titles and output names differ.
- Omit the setting and compare with the turbo graph.
- Offer a best graph that keeps the turbo adapter, then one with 3 steps. Both must be refused.
- Change the setting on an approved shot. The old approval must no longer apply.

## Why this approach?

- Without this structure: someone rewires the graph for the comparison, and nobody can repeat it.
- This buys: two graphs that differ only where the quality choice requires it.

## Files You'll Touch

| Path                    | Role           | Contains               | Edit or Read |
| ----------------------- | -------------- | ---------------------- | ------------ |
| `src/shot/`             | Shot runner    | The quality setting    | Edit         |
| `src/comfy/`            | ComfyUI        | Graph, recipe, tests   | Edit         |
| `experiments/meridian/` | Official graph | Source graph           | Read         |
| `README.md`             | Guide          | The setting and passes | Edit         |

## Initial state / preflight

| Command         | Expected result              |
| --------------- | ---------------------------- |
| `bun run check` | Passes before the first edit |

## Done when

- `best` builds the teacher-only graph at 49 steps and `turbo` builds today's graph.
- The recipe names the pass, and the two passes never share output names.
- Changing the setting requires a new spend approval.
- `bun run check` and the cold review pass.
