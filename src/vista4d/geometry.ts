import { join } from "node:path";
import { z } from "zod";
import { reviewedScriptSettings, withReviewedScene } from "../scene/coverage.ts";

const capture = `
const { Matrix } = await import('mathutils');
const s = C.scene;
const objects = s.objects.values().filter(o =>
  o.type !== 'CAMERA' && (o.type !== 'EMPTY' || o.name === 'Mirror Plane' || o.instance_type !== 'NONE')
).sort((a, b) => a.name.localeCompare(b.name));
const file = 'vista4d-geometry.bin';
const fields = ['operation', 'data_type', 'input_type', 'domain', 'transform_space', 'mode',
  'component', 'clamp', 'use_clamp', 'mute', 'is_active_output'];
const value = v => v == null || typeof v !== 'object' ? v : v.name ?? [...v];
const socket = v => [v.identifier, v.bl_idname, v.enabled, value(v.default_value)];
const tree = g => [g.name,
  g.nodes.values().map(n => [n.name, n.bl_idname, n.node_tree?.name,
    fields.map(key => n[key]), n.inputs.values().map(socket), n.outputs.values().map(socket),
    n.enum_items?.values().map(item => item.name),
    n.format_items?.values().map(item => [item.name, item.socket_type])]),
  g.links.values().map(l => [l.from_node.name, l.from_socket.identifier,
    l.to_node.name, l.to_socket.identifier, l.is_muted])];
const groups = D.node_groups.values().filter(g => g.bl_idname === 'GeometryNodeTree');
if (groups.some(g => g.animation_data)) throw new Error('Vista4D does not support animated geometry nodes');
const meshes = D.meshes.values();
const chunks = [];
function bytes(data, property, width) {
  const values = new Float32Array(data.length * width);
  data.foreach_get(property, values);
  chunks.push(new Uint8Array(values.buffer));
}
const meshState = meshes.map(m => {
  if (m.shape_keys || m.animation_data) throw new Error('Vista4D does not support animated geometry data');
  const attrs = m.attributes.values().filter(a => !a.name.startsWith('.select'));
  for (const a of attrs) {
    if (['FLOAT_COLOR', 'BYTE_COLOR'].includes(a.data_type)) bytes(a.data, 'color', 4);
    else if (a.data_type === 'FLOAT_VECTOR') bytes(a.data, 'vector', 3);
    else if (['INT', 'FLOAT', 'BOOLEAN'].includes(a.data_type)) bytes(a.data, 'value', 1);
    else throw new Error('Unsupported Vista4D geometry attribute: ' + a.name);
  }
  return [m.name, m.vertices.length, m.edges.length, m.polygons.length,
    attrs.map(a => [a.name, a.domain, a.data_type, a.data.length])];
});
const modifierState = mod => {
  const group = mod.node_group;
  const inputs = group?.interface.items_tree.values().filter(i => i.in_out === 'INPUT') ?? [];
  return [mod.name, mod.type, mod.show_render, group?.name,
    inputs.map(i => [i.name, i.identifier, value(mod.properties.inputs[i.identifier]?.value)])];
};
const frames = Array.from({length: params.count}, (_, i) => {
  s.frame_set(i + 1);
  const deps = C.evaluated_depsgraph_get();
  return objects.map(o => {
    const ob = o.evaluated_get(deps), matrix = Matrix(ob.matrix_world);
    return [o.name, o.type, o.data?.name, ob.hide_render, ob.visible_camera, ob.is_holdout,
      o.instance_collection?.name,
      Array.from({length: 4}, (_, row) => [...matrix[row]]), ob.modifiers.values().map(modifierState)];
  });
});
const names = new Set(objects.map(o => o.name));
const tracked = c => c.all_objects.values().some(o => names.has(o.name));
// Collections that hold only the camera rig cannot change the cloud.
const collections = D.collections.values().filter(tracked).map(c => [c.name, c.hide_render,
  c.objects.values().filter(o => names.has(o.name)).map(o => o.name),
  c.children.values().filter(tracked).map(child => child.name)]);
fs.write('vista4d-geometry.json', JSON.stringify([meshState, collections, groups.map(tree), frames]));
const binary = new Uint8Array(chunks.reduce((n, part) => n + part.length, 0));
let offset = 0;
for (const part of chunks) { binary.set(part, offset); offset += part.length; }
fs.write_bytes(file, binary);
return true;
`;

async function geometrySignature(root: string, count: number) {
  await withReviewedScene(root, async (call) => {
    z.object({ result: z.literal(true) }).parse(
      await call("script_run", {
        ...reviewedScriptSettings,
        root,
        code: capture,
        params: { count },
        timeout_ms: 300_000,
      }),
    );
  });
  const hash = new Bun.CryptoHasher("sha256");
  for (const ext of ["json", "bin"]) {
    const file = Bun.file(join(root, `vista4d-geometry.${ext}`));
    hash.update(`${file.size}:`);
    for await (const bytes of file.stream()) hash.update(bytes);
  }
  return hash.digest("hex");
}

/** Refuses changes to scene geometry outside the approved camera, including off-screen points.
 * @throws If the scene differs from the verified scene or Blender cannot inspect its geometry. */
export async function verifyGeometry(approved: string, reference: string, count: number) {
  const original = await geometrySignature(reference, count);
  if ((await geometrySignature(approved, count)) !== original)
    throw new Error("Vista4D requires unedited scene geometry.");
}
