import { lstat, mkdtemp, open, realpath, rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { z } from "zod";
import { directoryFlags, fdPath, isInside, publishDirectory } from "../publish.ts";
import { guideCamera, guideOptions, renderGuide } from "../render/guide.ts";
import { reviewedScriptSettings, withReviewedScene } from "../scene/coverage.ts";
import { withVista4dInputs } from "../shot/cli.ts";
import { verifyGeometry } from "./geometry.ts";

const frameCount = 49;
const picture = z.object({ width: z.int().positive(), height: z.int().positive() });
const raster = picture.extend({
  ...guideOptions.shape,
  frameCount: z.literal(frameCount),
  fps: z.literal(24),
});
const row = z.tuple([z.number(), z.number(), z.number(), z.number()]);
const cameras = z.array(guideCamera.extend({ k: row })).length(frameCount);
const cameraReplay = z.object({ frames: cameras, aspect: z.tuple([z.number(), z.number()]) });

const readCameras = `
const { Matrix, Vector } = await import('mathutils');
const { world_to_camera_view } = await import('bpy_extras.object_utils');
const s = C.scene, r = s.render;
r.resolution_x = params.width;
r.resolution_y = params.height;
r.resolution_percentage = 100;
const frames = Array.from({length: params.frameCount}, (_, index) => {
  s.frame_set(index + 1);
  const deps = C.evaluated_depsgraph_get();
  for (const obj of s.objects) {
    const mod = obj.evaluated_get(deps).modifiers.get('Cloud Points');
    const mirror = mod?.node_group?.interface.items_tree.get('Mirror Enabled');
    if (mirror && mod.properties.inputs[mirror.identifier].value)
      throw new Error('Vista4D does not support the mirror (frame ' + (index + 1) + ')');
  }
  if (s.camera?.name !== 'Working Camera') throw new Error('Expected the approved Working Camera');
  const camera = s.camera.evaluated_get(deps);
  if (camera.data.type !== 'PERSP') throw new Error('Vista4D requires a perspective camera');
  const matrix = Matrix(camera.matrix_world).normalized();
  const project = (x, y) => {
    const world = matrix.matmul(Vector([x, y, -1]));
    const uv = world_to_camera_view(s, camera, world);
    return [uv.x * params.width, (1 - uv.y) * params.height];
  };
  const [cx, cy] = project(0, 0);
  const fx = project(1, 0)[0] - cx, fy = project(0, -1)[1] - cy;
  const data = {};
  for (const key of ['lens', 'sensor_fit', 'sensor_width', 'sensor_height', 'shift_x', 'shift_y',
    'clip_start', 'clip_end']) data[key] = camera.data[key];
  return {pose: Array.from({length: 4}, (_, i) => [...matrix[i]]), k: [fx, fy, cx, cy], data};
});
return {frames, aspect: [r.pixel_aspect_x, r.pixel_aspect_y]};
`;

async function verifyUneditedGuide(
  reference: string,
  guide: string,
  plate: z.infer<typeof picture>,
  guideRaster: z.infer<typeof raster>,
  replay: z.infer<typeof cameraReplay>,
) {
  await renderGuide(
    reference,
    Array.from({ length: frameCount }, (_, i) => i + 1),
    { ...guideRaster, plate, replay: { ...replay, guide: join(guide, "frames") } },
    async () => {},
  );
}

async function checkTarget(shot: string, folder: string, target: string, destination: string) {
  if (!isInside(await realpath(dirname(shot)), await realpath(folder)))
    throw new Error(`Output must be inside the shot directory: ${destination}`);
  const exists = await lstat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (exists) throw new Error(`Output directory already exists: ${destination}`);
}

async function dryRun(shot: string, destination: string) {
  const requested = resolve(destination);
  const name = basename(requested);
  const parent = await realpath(dirname(requested));
  await using output = await open(parent, directoryFlags);
  const folder = fdPath(output);
  const target = join(folder, name);
  await checkTarget(shot, folder, target, destination);
  const staging = await mkdtemp(join(folder, ".vista4d-"));
  try {
    await withVista4dInputs(
      dirname(shot),
      async ({ settings, calibration, scene, reference, plateRaster, plate, guide, masks }) => {
        const guideRaster = raster.parse(await Bun.file(join(guide, "result.json")).json());
        const replay = await withReviewedScene(scene, async (call) => {
          const reply = await call("script_run", {
            ...reviewedScriptSettings,
            code: readCameras,
            params: guideRaster,
          });
          return z.object({ result: cameraReplay }).parse(reply).result;
        });
        if (reference) {
          await verifyGeometry(scene, reference, frameCount);
          await verifyUneditedGuide(reference, guide, plateRaster, guideRaster, replay);
        }
        const child = Bun.spawn(
          ["uv", "run", "--locked", "--offline", "python", "-B", "-m", "src.vista4d.export"],
          {
            cwd: join(import.meta.dir, "../.."),
            stdin: new Blob([
              JSON.stringify({
                settings,
                calibration,
                frames: replay.frames,
                guideRaster,
                plateRaster,
                plate,
                guide,
                masks,
                staging: join(fdPath(output, process.pid), basename(staging)),
                name,
              }),
            ]),
            stdout: "ignore",
            stderr: "pipe",
            signal: AbortSignal.timeout(300_000),
            killSignal: "SIGKILL",
          },
        );
        const [status, error] = await Promise.all([
          child.exited,
          new Response(child.stderr).text(),
        ]);
        if (status !== 0) throw new Error(error.trim() || "Could not write Vista4D inputs.");
      },
    );
    if ((await realpath(folder)) !== parent) throw new Error("Vista4D output parent moved.");
    if (publishDirectory(staging, target) !== 0)
      throw new Error(`Could not publish ${destination}`);
    console.log(join(parent, name));
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

try {
  const [shot, destination, extra] = process.argv.slice(2);
  if (!shot || !destination || extra !== undefined || basename(shot) !== "shot.json") {
    throw new Error("Usage: bun run vista4d <shot.json> <new-output-directory>");
  }
  await dryRun(shot, destination);
} catch (error) {
  console.error(`vista4d: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
