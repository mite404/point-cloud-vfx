// Executed in Baku's JavaScript VM, where D and C expose Blender RNA.
export const build = `
const { Matrix } = await import('mathutils');
const scene = C.scene;
for (const obj of D.objects.values()) D.objects.remove(obj, {do_unlink:true});
const {plate, fps, scale, frames, transform, aspect, preview: {setCount, subjectCounts}} = params;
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

function cloud(name, prefix, count) {
  const mesh = D.meshes.new(name);
  const obj = D.objects.new(name, mesh);
  scene.collection.objects.link(obj);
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
  mesh.update();
  return obj;
}

cloud('Set', 'set', setCount);
for (const [i, count] of subjectCounts.entries()) {
  const index = String(i).padStart(5, '0');
  const obj = cloud('Subject ' + index, 'subject/' + index, count);
  for (const f of [i, i+1, i+2]) {
    obj.hide_viewport = obj.hide_render = f !== i+1;
    obj.keyframe_insert('hide_viewport', {frame:f});
    obj.keyframe_insert('hide_render', {frame:f});
  }
}
scene.frame_set(1);
return true;
`;
