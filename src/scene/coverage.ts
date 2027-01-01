import { lstat, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { bakuSession } from "../baku/cli.ts";
import { probeCommand } from "../subprocess.ts";

const validateAssets = `
if (D.libraries.length) throw new Error('Linked Blender library: append or make linked data local before review');
for (const clip of D.movieclips)
  if (clip.filepath !== '//plate.mov') throw new Error('Use the verified //plate.mov clip');
for (const image of D.images) {
  if (['GENERATED','VIEWER'].includes(image.source)) continue;
  if (image.source === 'FILE' && image.packed_file) continue;
  throw new Error('External image: pack ' + image.name + ' before review');
}
if (D.cache_files.length || D.volumes.length || D.sounds.length)
  throw new Error('Review does not support cache files, volume files or sounds');
for (const font of D.fonts)
  if (font.filepath !== '<builtin>' && !font.packed_file)
    throw new Error('External font: pack ' + font.name + ' before review');
for (const obj of D.objects)
  for (const mod of obj.modifiers)
    if (mod.type !== 'NODES' || mod.bakes.length)
      throw new Error('Unsupported modifier in reviewed scene: ' + mod.name);

function source(input, type, output) {
  const link = input.links[0];
  return link?.from_node.bl_idname === type && link.from_socket.name === output
    ? link.from_node : null;
}
for (const tree of D.node_groups) {
  for (const node of tree.nodes) {
    const type = node.bl_idname;
    if (type === 'GeometryNodeImportPLY') {
      const path = source(node.inputs['Path'], 'GeometryNodeSwitch', 'Output');
      const format = path && source(path.inputs['True'], 'FunctionNodeFormatString', 'String');
      if (!format || path.input_type !== 'STRING' || path.inputs['False'].is_linked ||
          path.inputs['False'].default_value !== '//cloud-full/set.ply' ||
          format.inputs['Format'].is_linked ||
          format.inputs['Format'].default_value !== '//cloud-full/frame-{Frame}.ply' ||
          format.format_items.length !== 1 || format.format_items[0].socket_type !== 'INT' ||
          format.format_items[0].name !== 'Frame')
        throw new Error('Unverified PLY path: retain the bundled cloud-full inputs');
    } else if (type.startsWith('GeometryNodeImport') ||
               ['GeometryNodeBake', 'GeometryNodeSimulationOutput'].includes(type)) {
      throw new Error('Unsupported file or cache node in reviewed scene: ' + type);
    }
  }
}
const shaderTrees = [...D.node_groups, ...[D.materials, D.worlds, D.lights]
  .flatMap(ids => ids.values().map(id => id.node_tree))];
for (const tree of shaderTrees)
  for (const node of tree?.nodes ?? [])
    if (['ShaderNodeScript', 'ShaderNodeTexIES', 'ShaderNodeTexPointDensity'].includes(node.bl_idname))
      throw new Error('Unsupported shader in reviewed scene: ' + node.bl_idname);
return true;
`;

/** Blender script that makes Cycles keep a set cloud's ray index between the frames of one render.
 * Cycles indexes every point again when one changes, unless a cloud has two instances, so this adds
 * a second instance beyond the camera's range. It needs `use_persistent_data`. */
export const keepIndex = `
function keepIndex(mod) {
  const tree = mod.node_group = mod.node_group.copy();
  const links = () => [...tree.links.values()];
  // A set never reads the subject's frames. Left in place, their clock marks the set as animated.
  const roleSwitches = links().filter(l => l.from_node.type === 'GROUP_INPUT' &&
    l.from_socket.name === 'Use Subject Frames' && l.to_node.bl_idname === 'GeometryNodeSwitch')
    .map(l => l.to_node.name);
  for (const name of roleSwitches)
    for (const link of [...tree.nodes.get(name).inputs['True'].links]) tree.links.remove(link);
  const end = tree.nodes.values().find(n => n.type === 'GROUP_OUTPUT').name;
  const used = new Set([end]);
  for (const name of used)
    for (const link of links()) if (link.to_node.name === name) used.add(link.from_node.name);
  // Removing a node can invalidate handles to the others, so look each one up by name.
  const clocks = [...tree.nodes.values()].filter(n => n.bl_idname === 'GeometryNodeInputSceneTime')
    .map(n => n.name).filter(name => !used.has(name));
  for (const name of clocks) tree.nodes.remove(tree.nodes.get(name));
  const output = tree.nodes.get(end);
  const whole = tree.nodes.new('GeometryNodeGeometryToInstance');
  const line = tree.nodes.new('GeometryNodeMeshLine');
  line.inputs['Count'].default_value = 2;
  line.inputs['Offset'].default_value = [0, 0, 1e7];
  const place = tree.nodes.new('GeometryNodeInstanceOnPoints');
  tree.links.new(output.inputs['Geometry'].links[0].from_socket, whole.inputs[0]);
  tree.links.new(line.outputs['Mesh'], place.inputs['Points']);
  tree.links.new(whole.outputs[0], place.inputs['Instance']);
  tree.links.new(place.outputs['Instances'], output.inputs['Geometry']);
}
`;

const renderCoverage = `
const s = C.scene, r = s.render;
const work = D.objects.get('Working Camera');
if (work?.type !== 'CAMERA' || !s.objects.get(work.name)) throw new Error('Missing Working Camera');
if (s.camera?.name !== work.name || s.timeline_markers.values().some(
    marker => marker.camera && marker.camera.name !== work.name))
  throw new Error('Working Camera must be active throughout coverage');
r.film_transparent = true;
r.use_border = r.use_compositing = r.use_sequencer = r.use_motion_blur = false;
r.image_settings.file_format = 'PNG';
r.image_settings.color_mode = 'RGBA';
r.image_settings.color_depth = '8';
r.engine = 'CYCLES';
s.cycles.use_denoising = false;
const set = [], subjects = [];
const mirrors = new Set();
for (const obj of s.objects) {
  const mod = obj.modifiers.get('Cloud Points');
  const role = mod?.node_group?.interface.items_tree.get('Use Subject Frames');
  if (!role) {
    if (obj.type !== 'CAMERA') obj.hide_render = true;
  } else if (!mod.properties.inputs[role.identifier].value) {
    set.push(obj);
  } else {
    const mirror = mod.node_group.links.values().find(l => l.from_node.type === 'GROUP_INPUT' &&
      l.from_socket.name === 'Mirror Enabled' && l.to_socket.name === 'Enabled')?.to_node.node_tree;
    if (!mirror) throw new Error('Subject must retain the Point Mirror graph');
    mirrors.add(mirror.name);
    if (mod.show_render) subjects.push(mod);
  }
}
const factor = Math.min(1, 192 / Math.max(params.width, params.height));
const settings = {
  width: Math.max(4, Math.round(params.width * factor)),
  height: Math.max(4, Math.round(params.height * factor)), percentage: 100,
  frame_start: 1, frame_end: params.count, samples: 4, device: 'CPU', worker: 'local',
};
${keepIndex}
for (const obj of set) keepIndex(obj.modifiers.get('Cloud Points'));
r.use_persistent_data = true;
await ba.render.sequence({...settings, out_dir: params.root + '/combined'});
r.use_persistent_data = false;
for (const obj of set) obj.hide_render = true;
function isolate(tree, reflected) {
  const original = tree.links.values().find(l => l.from_node.type === 'GROUP_INPUT' &&
    l.to_node.bl_idname === 'GeometryNodeJoinGeometry');
  const disabled = tree.links.values().find(l => l.from_node.type === 'GROUP_INPUT' &&
    l.to_node.bl_idname === 'GeometryNodeSwitch' && l.to_socket.name === 'False');
  const output = tree.nodes.values().find(n => n.type === 'GROUP_OUTPUT');
  if (!original || !disabled || !output) throw new Error('Unsupported Point Mirror graph');
  if (!reflected) {
    tree.links.new(original.from_socket, output.inputs['Geometry']);
  } else {
    tree.links.new(disabled.to_node.outputs['Output'], output.inputs['Geometry']);
    tree.links.remove(disabled);
    tree.links.remove(original);
  }
}
// Switch modifiers, not objects: an artist may have keyed an object's visibility.
async function renderSubjects(branch) {
  for (const [i, subject] of subjects.entries()) {
    for (const mod of subjects) mod.show_render = mod === subject;
    await ba.render.sequence({...settings, out_dir: params.root + '/subject-' + i + '-' + branch});
  }
}
for (const name of mirrors) isolate(D.node_groups.get(name), false);
await renderSubjects('original');
for (const name of mirrors) isolate(D.node_groups.get(name), true);
await renderSubjects('reflected');
return true;
`;

/** Opens a private scene snapshot in an offline, filesystem-confined session.
 * @throws If the daemon fails, the scene refers to external assets, or the callback fails. */
export async function withReviewedScene<T>(
  root: string,
  render: (call: ReturnType<typeof bakuSession>) => Promise<T>,
) {
  const runtime = await mkdtemp(join(tmpdir(), "coverage-"));
  const socket = join(runtime, "review.sock");
  const repo = join(import.meta.dir, "../..");
  try {
    const daemon = Bun.spawn(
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
        "src.baku.restrict",
        root,
        runtime,
        socket,
      ],
      { stdout: "ignore", stderr: "pipe" },
    );
    const log = new Response(daemon.stderr).text();
    const call = bakuSession("review", ["ba", "--socket", socket]);
    try {
      for (let i = 0; !(await lstat(socket).catch(() => null))?.isSocket(); i++) {
        if (daemon.exitCode !== null)
          throw new Error(`Coverage daemon failed: ${(await log).trim()}`);
        if (i === 300) throw new Error("Coverage daemon did not start.");
        await Bun.sleep(50);
      }
      await call("session_open", {
        path: join(root, "camera.blend"),
        run_scripts: false,
        offline_assets: true,
        no_default_extensions: true,
      });
      await call("script_run", { ...reviewedScriptSettings, code: validateAssets });
      return await render(call);
    } catch (error) {
      if (daemon.exitCode !== null || daemon.signalCode !== null) {
        throw new Error(`Reviewed Baku exited: ${(await log).trim()}`, { cause: error });
      }
      throw error;
    } finally {
      await call("session_shutdown", {}).catch(() => {});
      if (daemon.exitCode === null) daemon.kill();
      await daemon.exited;
    }
  } finally {
    await rm(runtime, { recursive: true, force: true });
  }
}

/** Runs reviewed Blender scripts without auto-loading scripts, assets or extensions. */
export const reviewedScriptSettings = {
  atomic: false,
  offline_assets: true,
  no_default_extensions: true,
};

/** Validates and renders a private scene bundle, then writes its coverage report and contact sheet.
 * @throws If scene inputs are external, any render fails, or the report cannot read the masks. */
export async function runCoverage(root: string, destination: string, count: number) {
  const { plate } = z
    .object({ plate: z.object({ width: z.int().min(4), height: z.int().min(4) }) })
    .parse(await Bun.file(join(root, "result.json")).json());
  await withReviewedScene(root, async (call) => {
    const reply = await call("script_run", {
      ...reviewedScriptSettings,
      code: renderCoverage,
      params: { ...plate, count, root },
    });
    z.object({ result: z.literal(true) }).parse(reply);
  });
  await probeCommand(
    [
      "uv",
      "run",
      "--locked",
      "--offline",
      "--directory",
      join(import.meta.dir, "../.."),
      "python",
      "-B",
      "-m",
      "src.scene.coverage",
      root,
      destination,
      String(count),
    ],
    60_000,
  );
}
