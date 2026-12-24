# F014-meridian-graph

## Status

- Goal: generate the two-video Meridian graph from shot settings, with no manual wiring.
- Outcome: Shot settings produce a checked Meridian graph that opens in ComfyUI without rewiring
- Initial priority: P0
- Effort: Medium
- Risk: medium; swapped inputs still produce a plausible video of the wrong thing.
- Depends on: F002-resumable-shot. It needs no Blender stage.
- Planned at: `13a346ada10e922d56fd4a8c756e70be6147ec50`, 2026-12-24
- Linear: ETH-183
- Local path: `docs/feats/generate/F014-meridian-graph.md`

## Why this matters

The editor should never connect a node. A wrong wire must be caught before a paid job starts.

## Current state

`experiments/meridian/graph.json` is Viggle's unmodified API graph at
`9c57d46fbb3924cdac553a1005a8597b574b7225`. `graph_probe.py` beside it checks wiring statically.
`graphIssues` in `src/comfy/client.ts` compares a graph with ComfyUI's `/object_info`. ETH-192
records that it misses required inputs the graph never sets.

Facts read from Meridian at that revision:

- `bucket` in `recam/h3.py` picks the canvas nearest in log aspect ratio. Target sizes, with the
  matching condition size, are 672 x 1536 (416 x 960), 704 x 1408 (448 x 896), 768 x 1344 (480 x
  832), 864 x 1184 (544 x 736), 1024 x 1024 (640 x 640), and the same pairs turned sideways.
- `MeridianFrozenPrompt` in `comfyui/meridian_embed.py` takes `conditioning`, `latent` and
  `assets_dir`. It loads `fixed_embed_{frames}.pt` from that folder when it runs.
- Embeddings exist for 73, 90, 107, 124, 141, 158, 175 and 243 frames.

Checked on this orb on 2026-12-24: ComfyUI 0.50.0 on port 8188 offers both H3 nodes the graph uses.
`MeridianFrozenPrompt` is not installed.

## Approach

Fill the official graph from typed settings. Change only paths, size, length, seed and outputs. Add
a lossless PNG output for native frames. Compare every other value with the official file.

## Scope

- In: graph settings, canvas table, allowed lengths, checks, dry run file and tests.
- Out: submitting jobs (F015), upscaling (F017), `MeridianGeometry` and a second solve.
- Out: running the model. Never download weights, adapters or embeddings, and do not change the
  orb's ComfyUI install.

## Steps

1. **Choose size and length**. Port the canvas table, credit the source and refuse other lengths.
2. **Bind both videos**. Connect the plate to reference 0 and the guide to reference 1.
3. **Keep official settings**. Hold the `fl2va` base, adapter order, strengths and sampler fixed.
4. **Save native frames**. Write PNG frames before any movie compression.
5. **Check before queueing**. Refuse missing nodes, inputs, files, edges and unapproved nodes.
6. **Save the recipe**. Write the exact API graph and a readable list of inputs and outputs.

## Test plan

- Build a wide and a tall shot at 73 and 90 frames. Check sizes against the table above.
- Swap the references, use a `ref2va` base, remove an edge, add an unknown node, drop a required
  input and point to a missing embedding. Each must be refused with a message that names it.
- Commit a small copy of the needed `/object_info` entries. Take the frozen prompt entry from its
  source. When `COMFYUI_URL` is set, compare the other entries with the live server.
- Open the saved graph in the ComfyUI editor on this orb. Check that it accepts API format before
  writing a second workflow format. Report the frozen prompt node as missing, which is expected.

## Why this approach?

- Without this structure: each shot gets a hand-edited graph that nobody can compare.
- This buys: a graph that differs from the official one only where the shot requires it.

## Files You'll Touch

| Path                    | Role           | Contains                      | Edit or Read |
| ----------------------- | -------------- | ----------------------------- | ------------ |
| `src/comfy/`            | ComfyUI        | Graph, canvas table and tests | Edit         |
| `experiments/meridian/` | Official graph | Source graph and static probe | Read         |
| `src/shot/`             | Shot runner    | Shot settings                 | Read         |
| `README.md`             | Guide          | Graph settings and dry run    | Edit         |

## Initial state / preflight

| Command         | Expected result              |
| --------------- | ---------------------------- |
| `bun run check` | Passes before the first edit |

## Done when

- Two lengths and two aspect ratios produce graphs with the sizes in the table.
- Every listed mistake is refused before anything is queued.
- A comparison with the official graph shows only the allowed changes and the PNG output.
- The saved graph opens in ComfyUI with all its connections.
- `bun run check` and the cold review pass.
