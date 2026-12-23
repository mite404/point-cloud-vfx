import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bakuSession } from "./cli.ts";
import { runBakuScript, type BakuPolicy } from "./contract.ts";

const call = bakuSession(`contract-test-${process.pid}`);
let outputDir: string;
let policy: BakuPolicy;

const SOLVE = `
const data = D.cameras.new("Solve"), solve = D.objects.new("Solve", data);
C.scene.collection.objects.link(solve);
for (const [frame, x, lens] of [[1, 0, 35], [73, 2, 40]]) {
  solve.location = [x, -6, 1]; solve.keyframe_insert("location", { frame });
  data.lens = lens; data.keyframe_insert("lens", { frame });
}
const linked = solve.copy(); linked.name = "Linked"; C.scene.collection.objects.link(linked);
return true;`;
const READ = `
const read = (name) => { const ob = D.objects.get(name); return [ob.location.x, ob.data.lens]; };
return [1, 37, 73].map((frame) => { C.scene.frame_set(frame); return params.names.map(read); });`;

async function read(...names: string[]) {
  const reply = await call("script_run", { code: READ, params: { names } });
  return (reply as { result: number[][][] }).result; // → [frame][camera][x, lens]
}

beforeAll(async () => {
  outputDir = await mkdtemp(join(tmpdir(), "baku-live-"));
  policy = { call, solvedCamera: "Solve", outputDir, maxRenders: 5 };
  await call("script_run", { code: SOLVE });
});
afterAll(async () => {
  await call("session_shutdown", {}).catch(() => {});
  await rm(outputDir, { recursive: true, force: true });
});

test("a lens change holds on the working copy and leaves the keyed solve alone", async () => {
  const before = await read("Solve");
  const result = await runBakuScript(
    `await camera.duplicate({ from: "Solve", to: "Work" });
     return await camera.set({ camera: "Work", values: { lens: 85 } });`,
    policy,
  );
  expect(result).toMatchObject({ ok: true, value: { lens: 85 } });
  expect(await read("Solve")).toEqual(before);
  const work = (await read("Work")).map(([camera]) => camera!);
  expect(work.map(([, lens]) => lens)).toEqual([85, 85, 85]);
  expect(work.map(([x]) => x)).toEqual(before.map(([camera]) => camera![0]));
});

test("a camera that shares the solve's data is refused", async () => {
  const before = await read("Solve");
  const result = await runBakuScript(
    `return await camera.set({ camera: "Linked", values: { lens: 85 } })`,
    policy,
  );
  expect(result).toMatchObject({ ok: false, error: { kind: "BakuError" } });
  expect(JSON.stringify(result)).toContain("shares data with the solved camera");
  expect(await read("Solve")).toEqual(before);
});

test("a preview renders into the output directory and is never overwritten", async () => {
  const render = `return await render.frame({
    camera: "Solve", frame: 1, name: "solve-0001.png", width: 160, height: 90 })`;
  const first = await runBakuScript(render, policy);
  expect(first).toMatchObject({ ok: true });
  const path = join(outputDir, "solve-0001.png");
  const png = new DataView(await Bun.file(path).arrayBuffer());
  expect([png.getUint32(16), png.getUint32(20)]).toEqual([160, 90]);
  const hash = Bun.hash(await Bun.file(path).arrayBuffer());

  const second = await runBakuScript(render, policy);
  expect(second).toMatchObject({ ok: false, error: { kind: "PermissionDenied" } });
  expect(Bun.hash(await Bun.file(path).arrayBuffer())).toBe(hash);
  expect(await readdir(outputDir)).toEqual(["solve-0001.png"]);
}, 60_000);
