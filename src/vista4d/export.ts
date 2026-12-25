import { lstat, mkdtemp, realpath, rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { z } from "zod";
import { publishDirectory } from "../publish.ts";
import { reviewedScriptSettings, withReviewedScene } from "../scene/coverage.ts";
import { withVista4dInputs } from "../shot/cli.ts";

const frameCount = 49;
const picture = z.object({ width: z.int().positive(), height: z.int().positive() });
const raster = picture.extend({ frameCount: z.literal(frameCount), fps: z.literal(24) });
const row = z.tuple([z.number(), z.number(), z.number(), z.number()]);
const cameras = z
  .array(z.object({ pose: z.tuple([row, row, row, row]), k: row }))
  .length(frameCount);

const readCameras = `
const { Matrix, Vector } = await import('mathutils');
const { world_to_camera_view } = await import('bpy_extras.object_utils');
const s = C.scene, r = s.render;
r.resolution_x = params.width;
r.resolution_y = params.height;
r.resolution_percentage = 100;
return Array.from({length: params.frameCount}, (_, index) => {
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
  return {pose: Array.from({length: 4}, (_, i) => [...matrix[i]]), k: [fx, fy, cx, cy]};
});
`;

async function newTarget(destination: string) {
  const requested = resolve(destination);
  const parent = await realpath(dirname(requested));
  const target = join(parent, basename(requested));
  const exists = await lstat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (exists) throw new Error(`Output directory already exists: ${destination}`);
  return target;
}

async function dryRun(shot: string, destination: string) {
  const target = await newTarget(destination);
  const staging = await mkdtemp(join(dirname(target), ".vista4d-"));
  try {
    await withVista4dInputs(
      dirname(shot),
      async ({ settings, calibration, scene, plateRaster, plate, guide, masks }) => {
        const guideRaster = raster.parse(await Bun.file(join(guide, "result.json")).json());
        const frames = await withReviewedScene(scene, async (call) => {
          const reply = await call("script_run", {
            ...reviewedScriptSettings,
            code: readCameras,
            params: guideRaster,
          });
          return z.object({ result: cameras }).parse(reply).result;
        });
        const child = Bun.spawn(
          ["uv", "run", "--locked", "--offline", "python", "-B", "-m", "src.vista4d.export"],
          {
            cwd: join(import.meta.dir, "../.."),
            stdin: new Blob([
              JSON.stringify({
                settings,
                calibration,
                frames,
                guideRaster,
                plateRaster,
                plate,
                guide,
                masks,
                staging,
                name: basename(target),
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
    if (publishDirectory(staging, target) !== 0)
      throw new Error(`Could not publish ${destination}`);
    console.log(target);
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
