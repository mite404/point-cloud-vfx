import json
from graphlib import TopologicalSorter
from pathlib import Path

root = Path(__file__).parent
graph = json.loads((root / "graph.json").read_text())
graph["ref"]["inputs"].update(width=1344, height=768, length=73)
graph["froz"]["inputs"]["assets_dir"] = "/models/meridian/assets"
graph["up_model"] = dict(class_type="UpscaleModelLoader", inputs=dict(model_name="approved_2x.pth"))
graph["up"] = dict(
    class_type="ImageUpscaleWithModel", inputs=dict(upscale_model=["up_model", 0], image=["dec", 0])
)
graph["fit"] = dict(
    class_type="ImageScale",
    inputs=dict(image=["up", 0], upscale_method="lanczos", width=1920, height=1080, crop="center"),
)
graph["review"] = dict(class_type="CreateVideo", inputs=dict(images=["fit", 0], fps=24))
graph["out"] = dict(
    class_type="SaveVideo",
    inputs=dict(video=["review", 0], filename_prefix="proof/1080", format="mp4", codec="h264"),
)


def check(g):
    edges = {k: {v[0] for v in n["inputs"].values() if isinstance(v, list)} for k, n in g.items()}
    assert set(TopologicalSorter(edges).static_order()) == set(g)
    for slot, name in enumerate(("source", "render")):
        video, port = g["ref"]["inputs"][f"ref_videos.ref_video_{slot}"]
        loader, out = g[video]["inputs"]["video"]
        assert port == out == 0 and g[loader]["inputs"]["file"] == f"cond_{name}.mp4"
    assert edges["froz"] == {"ref"} and "froz" in edges["ks"]
    assert edges["save"] == {"mk"} and edges["mk"] == {"dec"}
    assert edges["out"] == {"review"} and edges["review"] == {"fit"}
    assert edges["fit"] == {"up"} and edges["up"] == {"dec", "up_model"}
    assert not any(n["class_type"] == "MeridianGeometry" for n in g.values())


check(graph)
for node, field, bad in [
    ("ref", "ref_videos.ref_video_0", ["fren", 0]),
    ("up", "image", ["missing", 0]),
    ("review", "images", ["dec", 0]),
]:
    broken = json.loads(json.dumps(graph))
    broken[node]["inputs"][field] = bad
    try:
        check(broken)
    except AssertionError:
        continue
    raise AssertionError(node)
print(
    f"{len(graph)} nodes; two ordered video inputs; native and upscaled outputs; "
    "3 negative controls detected. Static only."
)
