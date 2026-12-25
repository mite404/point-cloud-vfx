import { advertisedChoices, type Graph, type NodeSchemas } from "./client.ts";

type Size = { width: number; height: number };
type Crop = Size & { x: number; y: number };
const lanczos = "lanczos";
/** Largest number of frames in one upscale prompt. */
export const maxUpscaleBatch = 4;
const batchBudget = 1024 ** 3;
// ponytail: the model's real scale is unknown until ComfyUI loads it. Read it if 8x models matter.
const assumedModelScale = 4;

/**
 * Counts the frames one prompt can hold within a 1 GiB budget of RGB float buffers.
 *
 * @throws If a single delivery frame exceeds the budget.
 */
export function upscaleBatchSize(plate: Size, crop: Size, model: boolean) {
  // Four plate-sized buffers cover both branches and their scratch space.
  const delivery = plate.width * plate.height * 12 * 4;
  if (delivery > batchBudget)
    throw new Error("A delivery frame exceeds the 1 GiB finishing buffer budget.");
  // ImageUpscaleWithModel holds the enlarged batch twice while it clamps the values.
  const enlarged = model ? crop.width * crop.height * assumedModelScale ** 2 * 12 * 2 : 0;
  return Math.min(maxUpscaleBatch, Math.max(1, Math.floor(batchBudget / (delivery + enlarged))));
}

/** Reports a missing Lanczos option before any frames are sent. */
export function lanczosIssue(nodes: NodeSchemas) {
  if (!advertisedChoices(nodes.ImageScale?.input.required?.upscale_method).includes(lanczos))
    return `ImageScale.upscale_method does not offer ${lanczos}.`;
}

/** Builds one local batch prompt. Both branches use the same unpadded input. */
export function upscaleGraph(
  filenames: string[],
  prefix: string,
  canvas: Size,
  crop: Crop,
  plate: Size,
  model?: string,
): Graph {
  const graph: Graph = {};
  const node = (id: string, class_type: string, inputs: Graph[string]["inputs"]) => {
    graph[id] = { class_type, inputs };
    return [id, 0];
  };
  let batch: ReturnType<typeof node> | undefined;
  for (const [i, image] of filenames.entries()) {
    let frame = node(`load-${i}`, "LoadImage", { image });
    if (crop.width !== canvas.width || crop.height !== canvas.height)
      frame = node(`crop-${i}`, "ImageCrop", { image: frame, ...crop });
    batch = batch ? node(`batch-${i}`, "ImageBatch", { image1: batch, image2: frame }) : frame;
  }
  const scale = Math.min(plate.width / crop.width, plate.height / crop.height);
  const width = Math.max(1, Math.round(crop.width * scale));
  const height = Math.max(1, Math.round(crop.height * scale));
  const save = (id: string, image: ReturnType<typeof node>) => {
    let fit = node(`${id}-fit`, "ImageScale", {
      image,
      width,
      height,
      upscale_method: lanczos,
      crop: "disabled",
    });
    if (width !== plate.width || height !== plate.height) {
      fit = node(`${id}-pad`, "ImageCompositeMasked", {
        destination: node(`${id}-canvas`, "EmptyImage", {
          ...plate,
          batch_size: filenames.length,
          color: 0,
        }),
        source: fit,
        x: Math.floor((plate.width - width) / 2),
        y: Math.floor((plate.height - height) / 2),
        resize_source: false,
      });
    }
    node(id, "SaveImage", { images: fit, filename_prefix: `${prefix}-${id}` });
  };
  save("control", batch!);
  if (model) {
    save(
      "frames",
      node("enlarge", "ImageUpscaleWithModel", {
        image: batch!,
        upscale_model: node("model", "UpscaleModelLoader", { model_name: model }),
      }),
    );
  }
  return graph;
}

/** Converts a finishing prompt to the editable ComfyUI workflow format. */
export function upscaleWorkflow(graph: Graph, schemas: NodeSchemas) {
  const ids = new Map(Object.keys(graph).map((name, index) => [name, index + 1]));
  const links: [number, number, number, number, number, string][] = [];
  const nodes = Object.entries(graph).map(([name, node], index) => {
    const id = ids.get(name)!;
    const schema = schemas[node.class_type]!;
    const fields = { ...schema.input.required, ...schema.input.optional };
    const inputs = [];
    const widgets_values = [];
    for (const [input, field] of Object.entries(fields)) {
      const value = node.inputs[input];
      if (Array.isArray(value)) {
        const [origin, slot] = value as [string, number];
        const type = String(field[0]);
        const link = links.length + 1;
        links.push([link, ids.get(origin)!, slot, id, inputs.length, type]);
        inputs.push({ name: input, type, link });
      } else if (value !== undefined) widgets_values.push(value);
    }
    return {
      id,
      type: node.class_type,
      order: index,
      mode: 0,
      flags: {},
      pos: [40 + (index % 5) * 350, 40 + Math.floor(index / 5) * 300],
      size: [310, 230],
      inputs,
      widgets_values,
      properties: { "Node name for S&R": node.class_type },
      outputs: (schema.output ?? []).map((type, slot_index) => ({
        name: type,
        type,
        slot_index,
        links: [] as number[],
      })),
    };
  });
  for (const [link, origin, slot] of links) nodes[origin - 1]!.outputs[slot]!.links.push(link);
  return {
    version: 0.4,
    last_node_id: nodes.length,
    last_link_id: links.length,
    nodes,
    links,
    groups: [],
    config: {},
    extra: {},
  };
}
