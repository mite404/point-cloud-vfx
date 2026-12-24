import { join } from "node:path";
import { z } from "zod";
import { bakuSession } from "../baku/cli.ts";
import { probeCommand } from "../subprocess.ts";

const renderCoverage = `
const s = C.scene, r = s.render;
const work = D.objects.get('Working Camera');
if (work?.type !== 'CAMERA' || !s.objects.get(work.name)) throw new Error('Missing Working Camera');
s.camera = work;
for (const marker of s.timeline_markers) if (marker.camera) marker.camera = null;
r.film_transparent = true;
r.use_border = r.use_compositing = r.use_sequencer = r.use_motion_blur = false;
r.image_settings.file_format = 'PNG';
r.image_settings.color_mode = 'RGBA';
r.image_settings.color_depth = '8';
r.engine = 'CYCLES';
s.cycles.use_denoising = false;
const set = [];
for (const obj of s.objects) {
  const mod = obj.modifiers.get('Cloud Points');
  const role = mod?.node_group?.interface.items_tree.get('Use Subject Frames');
  if (!role) {
    if (obj.type !== 'CAMERA') obj.hide_render = true;
  } else if (!mod.properties.inputs[role.identifier].value) {
    set.push(obj);
  }
}
const factor = Math.min(1, 192 / Math.max(params.width, params.height));
const settings = {
  width: Math.max(4, Math.round(params.width * factor)),
  height: Math.max(4, Math.round(params.height * factor)), percentage: 100,
  frame_start: 1, frame_end: params.count, samples: 4, device: 'CPU', worker: 'local',
};
await ba.render.sequence({...settings, out_dir: params.root + '/combined'});
for (const obj of set) obj.hide_render = true;
await ba.render.sequence({...settings, out_dir: params.root + '/subject'});
return true;
`;

/** Renders all frames from a private scene bundle and writes a coverage report and contact sheet.
 * @throws If Baku cannot render both masks or the report cannot read them. */
export async function runCoverage(root: string, destination: string, count: number) {
  const { plate } = z
    .object({ plate: z.object({ width: z.int().min(4), height: z.int().min(4) }) })
    .parse(await Bun.file(join(root, "result.json")).json());
  const call = bakuSession(`coverage-${crypto.randomUUID()}`);
  try {
    await call("session_open", { path: join(root, "camera.blend"), run_scripts: false });
    const reply = await call("script_run", {
      code: renderCoverage,
      atomic: false,
      offline_assets: true,
      no_default_extensions: true,
      params: { ...plate, count, root },
    });
    z.object({ result: z.literal(true) }).parse(reply);
  } finally {
    await call("session_shutdown", {}).catch(() => {});
  }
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
