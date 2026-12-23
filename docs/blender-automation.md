# Blender automation notes

Generate Zod schemas from Blender’s RNA metadata for the operations we choose to expose. Let agents
combine those operations in Psychoscript. Keep permissions and spending controls in the host.

For the [MIRROR tutorial](claude-point-cloud-mirror.md), an agent should be able to try five lenses
on a duplicate camera without changing the original solve. RNA can tell us whether Blender permits
a property change. Only the host knows whether the agent should make it. The camera
and preview operations are implemented in [the contract](../src/baku/contract.ts) and tested against
Blender 5.3. The rest of this note is a proposed design.

## One tool contract serves direct calls and scripts

Use a single registry for individual MCP calls and [Psychoscript] host functions. Psychoscript runs
JavaScript with only the capabilities the host supplies. A script can loop through lenses, suspend
while waiting and return a contact sheet. It still runs five renders. Validate and authorize each
operation, including calls after resuming. Validating the outer script string alone is insufficient.

Psychoscript does not require Zod. Use [Zod] to share runtime input and output validation, inferred
TypeScript types and [JSON Schema] for tool discovery. Reuse existing validators where they already
enforce the contract. Keep rules that JSON Schema cannot express in the host.

## Generate repetitive checks from Blender

1. Inspect `bpy.types.Camera.bl_rna.properties` in the target build. Read [RNA property metadata]
   for names, types, array lengths, enums, hard bounds, units and writability.
2. Generate strict Zod objects for approved fields. Map `Camera.lens` to a finite number in mm
   with its hard bounds. Omit read-only fields from writes. Reject unknown keys. Leave unsupported
   references, collections and operators unavailable until reviewed.
3. Infer types and export schemas for on-demand search and description. Regenerate and review
   changes after Blender or add-on upgrades. New fields get no automatic write permission.
4. Resolve the live target, check policy, apply only parsed values and verify the result. Return
   the actual value or a field-specific error. Keep credentials and raw Python outside the sandbox.

For example, `lens: "35mm"` fails validation. `lens: 35` can pass validation but still be denied
on the solved camera. The same value can succeed on an independent working camera. A creative
limit such as 12 to 200 mm would be a project choice, separate from Blender’s native range.

## Five safeguards apply to every execution path

- Prevent modification of the original solved camera. Duplicate the object, camera data and
  animation before experimenting. Shared data can change both cameras.
- Prevent overwriting source footage. Mount originals read-only and write new, versioned outputs.
- Restrict output paths to the current project. Reject absolute paths, parent traversal and
  symlink escapes from the approved output folder.
- Limit preview rendering resolution. Check effective pixel dimensions after scaling. Cap frame
  count and total work across loops.
- Require approval before consuming paid GPU resources. Bind approval to the job, GPU and spend
  ceiling. Enforce it at dispatch and stop at the approved limit, including retries.

## Generate Tear inputs from Zod and write behavioural invariants separately

**Verified in isolation:** A Zod 4 input schema for an example integer lens range of 12 to 200 mm
produced bounds for [Tear] 0.4.0’s `gen.int` inside `gen.record`. The run used 100 random cases
plus both endpoints and observed 67 distinct values. This checked generator compatibility only.
The general adapter, invalid cases and Blender checks below are proposed.

Keep each tool’s input and output schemas, handler and behavioural invariants together. Run the
same cases through direct MCP calls and Psychoscript against a disposable project.

1. Generate valid inputs from `z.toJSONSchema(schema, { io: "input" })`. Map supported ranges,
   enums, records, arrays and optional fields to generators. Include exact boundaries. Supply
   explicit generators for custom refinements, transforms and relationships the export loses.
2. Generate invalid inputs by breaking one rule at a time. For the integer example, try 11, 201,
   35.5, `"35"`, `null`, a missing lens and an extra key. Also vary enum choices, nested shapes
   and array lengths. Check that rejection leaves the scene, files and job queue unchanged.
3. Check accepted calls against the output schema and independently inspect Blender. A duplicate
   must have a distinct identity. Reading back its new lens must show the requested value while
   the original lens and animation stay unchanged. A shared schema can hide a shared mistake.

Use [Tear model tests] to choose live camera IDs and vary duplicate, snapshot, edit, delete and
restore sequences. After each step, check the solve, source file hashes, resolved output paths
and effective preview dimensions. Race two $8 jobs against a $10 approval using a fake GPU
provider. At most one may dispatch, and retries must never charge twice. Keep the shortest failing
sequence and replay token. Replay depends on controlling the relevant timing and external services.

## Test Baku before building a custom bridge

[Baku] documents schema discovery, Psychoscript scene edits, snapshots and rollback. Its [workers]
support 8-bit PNG sequences with restrictions on external assets. Keep trusted Python for camera
solving, reconstruction and native Blender operations Baku cannot cover. Blood is not required.

Check whether every mutation, including direct assignment, can enforce policy. Otherwise isolate
Baku on a working copy without originals or paid credentials. Test the lens sweep through both
entry points. Verify unchanged originals, rejected invalid edits, capped previews and no unapproved
dispatch. Then test animated point clouds, Geometry Nodes, camera matrices and intrinsics,
animation curves, shaders, external caches and render settings.

[Psychoscript]: https://github.com/anomalyco/psychoscript
[Zod]: https://zod.dev/
[JSON Schema]: https://zod.dev/json-schema
[RNA property metadata]: https://docs.blender.org/api/current/bpy.types.Property.html
[Baku]: https://github.com/anomalyco/baku
[workers]: https://github.com/anomalyco/baku/blob/main/crates/ba-farm/README.md
[Tear]: https://github.com/anomalyco/tear/blob/dev/pbt/typescript/README.md
[Tear model tests]: https://github.com/anomalyco/tear/tree/dev/web/book/src/content/docs/mbt
