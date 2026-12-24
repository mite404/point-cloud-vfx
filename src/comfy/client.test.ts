import { expect, test } from "bun:test";
import { comfyClient, graphIssues } from "./client.ts";

const nodes = {
  LoadImage: {
    input: { required: { image: [["example.png"], { image_upload: true }] } },
    output: ["IMAGE", "MASK"],
  },
  SaveImage: { input: { required: { images: ["IMAGE"], filename_prefix: ["STRING"] } } },
};

test("graph validation names an unset required input", () => {
  expect(graphIssues(nodes, { save: { class_type: "SaveImage", inputs: {} } })).toContain(
    "Missing required input SaveImage.images",
  );
});

test("required autogrow groups respect the minimum number of generated slots", () => {
  const graph = {
    source: { class_type: "LoadImage", inputs: { image: "example.png" } },
    sink: { class_type: "Collect", inputs: {} },
  };
  const schemas = (min: number) => ({
    ...nodes,
    Collect: {
      input: {
        required: {
          items: [
            "COMFY_AUTOGROW_V3",
            {
              template: {
                min,
                max: 3,
                prefix: "image_",
                input: { required: { image: ["IMAGE"] } },
              },
            },
          ],
        },
      },
    },
  });
  expect(graphIssues(schemas(0), graph)).toEqual([]);
  expect(graphIssues(schemas(1), graph)).toContain("Missing required input Collect.items");
  expect(
    graphIssues(schemas(1), {
      ...graph,
      sink: { class_type: "Collect", inputs: { "items.image_0": ["source", 0] } },
    }),
  ).toEqual([]);
  expect(
    graphIssues(schemas(1), {
      ...graph,
      sink: { class_type: "Collect", inputs: { "items.image_3": ["source", 0] } },
    }),
  ).toContain("Missing required input Collect.items");
});

const otherOutput = {
  status: { status_str: "success", completed: true },
  outputs: { "2": { images: [{ filename: "other.png", subfolder: "", type: "output" }] } },
};
const wrongPixels = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAAAAAAAAQCEeRdzAAAAE0lEQVR4nGP4z8DAAMIM/zmlAwAalQNySr5tzgAAAABJRU5ErkJggg==",
  "base64",
);
const transparentPixels = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAACXBIWXMAAAAAAAAAAQCEeRdzAAAAFElEQVR4nGP4zwAEYAJIckoHMgAAJAYDc4Oc9QoAAAAASUVORK5CYII=",
  "base64",
);
const pixelOverrides: Record<string, Uint8Array<ArrayBuffer>> = {
  "wrong pixels": wrongPixels,
  "same RGB with transparent alpha": transparentPixels,
};

test.each([
  ["missing node", /LoadImage/, ["GET /object_info"]],
  ["rejected prompt", /prompt.*400/i, ["GET /object_info", "POST /upload/image", "POST /prompt"]],
  [
    "execution error",
    /execution failed/i,
    ["GET /object_info", "POST /upload/image", "POST /prompt", "GET /history/ours"],
  ],
  ["timeout", /timed out/i, []],
  ["wrong pixels", /pixel/i, []],
  ["same RGB with transparent alpha", /pixel/i, []],
  ["oversize chunked body", /exceeds.*byte/i, []],
  ["oversize PNG header", /must be a 2 × 2 PNG/i, []],
  ["success", null, []],
] as const)("image transport: %s", async (scenario, error, expectedRequests) => {
  const requests: string[] = [];
  let image: Blob | undefined;
  let prefix: string;
  let polls = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      requests.push(`${request.method} ${url.pathname}`);
      switch (url.pathname) {
        case "/object_info":
          return Response.json(
            scenario === "missing node" ? { SaveImage: nodes.SaveImage } : nodes,
          );
        case "/upload/image": {
          const file = (await request.formData()).get("image");
          if (!(file instanceof File)) throw new Error("Missing generated image");
          image = file;
          return Response.json({ name: file.name, type: "input", subfolder: "" });
        }
        case "/prompt": {
          const { prompt } = (await request.json()) as {
            prompt: Record<string, { class_type: string; inputs: { filename_prefix: string } }>;
          };
          expect(Object.values(prompt).map((node) => node.class_type)).toEqual([
            "LoadImage",
            "SaveImage",
          ]);
          prefix = prompt["2"]!.inputs.filename_prefix;
          return promptReply(scenario === "rejected prompt");
        }
        case "/history/ours":
          return historyReply(scenario, ++polls, `${prefix}_00001_.png`);
        case "/view":
          expect(url.searchParams.get("filename")).toBe(`${prefix}_00001_.png`);
          expect(url.searchParams.get("type")).toBe("output");
          return viewReply(scenario, image!);
        default:
          return new Response(null, { status: 404 });
      }
    },
  });
  try {
    const client = comfyClient(server.url.href);
    const info = await client.nodes();
    const proof = client.roundtrip(info, scenario === "timeout" ? 500 : 5000);
    if (error) await expect(proof).rejects.toThrow(error);
    else expect(await proof).toMatchObject({ promptId: "ours", width: 2, height: 2 });
    if (expectedRequests.length) expect(requests).toEqual(expectedRequests.slice());
    else if (scenario === "timeout") {
      expect(requests).toContain("GET /history/ours");
      expect(requests).not.toContain("GET /view");
    } else {
      expect(requests.slice(-3)).toEqual(["GET /history/ours", "GET /history/ours", "GET /view"]);
    }
  } finally {
    await server.stop(true);
  }
});

async function viewReply(scenario: string, image: Blob) {
  if (scenario === "oversize PNG header") {
    const header = new Uint8Array(await image.arrayBuffer());
    new DataView(header.buffer).setUint32(16, 4096);
    return new Response(header);
  }
  if (scenario === "oversize chunked body") {
    return new Response(
      new ReadableStream({
        async start(controller) {
          controller.enqueue(new Uint8Array(await image.arrayBuffer()));
          controller.enqueue(new Uint8Array(64 * 1024));
          controller.close();
        },
      }),
    );
  }
  return new Response(pixelOverrides[scenario] ?? image);
}

function promptReply(rejected: boolean) {
  return rejected
    ? Response.json(
        { error: { type: "prompt_outputs_failed_validation" }, node_errors: {} },
        { status: 400 },
      )
    : Response.json({ prompt_id: "ours", number: 0, node_errors: {} });
}

function historyReply(scenario: string, polls: number, filename: string) {
  if (scenario === "execution error") {
    return Response.json({
      ours: { status: { status_str: "error", completed: false }, outputs: {} },
    });
  }
  if (polls === 1 || scenario === "timeout") return Response.json({ other: otherOutput });
  return Response.json({
    other: otherOutput,
    ours: {
      ...otherOutput,
      outputs: { "2": { images: [{ filename, subfolder: "", type: "output" }] } },
    },
  });
}

test("rejects non-loopback URLs and does not follow HTTP redirects", async () => {
  expect(() => comfyClient("http://192.0.2.1:8188")).toThrow(/loopback/i);
  const requests: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      requests.push(new URL(request.url).pathname);
      return Response.redirect(new URL("/never", request.url));
    },
  });
  try {
    await expect(comfyClient(server.url.href).nodes()).rejects.toThrow();
    expect(requests).toEqual(["/object_info"]);
  } finally {
    await server.stop(true);
  }
});

test.skipIf(!process.env.COMFYUI_URL)(
  "real ComfyUI returns the generated pixels by prompt ID",
  async () => {
    const client = comfyClient(process.env.COMFYUI_URL!);
    const proof = await client.roundtrip(await client.nodes());
    expect(proof).toMatchObject({ promptId: expect.any(String), width: 2, height: 2 });
  },
  20_000,
);
