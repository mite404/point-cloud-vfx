import { expect, test } from "bun:test";

test("the shot runner publishes a portable scene with a pixel-aligned keyed camera", async () => {
  const child = Bun.spawn(
    ["uv", "run", "--locked", "--offline", "python", "-B", "-m", "src.scene.scene_test"],
    { stdout: "inherit", stderr: "pipe" },
  );
  const [exit, error] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  expect(error).toBe("");
  expect(exit).toBe(0);
}, 180_000);

test("Vista4D exports both padded canvases with masks and the evaluated camera", async () => {
  const child = Bun.spawn(
    ["uv", "run", "--locked", "--offline", "python", "-B", "-m", "src.vista4d.export_test"],
    { stderr: "pipe" },
  );
  const [exit, error] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  expect(error).toBe("");
  expect(exit).toBe(0);
}, 420_000);

test("working camera moves, frame coverage and guide approval survive reopening", async () => {
  const child = Bun.spawn(
    ["uv", "run", "--locked", "--offline", "python", "-B", "-m", "src.scene.reshoot_test"],
    { stderr: "pipe" },
  );
  const [exit, error] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  expect(error).toBe("");
  expect(exit).toBe(0);
}, 180_000);

test("approved guide passes preserve colour and occlusion and resume by frame", async () => {
  const child = Bun.spawn(
    ["uv", "run", "--locked", "--offline", "python", "-B", "-m", "src.render.guide_test"],
    { stderr: "pipe" },
  );
  const [exit, error] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  expect(error).toBe("");
  expect(exit).toBe(0);
}, 180_000);

test("regional repair tracks moving sign and edge pixels and rejects plate occlusion", async () => {
  const child = Bun.spawn(
    ["uv", "run", "--locked", "--offline", "python", "-B", "-m", "src.repair.repair_test"],
    { stderr: "pipe" },
  );
  const [exit, error] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  expect(error).toBe("");
  expect(exit).toBe(0);
}, 10_000);
