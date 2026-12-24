# F009-cloud-nodes

## Status

- Goal: let the artist scrub, clean and preview the cloud with generated Geometry Nodes.
- Outcome: The cloud scrubs in any order with no performer trails and renders after reopening
- Initial priority: P0
- Effort: Medium
- Risk: medium; stale frames look like ghosts of the performer.
- Depends on: F008-blender-scene.
- Planned at: `13a346ada10e922d56fd4a8c756e70be6147ec50`, 2026-12-24
- Linear: ETH-178
- Local path: `docs/feats/scene/F009-cloud-nodes.md`

## Why this matters

An artist who scrubs backwards must see the same frame as before. Trails make the scene unusable.

## Current state

Read the merged F008 code first. The scene holds points but has no nodes to display them.

Measured on this orb on 2026-12-24 with Baku 0.7.5 and Blender 5.3:

- Mesh to Points, Set Material and an emission shader reading a colour attribute rendered correctly.
- A headless render uses Cycles on the CPU, even when the scene asks for EEVEE.
- 1.5 million points took 5.0 seconds a frame at 832 x 480 with 8 samples and 0.9 GB of memory.

## Approach

Generate one node group with a few named inputs: frame, radius, density and edge filter. Reuse it
when the scene is rebuilt. The modifier's inputs are the controls. Add no custom panel or add-on.

## Scope

- In: frame selection, point radius, emissive colour, edge filter, preview and full density, tests.
- Out: mirrors (F010), new cameras (F011) and final render settings (F012).

## Steps

1. **Select the source frame**. Drive subject points from the scene frame. Show the set throughout.
2. **Show true colour**. Read the stored colour through an emission shader with no lighting.
3. **Control point size**. Expose the radius as a modifier input.
4. **Filter stray edges**. Hide them with a setting and keep the raw points unchanged.
5. **Offer two densities**. Use a bounded preview for scrubbing and full density for rendering.
6. **Rebuild without duplicates**. Update the existing group and materials on a second build.

## Test plan

- Put a marker of a different colour in each subject frame. Visit frames 1, 73, 37 and 1. Read the
  evaluated points each time and find exactly one marker with the right colour.
- Save, reopen in a new Blender session and render. Compare with the frame rendered before saving.
- Check that preview and full density place the same landmarks at the same pixels.
- Remove the frame selection and prove that the trail test fails.
- Build twice and count node groups, materials and objects.

## Why this approach?

- Without this structure: every scene collects its own hand-made copies of the nodes.
- This buys: one group that mirrors and render passes can build on.

## Files You'll Touch

| Path         | Role         | Contains                       | Edit or Read |
| ------------ | ------------ | ------------------------------ | ------------ |
| `src/scene/` | Scene        | Node group, material and tests | Edit         |
| `src/baku/`  | Blender link | Session and safety contract    | Read         |
| `README.md`  | Guide        | Modifier inputs and memory use | Edit         |

## Initial state / preflight

| Command                  | Expected result              |
| ------------------------ | ---------------------------- |
| `bun run check`          | Passes before the first edit |
| `scripts/fetch-clips.sh` | Take A passes its checksum   |

## Done when

- Frames visited forwards, backwards and out of order show the right points, with no trails.
- A reopened scene renders the same frame headlessly.
- Preview and full density agree on placement.
- Peak memory for take A's 73-frame cloud, with made-up depth, is in the README.
- `bun run check` and the cold review pass.
