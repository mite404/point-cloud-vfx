import { expect, test } from "bun:test";
import { runBakuScript, type BakuCall } from "./contract.ts";

const limits = { solvedCamera: "Solve", outputDir: "/nonexistent-output", maxRenders: 3 };

function recorder(reply: unknown = {}) {
  const calls: { tool: string; input: unknown }[] = [];
  const call: BakuCall = async (tool, input) => {
    calls.push({ tool, input });
    return reply;
  };
  return { calls, call };
}

test("a misspelled field is refused before Baku is called", async () => {
  const { calls, call } = recorder();
  const result = await runBakuScript("return await camera.project({ frmae: 3 })", {
    call,
    ...limits,
  });
  expect(result).toMatchObject({ ok: false, error: { kind: "InvalidInput" } });
  expect(JSON.stringify(result)).toContain("frmae");
  expect(calls).toEqual([]);
});

test("the solved camera cannot be edited but its working copy can", async () => {
  const { calls, call } = recorder({ result: { lens: 35 } });
  const policy = { call, ...limits };
  const denied = await runBakuScript(
    "return await camera.set({ camera: 'Solve', values: { lens: 35 } })",
    policy,
  );
  expect(denied).toMatchObject({ ok: false, error: { kind: "PermissionDenied" } });
  expect(calls).toEqual([]);

  const allowed = await runBakuScript(
    "return await camera.set({ camera: 'Work', values: { lens: 35 } })",
    policy,
  );
  expect(allowed).toMatchObject({ ok: true, value: { lens: 35 } });
  expect(calls).toHaveLength(1);
});

test.each([
  ["a unit string", { lens: "35mm" }],
  ["a value under Blender's 1 mm minimum", { lens: 0.99 }],
  ["an unknown sensor fit", { sensor_fit: "DIAGONAL" }],
  ["a read-only property", { dof: {} }],
  ["no values", {}],
])("camera.set refuses %s before Baku is called", async (_, values) => {
  const { calls, call } = recorder();
  const result = await runBakuScript(
    `return await camera.set({ camera: 'Work', values: ${JSON.stringify(values)} })`,
    { call, ...limits },
  );
  expect(result).toMatchObject({ ok: false, error: { kind: "InvalidInput" } });
  expect(calls).toEqual([]);
});

const preview = { camera: "Work", frame: 1, name: "a.png", width: 832, height: 480 };

test.each([
  ["a parent traversal", { name: "../a.png" }],
  ["an absolute path", { name: "/tmp/a.png" }],
  ["a width past the target canvas", { width: 1345 }],
  ["a scale that would multiply the size", { percentage: 200 }],
  ["too many samples", { samples: 65 }],
])("render.frame refuses %s before Baku is called", async (_, change) => {
  const { calls, call } = recorder();
  const result = await runBakuScript(
    `return await render.frame(${JSON.stringify({ ...preview, ...change })})`,
    { call, ...limits },
  );
  expect(result).toMatchObject({ ok: false, error: { kind: "InvalidInput" } });
  expect(calls).toEqual([]);
});

test("a render loop stops at its budget even when calls run in parallel", async () => {
  const { calls, call } = recorder();
  const result = await runBakuScript(
    `return await Promise.allSettled([1, 2, 3, 4].map((n) =>
       render.frame({ ...${JSON.stringify(preview)}, name: n + ".png" })))`,
    { call, ...limits },
  );
  expect(calls).toHaveLength(3);
  expect(JSON.stringify(result)).toContain("budget of 3");
});
