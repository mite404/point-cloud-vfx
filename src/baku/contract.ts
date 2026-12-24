import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { Host, Runtime } from "psychoscript";
import { z } from "zod";
import snapshot from "./snapshot.json" with { type: "json" };

/** Sends one validated operation to Baku and resolves with its raw reply. */
export type BakuCall = (tool: string, input: unknown) => Promise<unknown>;

export interface BakuPolicy {
  /** Transport to a running Baku session. */
  call: BakuCall;
  /** Camera object recovered from the plate. Scripts can read it, never write it. */
  solvedCamera: string;
  /** Existing directory that receives previews. Scripts choose only a new file name in it. */
  outputDir: string;
  /** Renders one script may start, including failed ones. */
  maxRenders: number;
}

type ToolName = keyof typeof snapshot.tools;

// Long edge of Meridian's wide target canvas, 1344 x 768.
const MAX_PREVIEW_EDGE = 1344;
const CAMERA_FIELDS = [
  "lens",
  "sensor_width",
  "sensor_height",
  "sensor_fit",
  "shift_x",
  "shift_y",
  "clip_start",
  "clip_end",
];

/** Baku VM helper for making an editable camera with independent object, data and actions. */
export const duplicateCamera = `
function duplicateCamera(from, to) {
const source = D.objects.get(from);
if (source?.type !== "CAMERA") throw new Error("No camera named " + from);
if (D.objects.get(to)) throw new Error(to + " already exists");
const copy = source.copy();
copy.name = to;
copy.data = source.data.copy();
// ID copies still share actions, so an edit to the copy's curves would reach the solve.
for (const id of [copy, copy.data]) {
  const action = id.animation_data?.action;
  if (action) id.animation_data.action = action.copy();
}
C.scene.collection.objects.link(copy);
copy.lock_location = copy.lock_rotation = copy.lock_scale = [false, false, false];
return copy;
}
`;
const DUPLICATE_CAMERA = `${duplicateCamera}\nreturn {camera: duplicateCamera(params.from, params.to).name};`;
const SET_CAMERA = `
const target = D.objects.get(params.camera), solved = D.objects.get(params.solved);
if (target?.type !== "CAMERA") throw new Error("No camera named " + params.camera);
if (solved?.type !== "CAMERA") throw new Error("Solved camera " + params.solved + " is missing");
const actions = (ob) => [ob, ob.data].map((id) => id.animation_data?.action?.name).filter(Boolean);
if (target.data.name === solved.data.name || actions(target).some((a) => actions(solved).includes(a)))
  throw new Error(params.camera + " shares data with the solved camera; duplicate it first");
const animation = target.data.animation_data;
for (const [field, value] of Object.entries(params.values)) {
  // A leftover curve would restore the old value at the next frame change.
  for (const layer of animation?.action?.layers ?? [])
    for (const strip of layer.strips)
      for (const bag of strip.channelbags)
        if (bag.slot_handle === animation.action_slot_handle)
          for (const curve of Array.from(bag.fcurves))
            if (curve.data_path === field) bag.fcurves.remove(curve);
  target.data[field] = value;
}
C.scene.frame_set(C.scene.frame_current);
return Object.fromEntries(Object.keys(params.values).map((field) => [field, target.data[field]]));
`;

const objectName = z.string().min(1).max(63);
const scriptReply = z.object({ result: z.unknown() });

// The JSON import infers literal shapes; fromJSONSchema checks the real structure when it loads.
function fromBaku(schema: unknown) {
  return z.fromJSONSchema(schema as z.core.JSONSchema.JSONSchema);
}

// Baku's own input schemas allow unknown keys, so a typo would be ignored. → strict ZodObject
function inputSchema(tool: ToolName) {
  const schema = fromBaku(snapshot.tools[tool].input);
  if (!(schema instanceof z.ZodObject)) throw new Error(`${tool} input is not an object`);
  return schema.strict();
}

function outputSchema(tool: ToolName) {
  return fromBaku(snapshot.tools[tool].output);
}

function rnaSchema(field: string): z.ZodType<string | number> {
  const property = snapshot.camera.find(({ name }) => name === field);
  if (!property || property.readonly) throw new Error(`Camera.${field} is not writable`);
  if (property.type === "ENUM" && property.enum) return z.enum(property.enum);
  if (property.type === "FLOAT" && property.hard_min !== undefined)
    return z.number().min(property.hard_min).max(property.hard_max!);
  throw new Error(`Camera.${field} has unsupported type ${property.type}`);
}

const cameraValues = z
  .strictObject(Object.fromEntries(CAMERA_FIELDS.map((f) => [f, rnaSchema(f).optional()])))
  .refine((values) => Object.keys(values).length > 0, "Give at least one camera value");
const setInput = z.strictObject({ camera: objectName, values: cameraValues });
const previewEdge = z.int().min(4).max(MAX_PREVIEW_EDGE);
const renderInput = z.strictObject({
  camera: objectName,
  frame: z.int().min(1),
  name: z.string().regex(/^\w[\w.-]*\.png$/, "Use a .png file name without directories"),
  width: previewEdge,
  height: previewEdge,
  samples: z.int().min(1).max(64).default(16),
  engine: z.enum(snapshot.tools.render_frame.input.properties.engine.enum).optional(),
});
const duplicateInput = z.strictObject({ from: objectName, to: objectName });

function parse<T>(schema: z.ZodType<T>, value: unknown, kind = "InvalidInput"): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw Host.fail(kind, z.prettifyError(parsed.error));
  return parsed.data;
}

function operation<T>(schema: z.ZodType<T>, run: (input: T) => Promise<unknown>) {
  return Host.fn(async ([input]) => run(parse(schema, input ?? {})), { type: "async" });
}

async function exists(path: string) {
  // lstat also sees a dangling symlink, which a write would follow out of the directory.
  return lstat(path).then(
    () => true,
    () => false,
  );
}

// Blender stores floats in 32 bits, so 35.1 reads back as 35.09999.
function held(requested: unknown, actual: unknown) {
  return typeof requested === "number"
    ? Math.fround(requested) === Math.fround(Number(actual))
    : requested === actual;
}

/** Runs an untrusted Psychoscript program against the approved Baku operations. */
export async function runBakuScript(code: string, policy: BakuPolicy) {
  const { call, solvedCamera, outputDir, maxRenders } = policy;
  const claimed = new Set<string>();
  const send = (tool: string, input: unknown) =>
    call(tool, input).catch((error: unknown) => {
      throw Host.fail("BakuError", error instanceof Error ? error.message : String(error));
    });
  const program = async (source: string, params: object) =>
    parse(scriptReply, await send("script_run", { code: source, params }), "BakuError").result;
  const ask = async (tool: ToolName, input: unknown) =>
    parse(outputSchema(tool), await send(tool, input), "BakuError");
  const query = (tool: ToolName) => operation(inputSchema(tool), (input) => ask(tool, input));

  // Claims happen before the first await, so parallel calls cannot share a name or budget slot.
  function claim(name: string) {
    if (claimed.has(name)) throw Host.fail("PermissionDenied", `${name} already exists`);
    if (claimed.size >= maxRenders)
      throw Host.fail("PermissionDenied", `This script used its render budget of ${maxRenders}`);
    claimed.add(name);
  }

  const runtime = Runtime.make({
    globals: () => ({
      camera: {
        project: query("camera_project"),
        duplicate: operation(duplicateInput, (input) => program(DUPLICATE_CAMERA, input)),
        set: operation(setInput, async ({ camera, values }) => {
          if (camera === solvedCamera)
            throw Host.fail(
              "PermissionDenied",
              `${camera} is the solved camera; duplicate it first`,
            );
          const reply = await program(SET_CAMERA, { camera, values, solved: solvedCamera });
          const actual = parse(z.record(z.string(), z.unknown()), reply, "BakuError");
          for (const [field, value] of Object.entries(values))
            if (!held(value, actual[field]))
              throw Host.fail(
                "BakuError",
                `${camera}.${field} is ${String(actual[field])}, not ${String(value)}`,
              );
          return actual;
        }),
      },
      render: {
        frame: operation(renderInput, async ({ name, ...input }) => {
          claim(name);
          const path = join(outputDir, name);
          if (await exists(path)) throw Host.fail("PermissionDenied", `${name} already exists`);
          return ask("render_frame", { ...input, path, percentage: 100, attach: "none" });
        }),
      },
      scene: { inspect: query("scene_inspect"), object: query("scene_object_inspect") },
    }),
  });
  return runtime.execute(code);
}
