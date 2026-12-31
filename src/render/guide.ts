import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { reviewedScriptSettings, withReviewedScene } from "../scene/coverage.ts";
import { probeCommand } from "../subprocess.ts";

const byte = z.int().min(0).max(255);
/** Guide settings included in the scene approval and each frame's cache identity. */
export const guideOptions = z.strictObject({
  holeColour: z.tuple([byte, byte, byte]).default([128, 128, 128]),
  percentage: z.int().min(1).max(100).default(100),
});
const repo = join(import.meta.dir, "../..");
type Session = Parameters<Parameters<typeof withReviewedScene>[1]>[0];
/** Lossless colour clip published with the verified guide. */
export const guideCondition = "condition.mov";
const row = z.tuple([z.number(), z.number(), z.number(), z.number()]);
/** Evaluated perspective camera settings that can be replayed without the artist's scene. */
export const guideCamera = z.object({
  pose: z.tuple([row, row, row, row]),
  data: z.object({
    lens: z.number(),
    sensor_fit: z.enum(["AUTO", "HORIZONTAL", "VERTICAL"]),
    sensor_width: z.number(),
    sensor_height: z.number(),
    shift_x: z.number(),
    shift_y: z.number(),
    clip_start: z.number(),
    clip_end: z.number(),
  }),
});

const render = `
const s = C.scene, r = s.render;
s.frame_set(params.frame);
const work = D.objects.get('Working Camera');
if (work?.name !== s.camera?.name) throw new Error('Expected the approved Working Camera');
if (params.camera) {
  if (params.setup) {
    work.animation_data_clear();
    work.data.animation_data_clear();
  }
  const { Matrix } = await import('mathutils');
  const pose = Matrix(params.camera.pose);
  work.rotation_mode = 'QUATERNION';
  work.rotation_quaternion = pose.to_quaternion();
  work.location = pose.to_translation();
  for (const [key, value] of Object.entries(params.camera.data)) work.data[key] = value;
  [r.pixel_aspect_x, r.pixel_aspect_y] = params.aspect;
}
const layer = s.view_layers.values().find(v => v.use);
if (!layer) throw new Error('No active guide view layer');
const scales = params.scales ?? [];
if (params.setup) {
  r.engine = 'CYCLES';
  const shader = D.materials.new('Guide Emission');
  shader.use_nodes = true;
  const t = shader.node_tree;
  t.nodes.clear();
  const color = t.nodes.new('ShaderNodeAttribute');
  color.attribute_name = 'color';
  const emission = t.nodes.new('ShaderNodeEmission');
  t.links.new(color.outputs['Color'], emission.inputs['Color']);
  t.links.new(emission.outputs[0], t.nodes.new('ShaderNodeOutputMaterial').inputs['Surface']);
  const subject = t.nodes.new('ShaderNodeAttribute');
  subject.attribute_name = 'is_subject';
  const cameraData = t.nodes.new('ShaderNodeCameraData');
  const point = t.nodes.new('ShaderNodePointInfo');
  const reflection = t.nodes.new('ShaderNodeAttribute');
  reflection.attribute_name = 'repair_reflected';
  for (const [name, output, type] of [
    ['F012VisibleSubject', subject.outputs['Fac'], 'VALUE'],
    ['F012EdgeDepth', cameraData.outputs['View Z Depth'], 'VALUE'],
    ['F016PointCentre', point.outputs['Position'], 'COLOR'],
    ['F016Reflection', reflection.outputs['Fac'], 'VALUE'],
  ]) {
    const node = t.nodes.new('ShaderNodeOutputAOV');
    node.aov_name = name;
    t.links.new(output, node.inputs[type === 'COLOR' ? 'Color' : 'Value']);
    const aov = layer.aovs.values().find(a => a.name === name) ?? layer.aovs.add();
    aov.name = name;
    aov.type = type;
  }
  const groups = new Set();
  const mirrors = new Set();
  for (const obj of s.objects) {
    const group = obj.modifiers.get('Cloud Points')?.node_group;
    if (group?.interface.items_tree.get('Use Subject Frames')) groups.add(group.name);
    else if (obj.type !== 'CAMERA') obj.hide_render = true;
  }
  for (const name of groups) {
    const group = D.node_groups.get(name);
    const mirror = group.links.values().find(l => l.from_node.type === 'GROUP_INPUT' &&
      l.from_socket.name === 'Mirror Enabled' && l.to_socket.name === 'Enabled')?.to_node.node_tree;
    if (!mirror) throw new Error('Guide requires the Point Mirror graph');
    mirrors.add(mirror.name);
    for (const node of group.nodes.values()) {
      if (node.bl_idname === 'GeometryNodeSetMaterial') node.inputs['Material'].default_value = shader;
      if (node.bl_idname !== 'GeometryNodeMeshToPoints') continue;
      const radius = node.inputs['Radius'];
      const source = radius.links[0]?.from_socket;
      const scale = group.nodes.new('ShaderNodeMath');
      scale.operation = 'MULTIPLY';
      if (source) group.links.new(source, scale.inputs[0]);
      else scale.inputs[0].default_value = radius.default_value;
      group.links.new(scale.outputs[0], radius);
      scales.push([name, scale.name]);
    }
  }
  for (const name of mirrors) {
    const tree = D.node_groups.get(name);
    const branch = tree.links.values().find(l => l.from_node.bl_idname === 'GeometryNodeSetPosition' &&
      l.to_node.bl_idname === 'GeometryNodeJoinGeometry');
    if (!branch) throw new Error('Guide requires the reflected branch of Point Mirror');
    const mark = tree.nodes.new('GeometryNodeStoreNamedAttribute');
    mark.data_type = 'BOOLEAN';
    mark.domain = 'POINT';
    mark.inputs['Name'].default_value = 'repair_reflected';
    mark.inputs['Value'].default_value = true;
    const from = branch.from_node.name, to = branch.to_node.name;
    tree.links.remove(branch);
    tree.links.new(tree.nodes.get(from).outputs['Geometry'], mark.inputs['Geometry']);
    tree.links.new(mark.outputs['Geometry'], tree.nodes.get(to).inputs['Geometry']);
  }
  for (const v of s.view_layers.values()) v.use = v.name === layer.name;
  layer.material_override = null;
  layer.use_pass_z = true;
  layer.update_render_passes();
}
for (const [group, node] of scales)
  D.node_groups.get(group).nodes.get(node).inputs[1].default_value = params.radius;
r.resolution_x = params.plate.width;
r.resolution_y = params.plate.height;
r.resolution_percentage = params.percentage;
// The saved pixel aspect calibrates fx/fy; only the exported passes use square display pixels.
r.use_multiview = r.use_border = r.use_compositing = r.use_sequencer = r.use_motion_blur = false;
r.film_transparent = true;
work.data.dof.use_dof = false;
s.view_settings.view_transform = 'Standard';
s.view_settings.look = 'None';
s.view_settings.exposure = 0;
s.view_settings.gamma = 1;
s.cycles.device = 'CPU';
s.cycles.use_denoising = s.cycles.use_adaptive_sampling = false;
s.cycles.samples = 8;
r.image_settings.media_type = 'MULTI_LAYER_IMAGE';
r.image_settings.color_depth = '32';
// The split reads and deletes these files at once, so compressing them only costs time.
r.image_settings.exr_codec = 'NONE';
r.filepath = params.path;
if (params.setup) return { layer: layer.name, scales };
const bpy = await import('bpy');
if (![...bpy.ops.render.render({write_still:true})].includes('FINISHED'))
  throw new Error('Guide render did not finish');
// A multisample AOV can average two point centres into a surface that does not exist.
if (params.radius === 1 && !params.camera) {
  const layerSamples = layer.samples;
  s.cycles.samples = 1;
  layer.samples = 1;
  r.filepath = params.samplePath;
  if (![...bpy.ops.render.render({write_still:true})].includes('FINISHED'))
    throw new Error('Repair correspondence render did not finish');
  layer.samples = layerSamples;
}
const camera = work.evaluated_get(C.evaluated_depsgraph_get());
if (camera.data.type !== 'PERSP') return null;
const frame = [...camera.data.view_frame({scene:s})];
const x = frame.map(p => p[0] / -p[2]), y = frame.map(p => p[1] / -p[2]);
const { Matrix } = await import('mathutils');
return {
  rays: [Math.min(...x), Math.max(...x), Math.min(...y), Math.max(...y)],
  worldFromCamera: [...Matrix(camera.matrix_world).normalized()].map(row => [...row]),
};
`;

/** Frame-store filenames in hash order, including the radius comparison for frame one. */
export function frameFiles(frame: number) {
  const label = String(frame).padStart(5, "0");
  return [
    "colour.png",
    "depth.exr",
    "coverage.png",
    "subject.png",
    "camera.json",
    "repair.exr",
    ...(frame === 1 ? ["radius.json"] : []),
  ].map((suffix) => `${label}-${suffix}`);
}

async function splitPasses(frame: number, ...args: string[]) {
  const bytes = await probeCommand(
    [
      "uv",
      "run",
      "--locked",
      "--offline",
      "--directory",
      repo,
      "python",
      "-B",
      "-m",
      "src.render.passes",
      ...args,
    ],
    60_000,
  );
  const stats: unknown = JSON.parse(new TextDecoder().decode(bytes));
  const check = z.object({ mismatch: z.string() }).safeParse(stats);
  if (check.success)
    throw new Error(
      `Vista4D guide differs from unedited geometry (frame ${frame}, ${check.data.mismatch}). Restore the scene geometry and approve again.`,
    );
  return z.object({ holeShare: z.number(), softEdgeShare: z.number() }).parse(stats);
}

// Blender sessions at once. Each one holds the whole cloud, so another costs up to 3.3 GB.
const sessions = 2;

/** Renders only requested frames and hands off each complete frame while later ones render.
 * Frames can finish out of order, and `onFrame` can run for two frames at once.
 * @throws If Blender, EXR decoding, or the consumer fails, once every session has stopped. */
export async function renderGuide(
  root: string,
  frames: number[],
  {
    percentage,
    holeColour,
    plate,
    replay,
  }: z.infer<typeof guideOptions> & {
    plate: { width: number; height: number };
    replay?: { aspect: [number, number]; frames: z.infer<typeof guideCamera>[]; guide: string };
  },
  onFrame: (frame: number) => Promise<void>,
) {
  const configured = join(root, "guide.blend");
  const params = (frame: number, radius: number) => ({
    frame,
    radius,
    plate,
    percentage,
    camera: replay?.frames[frame - 1],
    aspect: replay?.aspect,
  });
  const configure = async (call: Session) => {
    const setup = await call("script_run", {
      ...reviewedScriptSettings,
      code: render,
      params: { ...params(frames[0]!, 1), path: join(root, "raw.exr"), setup: true },
      post: { save: configured },
    });
    return z
      .object({
        result: z.object({
          layer: z.string(),
          scales: z.array(z.tuple([z.string(), z.string()])).min(1),
        }),
      })
      .parse(setup).result;
  };
  const renderFrame = async (call: Session, frame: number, scales: [string, string][]) => {
    const label = String(frame).padStart(5, "0");
    const renders = [];
    for (const radius of frame === 1 && !replay ? [0.75, 1, 1.5] : [1]) {
      const path = join(root, `${label}-raw-${radius}.exr`);
      const samplePath = join(root, `${label}-sample.exr`);
      const reply = await call("script_run", {
        ...reviewedScriptSettings,
        code: render,
        params: { ...params(frame, radius), path, samplePath, scales },
        timeout_ms: 300_000,
      });
      const { result: camera } = z.object({ result: z.json() }).parse(reply);
      renders.push({ radius, path, samplePath, camera });
    }
    return renders;
  };
  const finishFrame = async (
    frame: number,
    layer: string,
    renders: Awaited<ReturnType<typeof renderFrame>>,
  ) => {
    const label = String(frame).padStart(5, "0");
    const variants = [];
    for (const { radius, path, samplePath, camera } of renders) {
      const output = [
        join(root, label),
        samplePath,
        ...(replay ? [join(replay.guide, label)] : []),
      ];
      const stats = await splitPasses(
        frame,
        path,
        layer,
        JSON.stringify(holeColour),
        ...(radius === 1 ? output : []),
      );
      if (radius === 1) await writeFile(join(root, `${label}-camera.json`), JSON.stringify(camera));
      variants.push({ factor: radius, ...stats });
    }
    if (renders.length > 1)
      await writeFile(join(root, "00001-radius.json"), JSON.stringify({ frame, variants }));
    for (const { path, samplePath } of renders)
      await Promise.all([path, samplePath].map((file) => rm(file, { force: true })));
    await onFrame(frame);
  };

  const queue = [...frames];
  let ready: ReturnType<typeof configure> | undefined;
  const work = async (call: Session) => {
    const { layer, scales } = await (ready ??= configure(call));
    // Baku must reload geometry edits before Cycles evaluates the changed graph.
    await call("session_open", {
      path: configured,
      run_scripts: false,
      offline_assets: true,
      no_default_extensions: true,
    });
    let finishing = Promise.resolve();
    try {
      for (let frame = queue.shift(); frame !== undefined; frame = queue.shift()) {
        const renders = await renderFrame(call, frame, scales);
        await finishing;
        finishing = finishFrame(frame, layer, renders);
        // A failure surfaces at the next await. Until then, no session may start another frame.
        finishing.catch(() => (queue.length = 0));
      }
    } finally {
      await finishing;
    }
  };
  const results = await Promise.allSettled(
    Array.from({ length: Math.min(sessions, frames.length) }, () =>
      withReviewedScene(root, work).catch((error: unknown) => {
        queue.length = 0;
        throw error;
      }),
    ),
  );
  for (const result of results) if (result.status === "rejected") throw result.reason;
}

/** Encodes a clean condition clip and a separately labelled review clip. @throws If FFmpeg fails. */
export async function guideClips(frames: string, dir: string, percentage: number) {
  const even = (axis: string) => `max(2\\,trunc(${axis}*min(1\\,960/max(iw\\,ih))/2)*2)`;
  const filters = [
    `scale=${even("iw")}:${even("ih")}`,
    "pad=max(iw\\,320):ih+30:(ow-iw)/2:30:color=black",
    "setsar=1",
    `drawtext=text='GUIDE PREVIEW ${percentage} pct   Frame %{n}':start_number=1:x=8:y=6:fontsize=16:fontcolor=white`,
  ];
  await probeCommand(
    [
      "ffmpeg",
      "-v",
      "error",
      "-framerate",
      "24",
      "-start_number",
      "1",
      "-i",
      join(frames, "%05d-colour.png"),
      "-an",
      "-vf",
      "setsar=1",
      "-c:v",
      "libx264rgb",
      "-crf",
      "0",
      "-preset",
      "fast",
      "-threads",
      "2",
      "-pix_fmt",
      "rgb24",
      join(dir, guideCondition),
      "-an",
      "-vf",
      filters.join(","),
      "-c:v",
      "libx264",
      "-threads",
      "2",
      "-pix_fmt",
      "yuv420p",
      join(dir, "preview.mp4"),
    ],
    600_000,
  );
}
