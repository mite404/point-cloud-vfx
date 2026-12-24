// Executed in Baku's JavaScript VM, where D and C expose Blender RNA.
export const build = `
const { Matrix } = await import('mathutils');
const scene = C.scene;
for (const obj of D.objects.values()) D.objects.remove(obj, {do_unlink:true});
const sources = D.collections.get('Subject Frames') ?? D.collections.new('Subject Frames');
for (const mesh of D.meshes.values()) if (mesh.users === 0) D.meshes.remove(mesh);
for (const data of D.cameras.values()) if (data.users === 0) D.cameras.remove(data);
const {plate, fps, scale, frames, transform, aspect, preview} = params;
const r = scene.render;
r.resolution_x = plate.width;
r.resolution_y = plate.height;
r.resolution_percentage = 100;
r.fps = fps;
r.fps_base = 1;
r.pixel_aspect_x = aspect[0];
r.pixel_aspect_y = aspect[1];
scene.frame_start = 1;
scene.frame_end = frames.length;
scene.unit_settings.system = scale.units === 'metres' ? 'METRIC' : 'NONE';
scene['Scale'] = scale.units;
if (params.geometry) scene['Geometry'] = params.geometry;

const data = D.cameras.new('Source Camera');
data.sensor_fit = 'HORIZONTAL';
data.sensor_width = 36;
data.clip_start = 0.001;
data.clip_end = 100000;
const camera = D.objects.new('Source Camera', data);
scene.collection.objects.link(camera);
scene.camera = camera;
camera.rotation_mode = 'QUATERNION';
camera.lock_location = camera.lock_rotation = camera.lock_scale = [true, true, true];
const clip = D.movieclips.load(params.clip);
if (clip.size[0] !== plate.width || clip.size[1] !== plate.height || clip.frame_duration !== frames.length)
  throw new Error('Plate dimensions or duration do not match the camera solve');
const bg = data.background_images.new();
bg.source = 'MOVIE_CLIP';
bg.clip = clip;
bg.frame_method = 'STRETCH';
data.show_background_images = true;

let previous;
for (const [i, f] of frames.entries()) {
  const key = {frame: i + 1};
  const rotation = Matrix(f.rotation).to_quaternion();
  if (previous && rotation.dot(previous) < 0) rotation.negate();
  previous = rotation;
  camera.location = f.location;
  camera.rotation_quaternion = rotation;
  camera.keyframe_insert('location', key);
  camera.keyframe_insert('rotation_quaternion', key);
  data.lens = f.lens;
  data.shift_x = f.shift[0];
  data.shift_y = f.shift[1];
  for (const name of ['lens', 'shift_x', 'shift_y']) data.keyframe_insert(name, key);
}

function npy(path, count, dtype, Type) {
  const start = fs.read_bytes(path, {offset:0, length:10});
  if (start[0] !== 147 || String.fromCharCode(...start.subarray(1, 6)) !== 'NUMPY' || start[6] !== 1)
    throw new Error('Expected NumPy v1 header: ' + path);
  const headerSize = start[8] + 256 * start[9];
  const header = String.fromCharCode(...fs.read_bytes(path, {offset:10, length:headerSize}));
  if (!header.includes("'descr': '" + dtype + "'") || !header.includes("'fortran_order': False") ||
      !header.includes("'shape': (" + count + ", 3)"))
    throw new Error('Unexpected NumPy layout: ' + path);
  const values = new Type(count * 3);
  const bytes = new Uint8Array(values.buffer);
  for (let i = 0; i < bytes.length; i += 262144) {
    const length = Math.min(262144, bytes.length - i);
    const part = fs.read_bytes(path, {offset:10 + headerSize + i, length});
    if (part.length !== length) throw new Error('Truncated point data: ' + path);
    bytes.set(part, i);
  }
  return values;
}

// F007 stores full-range BT.709. Blender's color property takes linear light.
const linear709 = Float32Array.from({length: 256}, (_, code) => {
  const value = code / 255;
  return value < 0.081 ? value / 4.5 : ((value + 0.099) / 1.099) ** (1 / 0.45);
});

function cloud(name, prefix, count, keep, collection) {
  const mesh = D.meshes.new(name);
  const obj = D.objects.new(name, mesh);
  collection.objects.link(obj);
  const xyz = npy(prefix + '-xyz.npy', count, '<f4', Float32Array);
  const rgb = npy(prefix + '-rgb.npy', count, '|u1', Uint8Array);
  const source = npy(prefix + '-source.npy', count, '<u4', Uint32Array);
  const colors = new Float32Array(count * 4);
  const indices = new Int32Array(count);
  const [a, b, c] = transform;
  for (let p = 0; p < count; p++) {
    const i = p * 3, j = p * 4;
    const x = xyz[i], y = xyz[i+1], z = xyz[i+2];
    xyz[i] = a[0]*x + a[1]*y + a[2]*z + a[3];
    xyz[i+1] = b[0]*x + b[1]*y + b[2]*z + b[3];
    xyz[i+2] = c[0]*x + c[1]*y + c[2]*z + c[3];
    colors[j] = linear709[rgb[i]];
    colors[j+1] = linear709[rgb[i+1]];
    colors[j+2] = linear709[rgb[i+2]];
    colors[j+3] = 1;
    indices[p] = source[i];
  }
  mesh.vertices.add(count);
  mesh.vertices.foreach_set('co', xyz);
  mesh.color_attributes.new('color', 'BYTE_COLOR', 'POINT').data.foreach_set('color', colors);
  mesh.attributes.new('source_frame', 'INT', 'POINT').data.foreach_set('value', indices);
  const sampled = new Uint8Array(count);
  // ponytail: sample ordered rows; use spatial voxels if rows alias in preview.
  for (let i = 0; i < keep; i++) sampled[Math.floor(i * count / keep)] = 1;
  mesh.attributes.new('cloud_preview', 'BOOLEAN', 'POINT').data.foreach_set('value', sampled);
  if (collection === sources) {
    const edge = new Uint8Array(count);
    for (let i = 0; i < count; i += 262144) {
      const length = Math.min(count - i, 262144);
      const chunk = fs.read_bytes(prefix + '-edge.bin', {offset:i, length});
      if (chunk.length !== length) throw new Error('Truncated subject edge data: ' + prefix);
      edge.set(chunk, i);
    }
    mesh.attributes.new('cloud_edge', 'BOOLEAN', 'POINT').data.foreach_set('value', edge);
  }
  mesh.update();
  return obj;
}

const material = D.materials.get('Cloud Emission') ?? D.materials.new('Cloud Emission');
material.use_nodes = true;
const shader = material.node_tree;
shader.nodes.clear();
const color = shader.nodes.new('ShaderNodeAttribute');
color.attribute_name = 'color';
color.location = [-400, 0];
const light = shader.nodes.new('ShaderNodeEmission');
light.location = [-200, 0];
const surface = shader.nodes.new('ShaderNodeOutputMaterial');
shader.links.new(color.outputs['Color'], light.inputs['Color']);
shader.links.new(light.outputs[0], surface.inputs['Surface']);

const group = D.node_groups.get('Cloud Points') ?? D.node_groups.new('Cloud Points', 'GeometryNodeTree');
group.nodes.clear();
group.interface.clear();
function input(name, type, description) {
  const socket = group.interface.new_socket(name, {in_out:'INPUT', socket_type:'NodeSocket' + type});
  socket.description = description;
  return socket;
}
input('Geometry', 'Geometry', 'Static set mesh');
const subjectInput = input('Use Subject Frames', 'Bool', 'Select from the generated subject meshes');
subjectInput.hide_in_modifier = true;
const frameInput = input('Frame', 'Int', '0 follows the timeline; positive values select a Blender frame');
frameInput.min_value = 0;
const radius = input('Radius', 'Float', 'Point radius in scene units');
radius.default_value = 0.01 * (scale.metresPerUnit ?? 1);
radius.min_value = 0;
input('Density', 'Menu', 'Auto previews in the viewport and uses full density in renders');
input('Edge Filter', 'Bool', 'Hide subject points on the one-pixel matte rim');
group.interface.new_socket('Geometry', {in_out:'OUTPUT', socket_type:'NodeSocketGeometry'});

function node(type, x, y) {
  const n = group.nodes.new(type);
  n.location = [x, y];
  return n;
}
function wire(from, output, to, input) {
  group.links.new(from.outputs[output], to.inputs[input]);
}
function math(operation, x, y) {
  const n = node('ShaderNodeMath', x, y);
  n.operation = operation;
  return n;
}
function gate(operation, x, y) {
  const n = node('FunctionNodeBooleanMath', x, y);
  n.operation = operation;
  return n;
}
function flag(name, x, y) {
  const n = node('GeometryNodeInputNamedAttribute', x, y);
  n.data_type = 'BOOLEAN';
  n.inputs['Name'].default_value = name;
  return n;
}

const controls = node('NodeGroupInput', -1200, 300);
const children = node('GeometryNodeCollectionInfo', -990, 450);
children.inputs['Separate Children'].default_value = true;
children.inputs['Collection'].default_value = sources;
const clock = node('GeometryNodeInputSceneTime', -1200, 0);
const manual = math('GREATER_THAN', -1000, 80);
wire(controls, 'Frame', manual, 0);
manual.inputs[1].default_value = 0;
const frame = node('GeometryNodeSwitch', -800, 60);
frame.input_type = 'INT';
wire(manual, 0, frame, 'Switch');
wire(clock, 'Frame', frame, 'False');
wire(controls, 'Frame', frame, 'True');
const oneBased = math('ADD', -800, 450);
wire(node('GeometryNodeInputIndex', -1000, 690), 'Index', oneBased, 0);
oneBased.inputs[1].default_value = 1;
const current = math('COMPARE', -600, 280);
wire(oneBased, 0, current, 0);
wire(frame, 'Output', current, 1);
current.inputs[2].default_value = 0;
const selected = node('GeometryNodeSeparateGeometry', -400, 450);
selected.domain = 'INSTANCE';
wire(children, 'Instances', selected, 'Geometry');
wire(current, 0, selected, 'Selection');
const subject = node('GeometryNodeRealizeInstances', -200, 450);
wire(selected, 'Selection', subject, 'Geometry');
const meshes = node('GeometryNodeSwitch', 0, 450);
meshes.input_type = 'GEOMETRY';
wire(controls, 'Use Subject Frames', meshes, 'Switch');
wire(subject, 'Geometry', meshes, 'True');
wire(controls, 'Geometry', meshes, 'False');

const mode = node('GeometryNodeMenuSwitch', -800, -250);
mode.data_type = 'BOOLEAN';
mode.enum_items.clear();
for (const name of ['Auto', 'Preview', 'Full']) mode.enum_items.new(name);
wire(controls, 'Density', mode, 'Menu');
wire(node('GeometryNodeIsViewport', -1000, -370), 0, mode, 'Auto');
mode.inputs['Preview'].default_value = true;
const all = gate('NOT', -600, -240);
wire(mode, 'Output', all, 0);
const sampled = gate('OR', -400, -240);
wire(all, 0, sampled, 0);
wire(flag('cloud_preview', -600, -420), 'Attribute', sampled, 1);
const rim = gate('NAND', -400, -600);
wire(controls, 'Edge Filter', rim, 0);
wire(flag('cloud_edge', -600, -650), 'Attribute', rim, 1);
const keep = gate('AND', -160, -180);
wire(sampled, 0, keep, 0);
wire(rim, 0, keep, 1);
const points = node('GeometryNodeMeshToPoints', 220, 450);
wire(meshes, 'Output', points, 'Mesh');
wire(keep, 0, points, 'Selection');
wire(controls, 'Radius', points, 'Radius');
const paint = node('GeometryNodeSetMaterial', 440, 450);
paint.inputs['Material'].default_value = material;
wire(points, 'Points', paint, 'Geometry');
wire(paint, 'Geometry', node('NodeGroupOutput', 660, 450), 'Geometry');

const set = cloud('Set', 'set', params.setCount, preview.setCount, scene.collection);
for (const [i, count] of params.subjectCounts.entries()) {
  const index = String(i).padStart(5, '0');
  cloud('Subject ' + index, 'subject/' + index, count, preview.subjectCounts[i], sources);
}
const display = D.objects.new('Subject', D.meshes.new('Subject'));
scene.collection.objects.link(display);
for (const obj of [set, display]) {
  const mod = obj.modifiers.new('Cloud Points', 'NODES');
  mod.node_group = group;
}
C.view_layer.update();
const selection = group.interface.items_tree.values().find(s => s.name === 'Use Subject Frames');
display.modifiers.get('Cloud Points').properties.inputs[selection.identifier].value = true;
display.update_tag();
scene.frame_set(1);
return true;
`;
