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
  for (const [name, output] of [
    ['F012VisibleSubject', subject.outputs['Fac']],
    ['F012EdgeDistance', cameraData.outputs['View Distance']],
  ]) {
    const node = t.nodes.new('ShaderNodeOutputAOV');
    node.aov_name = name;
    t.links.new(output, node.inputs['Value']);
    const aov = layer.aovs.values().find(a => a.name === name) ?? layer.aovs.add();
    aov.name = name;
    aov.type = 'VALUE';
  }
  const groups = new Set();
  for (const obj of s.objects) {
    const group = obj.modifiers.get('Cloud Points')?.node_group;
    if (group?.interface.items_tree.get('Use Subject Frames')) groups.add(group.name);
    else if (obj.type !== 'CAMERA') obj.hide_render = true;
  }
  for (const name of groups) {
    const group = D.node_groups.get(name);
    for (const node of group.nodes.values()) {
      if (node.bl_idname === 'GeometryNodeSetMaterial') node.inputs['Material'].default_value = shader;
      if (node.bl_idname !== 'GeometryNodeMeshToPoints') continue;
      const radius = node.inputs['Radius'];
      const source = radius.links[0]?.from_socket;
      const scale = group.nodes.new('ShaderNodeMath');
      scale.operation = 'MULTIPLY';
      scale.label = 'Guide radius scale';
      if (source) group.links.new(source, scale.inputs[0]);
      else scale.inputs[0].default_value = radius.default_value;
      group.links.new(scale.outputs[0], radius);
    }
  }
  for (const v of s.view_layers.values()) v.use = v.name === layer.name;
  layer.material_override = null;
  layer.use_pass_z = true;
  layer.update_render_passes();
}
for (const group of D.node_groups)
  for (const node of group.nodes)
    if (node.bl_idname === 'ShaderNodeMath' && node.label === 'Guide radius scale')
      node.inputs[1].default_value = params.radius;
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
r.image_settings.exr_codec = 'ZIP';
r.filepath = params.path;
if (params.setup) return layer.name;
const bpy = await import('bpy');
if (![...bpy.ops.render.render({write_still:true})].includes('FINISHED'))
  throw new Error('Guide render did not finish');
return layer.name;
`;

/** Frame-store filenames in hash order, including the radius comparison for frame one. */
export function frameFiles(frame: number) {
  const label = String(frame).padStart(5, "0");
  return [
    "colour.png",
    "depth.exr",
    "coverage.png",
    "subject.png",
    ...(frame === 1 ? ["radius.json"] : []),
  ].map((suffix) => `${label}-${suffix}`);
}

function guideStats(bytes: Uint8Array, frame: number) {
  const stats: unknown = JSON.parse(new TextDecoder().decode(bytes));
  const check = z.object({ mismatch: z.string() }).safeParse(stats);
  if (check.success)
    throw new Error(
      `Vista4D guide differs from unedited geometry (frame ${frame}, ${check.data.mismatch}). Restore the scene geometry and approve again.`,
    );
  return z.object({ holeShare: z.number(), softEdgeShare: z.number() }).parse(stats);
}

/** Renders only requested frames and hands off each complete frame before starting the next.
 * @throws If Blender, EXR decoding, or the consumer fails. */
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
  if (!frames.length) return;
  await withReviewedScene(root, async (call) => {
    const path = join(root, "raw.exr");
    const configured = join(root, "guide.blend");
    const params = (frame: number, radius: number) => ({
      frame,
      radius,
      plate,
      percentage,
      path,
      camera: replay?.frames[frame - 1],
      aspect: replay?.aspect,
    });
    // Baku must reload geometry edits before Cycles evaluates the changed graph.
    await call("script_run", {
      ...reviewedScriptSettings,
      code: render,
      params: { ...params(frames[0]!, 1), setup: true },
      post: { save: configured },
    });
    await call("session_open", {
      path: configured,
      run_scripts: false,
      offline_assets: true,
      no_default_extensions: true,
    });
    for (const frame of frames) {
      const label = String(frame).padStart(5, "0");
      const variants = [];
      for (const radius of frame === 1 && !replay ? [0.75, 1, 1.5] : [1]) {
        await rm(path, { force: true });
        const reply = await call("script_run", {
          ...reviewedScriptSettings,
          code: render,
          params: params(frame, radius),
          timeout_ms: 300_000,
        });
        const { result: layer } = z.object({ result: z.string() }).parse(reply);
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
            path,
            layer,
            JSON.stringify(holeColour),
            ...(radius === 1 ? [join(root, label)] : []),
            ...(replay ? [join(replay.guide, label)] : []),
          ],
          60_000,
        );
        variants.push({ factor: radius, ...guideStats(bytes, frame) });
      }
      if (frame === 1 && !replay)
        await writeFile(join(root, "00001-radius.json"), JSON.stringify({ frame, variants }));
      await onFrame(frame);
    }
  });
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
  const source = [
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
  ];
  await probeCommand(
    [
      ...source,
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
    ],
    300_000,
  );
  await probeCommand(
    [
      ...source,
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
    300_000,
  );
}
