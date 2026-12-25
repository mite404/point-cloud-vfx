import { advertisedChoices, type Graph, type NodeSchemas } from "./client.ts";

type Size = { width: number; height: number };
type Crop = Size & { x: number; y: number };
const lanczos = "lanczos";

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
