import hashlib
import json
import os
import shutil
import subprocess
import uuid
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

import cv2
import numpy as np

from src.cloud import scene_test as fixture
from src.scene.inputs import describe

SIZES = [(160, 90), (90, 160), (120, 90), (90, 90), (140, 60), (60, 140)]
PREVIEW_CAP = 1_000_000
LENSES = (fixture.K, (40.5, np.nextafter(np.float32(55.5), np.float32(np.inf)), 21.75, 12.5))
LANDMARKS = np.array([[x, y, z] for x in (-0.8, 0.4) for y in (-0.5, 0.2) for z in (2.8, 6.5)])
ANCHOR = dict(
    distance=dict(fromPoint=[0, 0, 0], toPoint=[0, 0, 2], metres=3),
    ground=dict(origin=[0, 1, 0], normal=[0, -3, 4]),
)
INSPECT = """
const { world_to_camera_view } = await import('bpy_extras.object_utils');
const { Vector } = await import('mathutils');
const s = C.scene, camera = D.objects.get('Source Camera'), r = s.render;
const bg = camera.data.background_images.values()[0];
const cloud = (o) => {
  const m = o.data;
  const color = m.color_attributes.get('color').data[0];
  return [m.vertices.length, [...m.vertices[0].co], [...color.color],
          m.attributes.get('source_frame').data[0].value];
};
const subjects = D.objects.values().filter(o => o.name.startsWith('Subject '));
const frames = params.frames.map((f) => {
  s.frame_set(f);
  return {
    origin: [...camera.location], aspect: r.pixel_aspect_y / r.pixel_aspect_x,
    source: cloud(subjects[f - 1]),
    pixels: params.landmarks.map(p => {
      const q = world_to_camera_view(s, camera, Vector(p));
      return [q.x * r.resolution_x, (1 - q.y) * r.resolution_y];
    }),
  };
});
return {size:[r.resolution_x, r.resolution_y, r.resolution_percentage],
        range:[s.frame_start, s.frame_end], rate:r.fps / r.fps_base,
        locked:[...camera.lock_location, ...camera.lock_rotation, ...camera.lock_scale],
        plate:[camera.data.show_background_images, bg.source, bg.frame_method,
               bg.clip.filepath, [...bg.clip.size], bg.clip.frame_duration, bg.clip.frame_start,
               bg.clip.frame_offset],
        set:cloud(D.objects.get('Set')), frames, units:s.unit_settings.system,
        raw:D.meshes.values().reduce((total, mesh) => total + mesh.vertices.length, 0)};
"""
EVALUATE = """
const group = D.node_groups.get('Cloud Points');
if (!group) throw new Error('Saved scene has no Cloud Points modifier group');
const { Matrix, Vector } = await import('mathutils');
const set = D.objects.get('Set'), subject = D.objects.get('Subject');
function setting(obj, name, value, frame) {
  const socket = group.interface.items_tree.values().find(item => item.name === name);
  if (!socket) throw new Error('Missing Cloud Points setting: ' + name);
  const property = obj.modifiers.get('Cloud Points').properties.inputs[socket.identifier];
  property.value = value;
  if (frame && !obj.keyframe_insert(property.path_from_id('value'), {frame}))
    throw new Error('Could not keyframe ' + name);
  obj.update_tag();
}
for (const obj of [set, subject]) {
  if (params.density) setting(obj, 'Density', params.density);
  if (params.radius) setting(obj, 'Radius', params.radius);
  if (params.filter !== undefined) setting(obj, 'Edge Filter', params.filter);
}
if (params.frame) setting(subject, 'Frame', params.frame);
const clouds = [set, subject];
if (params.duplicate) {
  setting(subject, 'Mirror Enabled', true);
  const duplicate = subject.copy();
  duplicate.data = subject.data.copy();
  C.scene.collection.objects.link(duplicate);
  duplicate.location = [1, 0, 0.5];
  clouds.push(duplicate);
}
if (params.mirror) {
  const plane = D.objects.get('Mirror Plane');
  if (!plane) throw new Error('Saved scene has no Mirror Plane');
  if (params.mirror === 'geometry') {
    plane.location = [-4, 2.5, 3];
    plane.rotation_euler = [0, params.upright ? Math.PI/2 : Math.acos(2/3), Math.atan2(2, 1)];
    subject.location = params.secondBounce ? [13/9, 26/9, 35/9] : [1, 2, 3];
    subject.rotation_euler = [0, 0, Math.PI/2];
    subject.scale = [2, 3, 0.5];
    for (const [frame, enabled] of [[1, false], [2, true], [4, true], [5, false]])
      setting(subject, 'Mirror Enabled', enabled && !params.setOnly, frame);
    const endDistance = params.secondBounce || params.upright ? 2 : 0.8;
    for (const [frame, distance] of [[2, 0.25], [4, endDistance]])
      setting(subject, 'Mirror Reveal Distance', distance, frame);
    if (params.setOnly) setting(set, 'Mirror Enabled', true);
    if (params.withoutMirror) {
      const mirror = group.nodes.values().find(n => n.node_tree?.name === 'Point Mirror');
      const incoming = group.links.values().find(l => l.to_node.name === mirror.name &&
                                                      l.to_socket.name === 'Geometry');
      const outgoing = group.links.values().find(l => l.from_node.name === mirror.name);
      group.links.new(incoming.from_socket, outgoing.to_socket);
    }
    if (params.localSpace) {
      const mirror = D.node_groups.get('Point Mirror');
      const world = mirror.nodes.values().find(n => n.label === 'Cloud to World');
      mirror.links.remove(mirror.links.values().find(l => l.to_node.name === world.name &&
                                                         l.to_socket.name === 'Transform'));
    }
  } else {
    const camera = C.scene.camera;
    camera.animation_data_clear();
    camera.data.animation_data_clear();
    camera.location = [0, 0, 0];
    camera.rotation_mode = 'XYZ';
    camera.rotation_euler = [Math.PI/2, 0, 0];
    camera.data.lens = 36;
    camera.data.shift_x = camera.data.shift_y = 0;
    C.scene.render.pixel_aspect_x = C.scene.render.pixel_aspect_y = 1;
    const mesh = set.data;
    mesh.vertices.add(1);
    for (const [i, co] of [[0, [-1.5, 4, 0]], [1, [-0.8, 8, 0]]]) {
      mesh.vertices[i].co = co;
      mesh.color_attributes.get('color').data[i].color_srgb = i === 0 ? [0,0,1,1] : [0,1,0,1];
    }
    mesh.update();
    const performer = D.objects.get('Subject 00000').data;
    // At frame 2 the reflection sits just above and behind the reflected rail.
    performer.vertices[0].co = [-1.76, 4.026, 0.18];
    performer.color_attributes.get('color').data[0].color_srgb = [1,0,0,1];
    performer.update();
    plane.rotation_euler = [0, Math.PI/2, Math.PI/4];
    for (const [frame, x] of [[1, 2.7], [2, 3.5], [3, 4.5]]) {
      plane.location = [x, 0, 0];
      plane.keyframe_insert('location', {frame});
    }
    setting(subject, 'Mirror Enabled', true);
    setting(set, 'Mirror Enabled', params.mirror === 'both');
  }
}
if (params.render) return true;

// Baku does not expose evaluated point clouds directly; convert only for inspection.
const link = group.links.values().find(l => l.to_node.type === 'GROUP_OUTPUT');
const {from_socket:previous, to_socket:output} = link;
const vertices = group.nodes.new('GeometryNodePointsToVertices');
group.links.new(previous, vertices.inputs[0]);
group.links.new(vertices.outputs[0], output);
if (params.trails) {
  const selection = group.nodes.values().find(n => n.bl_idname === 'GeometryNodeSeparateGeometry');
  group.links.remove(group.links.values().find(l =>
    l.to_node.name === selection.name && l.to_socket.name === 'Selection'));
  selection.inputs['Selection'].default_value = true;
}
const frames = params.frames.map(f => {
  C.scene.frame_set(f);
  const deps = C.evaluated_depsgraph_get();
  return clouds.map(obj => {
    const mesh = obj.evaluated_get(deps).data;
    const length = Math.min(mesh.vertices.length, 8);
    return [mesh.vertices.length, ...Array.from({length}, (_, i) => [
      [...mesh.vertices[i].co],
      [...mesh.color_attributes.get('color').data[i].color],
      mesh.attributes.get('source_frame').data[i].value,
      ...(params.mirror || params.duplicate ? [mesh.attributes.get('is_subject').data[i].value,
        [...Matrix(obj.matrix_world).matmul(Vector(mesh.vertices[i].co))]] : [])
    ])];
  });
});
return {frames, groups:D.node_groups.values().filter(n => n.name.startsWith('Cloud Points')).length,
        materials:D.materials.values().filter(m => m.name.startsWith('Cloud Emission')).length,
        objects:D.objects.values().length};
"""


def command(args, data=None):
    response = subprocess.run(args, input=data, text=True, capture_output=True, check=False)
    assert response.returncode == 0, f"{args[:5]}: {response.stderr or response.stdout}"
    return json.loads(response.stdout)


def shot(root, verb, stage):
    return command(["bun", "src/shot/cli.ts", verb, str(root), stage])


def ba(session, tool, **params):
    return command(["ba", "--session", session, tool, "--json", "-"], json.dumps(params))


def evaluate_scene(session, scene, **params):
    # After EVALUATE edits the node group, Baku 0.7.5 can misread modifier inputs or crash, even
    # after rollback or session.open. Only a new session is safe.
    result = ba(session, "script.run", code=EVALUATE, params=params)["result"]
    ba(session, "session.shutdown")
    ba(session, "session.open", path=str(scene))
    return result


def seed(root, stage, names):
    manifest = json.loads((root / "shot.json").read_text())
    record = shot(root, "plan", stage)["stages"][stage]
    run_id = str(uuid.uuid4())
    out = root / ".shot" / f"{stage}-{run_id}"
    out.parent.mkdir(exist_ok=True)
    (root / stage).rename(out)
    hashes = []
    for name in names:
        path = out / name
        if not path.exists():
            path.parent.mkdir(exist_ok=True)
            path.write_text("unused by scene stage")
        hashes.append(hashlib.sha256(path.read_bytes()).hexdigest())
    manifest.setdefault("verified", {})[stage] = dict(
        id=run_id,
        inputHash=record["inputHash"],
        outputHash=hashlib.sha256(json.dumps(hashes, separators=(",", ":")).encode()).hexdigest(),
        verifiedAt="2026-12-24T00:00:00Z",
    )
    (root / "shot.json").write_text(json.dumps(manifest))
    return out


def inputs(root, width, height, count, anchor, oversized, lenses=None, markers=False):
    root.mkdir()
    views = [fixture.VIEWS[i % 2] for i in range(count)]
    if lenses is None:
        lenses = [LENSES[i % 2] for i in range(count)]
    with patch.multiple(fixture, PW=width, PH=height, VIEWS=views):
        scenes = []
        for i, lens in enumerate(lenses):
            with patch.object(fixture, "K", lens):
                scene = fixture.scene(i % 2)
            scene[-1][..., 1] = 128  # A midtone exposes a BT.709/sRGB mix-up in either layer.
            scenes.append(scene)
        fixture.write_inputs(root, scenes)
        path = root / "solve/cameras.npz"
        with np.load(path) as cameras:
            poses = cameras["cam_c2w"]
        np.savez(path, cam_c2w=poses, intrinsics=np.asarray(lenses, dtype=np.float32))
        (root / "cloud").mkdir()
        assert not fixture.run_worker(root, root / "cloud", "full").strip()
    if markers:
        path = root / "cloud/result.json"
        record = json.loads(path.read_text())
        for i, (_, _, _, _, matte, _) in enumerate(scenes):
            y, x = next(
                (y, x)
                for y, x in np.argwhere(matte[1:-1, 1:-1]) + 1
                if matte[y - 1 : y + 2, x - 1 : x + 2].all()
            )
            ey, ex = np.argwhere(matte)[0]
            prefix = root / "cloud/subject" / f"{i:05}"
            np.save(f"{prefix}-xyz.npy", np.array([[0, 0, 2], [0.5, 0, 2]], dtype="<f4"))
            np.save(f"{prefix}-rgb.npy", np.array([[30 + 3 * i, 0, 0], [0, 255, 0]], np.uint8))
            np.save(f"{prefix}-source.npy", np.array([[i, x, y], [i, ex, ey]], dtype="<u4"))
        for kind in ("xyz", "rgb", "source"):
            file = root / "cloud" / f"set-{kind}.npy"
            np.save(file, np.load(file)[:1])
        path.write_text(json.dumps(record | dict(setCount=1, subjectCounts=[2] * count)))
    if oversized:
        # The set and each subject fit alone, but together they exceed the budget.
        for prefix in ("set", "subject/00000", "subject/00001"):
            for kind in ("xyz", "rgb", "source"):
                path = root / "cloud" / f"{prefix}-{kind}.npy"
                rows = np.resize(np.load(path), (400_000, 3))
                if kind == "xyz":
                    rows[1:] = [0, 0, -2]  # Budget fillers are behind the camera.
                    if prefix == "subject/00000":
                        rows[[1, 5]] = [[0, 0, 2], [0.65, 0, 2]]
                if kind == "rgb" and prefix == "subject/00000":
                    rows[[1, 5]] = [[255, 0, 0], [0, 255, 0]]
                np.save(path, rows)
        path = root / "cloud/result.json"
        path.write_text(
            json.dumps(
                json.loads(path.read_text())
                | dict(setCount=400_000, subjectCounts=[400_000, 400_000])
            )
        )
    (root / "prepare").mkdir()
    shutil.copyfile(root / "plate.mov", root / "take.mov")
    (root / "plate.mov").rename(root / "prepare/plate.mov")
    (root / "shot.json").write_text(
        json.dumps(
            dict(version=1, source="take.mov", conform=dict(startSeconds=0, frameCount=count))
            | ({"scene": ANCHOR} if anchor else {})
        )
    )
    seed(root, "prepare", ["result.json", "plate.mov", "contact-sheet.jpg"])
    frames = [f"{i:05}" for i in range(count)]
    seed(
        root,
        "solve",
        [
            "result.json",
            "solve.log",
            "video.mp4",
            "cameras.npz",
            *[f"depths/{i}.exr" for i in frames],
        ],
    )
    seed(
        root,
        "masks",
        [
            "result.json",
            *[f"{layer}/{i}.png" for layer in ("subject", "sky", "overlays") for i in frames],
        ],
    )
    prefixes = ["set", *[f"subject/{i}" for i in frames]]
    cloud = seed(
        root,
        "cloud",
        ["result.json", *[f"{p}-{k}.npy" for p in prefixes for k in ("xyz", "rgb", "source")]],
    )
    return views, lenses, cloud.name


def world(points, anchor):
    x, y, z = np.asarray(points).T
    if anchor:
        return np.array([x, 0.8 * (y - 1) + 0.6 * z, -0.6 * (y - 1) + 0.8 * z]).T * 1.5
    return np.array([x, z, -y]).T


def check_scene(work, session, width, height, count, anchor):
    root = work / f"{width}x{height}"
    oversized = (width, height) == (140, 60)
    views, lenses, cloud_name = inputs(root, width, height, count, anchor, oversized)
    before = shot(root, "plan", "guide")["stages"]["guide"]["inputHash"]
    built = shot(root, "run", "scene")["stages"]["scene"]
    assert built["state"] == "verified"
    assert shot(root, "plan", "cloud")["stages"]["cloud"]["state"] == "verified"
    assert shot(root, "plan", "guide")["stages"]["guide"]["inputHash"] != before
    report = root / built["output"]
    result = json.loads(report.read_text())
    assert result["scale"]["units"] == ("metres" if anchor else "relative")
    assert result["scale"].get("metresPerUnit") == (1.5 if anchor else None)
    scene = report.with_name("camera.blend")
    assert shot(root, "run", "scene")["stages"]["scene"]["output"] == built["output"]
    if count == 73:
        edited = scene.read_bytes() + b"artist edit sentinel"
        scene.write_bytes(edited)
        rebuilt = shot(root, "run", "scene")["stages"]["scene"]["output"]
        assert rebuilt != built["output"] and scene.read_bytes() == edited
        report = root / rebuilt
    moved = work / f"moved-{width}x{height}"
    shutil.copytree(root, moved)
    shutil.rmtree(root)
    scene = moved / report.relative_to(root).with_name("camera.blend")
    cloud = moved / ".shot" / cloud_name
    ba(session, "session.open", path=str(scene))
    indices = list(range(count))
    visits = indices + ([36, 0] if count == 73 else [0])
    params = dict(landmarks=world(LANDMARKS, anchor).tolist())

    def inspect(indices, **overrides):
        return ba(
            session,
            "script.run",
            code=INSPECT,
            params=params
            | overrides
            | {
                "frames": [i + 1 for i in indices],
            },
        )["result"]

    # Keep each reply below the Baku inline result limit, without reopening between visits.
    batches = [inspect(visits[start : start + 16]) for start in range(0, len(visits), 16)]
    result = batches[0]
    assert result["raw"] <= PREVIEW_CAP, f"{result['raw']} source vertices resident in Auto"
    saved_frames = [frame for batch in batches for frame in batch["frames"]]
    assert result["size"] == [width, height, 100]
    assert result["range"] == [1, count] and result["rate"] == 24
    assert all(result["locked"])
    assert result["plate"] == [
        True,
        "MOVIE_CLIP",
        "STRETCH",
        "//plate.mov",
        [width, height],
        count,
        1,
        0,
    ], result["plate"]
    assert result["units"] == ("METRIC" if anchor else "NONE")
    plate = subprocess.check_output(
        [
            "ffmpeg",
            "-v",
            "error",
            "-i",
            str(scene.with_name("plate.mov")),
            "-vf",
            "scale=in_color_matrix=bt709:in_range=tv",
            "-f",
            "rawvideo",
            "-pix_fmt",
            "rgb24",
            "pipe:",
        ]
    )
    pictures = np.frombuffer(plate, np.uint8).reshape(count, height, width, 3)

    def points(data, prefix):
        xyz, rgb, source = fixture.read_cloud(cloud / prefix)
        assert 0 < data[0] < len(xyz) if oversized else data[0] == len(xyz)
        np.testing.assert_allclose(data[1], world(xyz[0], anchor), atol=2e-6)
        frame, x, y = source[0]
        code = pictures[frame, y + fixture.DY, x + fixture.DX]
        np.testing.assert_array_equal(rgb[0], code)
        assert 120 <= code[1] <= 136
        linear = [v / 4.5 if v < 0.081 else ((v + 0.099) / 1.099) ** (20 / 9) for v in code / 255]
        np.testing.assert_allclose(data[2], [*linear, 1], atol=0.0045, rtol=0, err_msg=prefix)
        assert data[3] == frame

    points(result["set"], "set")
    expected = []
    for (angle, origin), (fx, fy, cx, cy) in zip(views, lenses, strict=True):
        x, y, z = fixture.turn(LANDMARKS - origin, -angle).T
        expected.append(
            np.column_stack((fx * x / z + cx + fixture.DX, fy * y / z + cy + fixture.DY))
        )
    errors = np.linalg.norm(
        np.asarray([f["pixels"] for f in saved_frames[:count]]) - expected, axis=2
    )
    assert errors.max() <= 0.5, errors
    print(
        f"{width}x{height}: median {np.median(errors):.6f} px, "
        f"p95 {np.percentile(errors, 95):.6f} px, "
        f"worst {errors.max():.6f} px (frame {indices[np.argmax(errors) // len(LANDMARKS)] + 1})",
        flush=True,
    )
    subjects = [frame["source"][0] for frame in saved_frames[:count]]
    assert result["raw"] == result["set"][0] + sum(subjects)
    record = json.loads(scene.with_name("result.json").read_text())
    assert record["preview"] == dict(setCount=result["set"][0], subjectCounts=subjects)
    if oversized:

        def evaluated(**settings):
            return evaluate_scene(session, scene, frames=[1, 2], **settings)["frames"]

        cache = scene.with_name("cloud-full")
        hidden = cache.rename(scene.with_name("hidden-cache"))
        try:
            assert shot(moved, "plan", "scene")["stages"]["scene"]["state"] == "stale"
            preview = evaluated()
        finally:
            hidden.rename(cache)
        full = evaluated(density="Full")
        assert [pair[0][0] for pair in preview] == [record["preview"]["setCount"]] * 2
        assert [pair[1][0] for pair in preview] == record["preview"]["subjectCounts"]
        assert preview[0][0][0] + sum(pair[1][0] for pair in preview) == PREVIEW_CAP
        for reduced, dense in zip(preview, full, strict=True):
            for a, b in zip(reduced, dense, strict=True):
                assert a[0] < b[0] == 400_000
                assert a[1][0] == b[1][0] and a[1][2] == b[1][2], (a[1], b[1])
                np.testing.assert_allclose(a[1][1], b[1][1], atol=1e-6)
        assert full[0][1][2][1] == [1, 0, 0, 1]
        assert [0, 1, 0, 1] not in [pt[1] for pt in preview[0][1][1:]]
        assert full[0][1][6][1] == [0, 1, 0, 1]

        ba(session, "session.open", path=str(scene))

        def marker_render(name, **settings):
            ba(
                session,
                "script.run",
                code=EVALUATE,
                params=dict(render=True, radius=0.12) | settings,
            )
            path = moved / f"{name}.png"
            ba(session, "render.frame", path=str(path), frame=1, samples=8, attach="none")
            loaded = cv2.imread(str(path))
            assert loaded is not None
            image = loaded.astype(np.int16)
            blue, green, red = image.transpose(2, 0, 1)
            fx, _, cx, cy = fixture.K
            x, y = round(cx + fixture.DX + fx * 0.65 / 2), round(cy + fixture.DY)
            roi = np.s_[y - 3 : y + 4, x - 3 : x + 4]
            return red > np.maximum(blue, green) + 64, (green > np.maximum(blue, red) + 64)[roi]

        auto_red, auto_green = marker_render("auto")
        preview_red, preview_green = marker_render("preview", density="Preview")
        assert auto_green.any() and not preview_green.any(), (
            "Auto did not load the full-only marker at its projected pixel"
        )
        assert auto_red.any() and np.array_equal(auto_red, preview_red), (
            "preview moved the landmark"
        )
    for i, saved in zip(visits, saved_frames, strict=True):
        assert np.linalg.norm(saved["pixels"] - expected[i], axis=1).max() <= 0.5
        np.testing.assert_allclose(saved["origin"], world(views[i][1], anchor), atol=2e-6)
        assert abs(saved["aspect"] - lenses[i][0] / lenses[i][1]) < 1e-6
        points(saved["source"], f"subject/{i:05}")

    if count == 73:
        wrong = (world(LANDMARKS, anchor) * [-1, 1, 1]).tolist()
        sample = [0, 1, 72]
        expected = np.asarray(expected)[sample]
        flipped = inspect(sample, landmarks=wrong)["frames"]
        assert (
            np.linalg.norm(np.asarray([f["pixels"] for f in flipped]) - expected, axis=2).max()
            > 0.5
        )
        late = inspect([1, 2, 71])["frames"]
        assert (
            np.linalg.norm(np.asarray([f["pixels"] for f in late]) - expected, axis=2).max() > 0.5
        )


def check_aspect_refusal(root):
    inputs(root, 160, 90, 3, False, False, [*LENSES, (40, 25, 21.75, 12.5)])
    response = subprocess.run(
        ["bun", "src/shot/cli.ts", "run", str(root), "scene"],
        text=True,
        capture_output=True,
        check=False,
    )
    assert response.returncode != 0, "scene published with a changing focal ratio"
    assert "Camera frame 3: focal ratio fx/fy changed" in response.stderr, response.stderr
    assert shot(root, "plan", "scene")["stages"]["scene"]["state"] == "pending"
    assert not any((root / ".shot").rglob("camera.blend"))


def check_scene_upgrade(root, session, built):
    scene = (root / built["output"]).with_name("camera.blend")
    ba(session, "session.open", path=str(scene))
    old_scene = scene.with_name("pre-mirror.blend")
    ba(
        session,
        "script.run",
        code="""
const group = D.node_groups.get('Cloud Points');
const mirror = group.nodes.values().find(n => n.node_tree?.name === 'Point Mirror');
const input = group.links.values().find(l => l.to_node.name === mirror.name &&
                                           l.to_socket.name === 'Geometry');
const output = group.links.values().find(l => l.from_node.name === mirror.name);
group.links.new(input.from_socket, output.to_socket);
group.nodes.remove(mirror);
for (const socket of group.interface.items_tree.values())
  if (socket.name.startsWith('Mirror ')) group.interface.remove(socket);
D.objects.remove(D.objects.get('Mirror Plane'), {do_unlink:true});
""",
        post=dict(save=str(old_scene)),
    )
    old_scene.replace(scene)
    ba(session, "session.shutdown")
    bundle = {path: path.read_bytes() for path in scene.parent.rglob("*") if path.is_file()}
    path = root / "shot.json"
    manifest = json.loads(path.read_text())
    verified = manifest["verified"]
    cloud = verified["cloud"].copy()
    upstream = [verified[stage]["outputHash"] for stage in ("prepare", "solve", "masks", "cloud")]

    def digest(value):
        return hashlib.sha256(json.dumps(value, separators=(",", ":")).encode()).hexdigest()

    # Model a verified version-6 bundle with the same upstream outputs and scene settings.
    frame_count = manifest["conform"]["frameCount"]
    cache = ["cloud-full/set.ply", *[f"cloud-full/frame-{i + 1}.ply" for i in range(frame_count)]]
    verified["scene"].update(
        inputHash=digest(["scene", 6, upstream, {}]),
        outputHash=digest(
            [
                hashlib.sha256(bundle[scene.parent / name]).hexdigest()
                for name in ["result.json", "camera.blend", "plate.mov", *cache]
            ]
        ),
    )
    path.write_text(json.dumps(manifest))
    after = shot(root, "resume", "scene")["stages"]["scene"]
    assert after["output"] != built["output"], "resume reused the pre-mirror bundle"
    assert after["state"] == "verified"
    assert all(path.read_bytes() == data for path, data in bundle.items())
    assert json.loads(path.read_text())["verified"]["cloud"] == cloud
    new_scene = (root / after["output"]).with_name("camera.blend")
    ba(session, "session.open", path=str(new_scene))
    assert ba(
        session,
        "script.run",
        code="""
const controls = D.node_groups.get('Cloud Points').interface.items_tree.values().map(s => s.name);
return !!D.objects.get('Mirror Plane') &&
       controls.includes('Mirror Enabled') && controls.includes('Mirror Reveal Distance');
""",
    )["result"]
    return new_scene


def check_duplicate(scene, session, density):
    ba(session, "session.open", path=str(scene))
    data = ba(
        session,
        "script.run",
        code=EVALUATE,
        params=dict(frames=[37], density=density, filter=True, duplicate=True),
    )["result"]
    ba(session, "session.shutdown")
    [(static, subject, duplicate)] = data["frames"]
    assert [static[0], subject[0], duplicate[0]] == [1, 2, 2], (density, duplicate)
    for row in duplicate[1:]:
        assert row[2:4] == [36, True], (density, row)
        assert row[1] == subject[1][1], (density, row)
    np.testing.assert_allclose(
        sorted(row[-1] for row in duplicate[1:]), [[-1, 2, 0.5], [1, 2, 0.5]], atol=2e-6
    )


def check_nodes(root, session):
    _, _, cloud_name = inputs(root, 160, 90, 73, False, False, markers=True)
    built = shot(root, "run", "scene")["stages"]["scene"]
    scene = check_scene_upgrade(root, session, built)
    ba(session, "session.shutdown")
    for density in ("Preview", "Full"):
        check_duplicate(scene, session, density)
    ba(session, "session.open", path=str(scene))

    def evaluate(**settings):
        settings = dict(frames=[1, 73, 37, 1], filter=True) | settings
        return evaluate_scene(session, scene, **settings)

    def check_markers(result):
        for frame, (static, subject) in zip([1, 73, 37, 1], result["frames"], strict=True):
            assert static[0] == 1
            assert subject[0] == 1, f"frame {frame} displayed {subject[0]} subject markers"
            xyz, rgb, source = subject[1]
            assert source == frame - 1 and xyz == [0, 2, 0]
            code = (30 + 3 * (frame - 1)) / 255
            np.testing.assert_allclose(
                rgb, [((code + 0.099) / 1.099) ** (20 / 9), 0, 0, 1], atol=0.005
            )

    result = evaluate()
    check_markers(result)
    check_markers(evaluate(density="Full"))
    assert (result["groups"], result["materials"], result["objects"]) == (1, 1, 78)
    assert all(subject[0] == 2 for _, subject in evaluate(filter=False)["frames"])
    assert all(subject == result["frames"][1][1] for _, subject in evaluate(frame=73)["frames"])
    try:
        check_markers(evaluate(trails=True))
    except AssertionError as error:
        assert "displayed 73 subject markers" in str(error), error
    else:
        raise AssertionError("Removing frame selection did not expose trails")

    scratch = root / "rebuild"
    shutil.copytree(root / ".shot" / cloud_name, scratch, copy_function=os.link)
    (scratch / "result.json").rename(scratch / "cloud.json")
    manifest = json.loads((root / "shot.json").read_text())["verified"]
    solve = root / ".shot" / f"solve-{manifest['solve']['id']}"
    masks = root / ".shot" / f"masks-{manifest['masks']['id']}"
    os.link(solve / "result.json", scratch / "solve.json")
    os.link(solve / "cameras.npz", scratch / "cameras.npz")
    os.link(scene.with_name("plate.mov"), scratch / "plate.mov")
    for matte in (masks / "subject").glob("*.png"):
        os.link(matte, scratch / "subject" / matte.name)
    build = command(
        [
            "bun",
            "-e",
            'import { build } from "./src/scene/build.ts"; console.log(JSON.stringify(build));',
        ]
    )
    ba(
        session,
        "script.run",
        code=build,
        root=str(scratch),
        params=describe(scratch, {}) | dict(clip=str(scratch / "plate.mov")),
    )
    assert evaluate() == result, "rebuilding in the same scene duplicated or changed the cloud"

    def render(name):
        output = root / f"{name}.png"
        ba(session, "render.frame", path=str(output), frame=37, samples=16, attach="none")
        image = cv2.imread(str(output))
        assert image is not None
        return image

    render_settings = dict(render=True, radius=0.14, filter=False)
    ba(session, "script.run", code=EVALUATE, params=render_settings | dict(density="Preview"))
    preview = render("preview")
    saved = scene.with_name("nodes.blend")
    ba(
        session,
        "script.run",
        code=EVALUATE,
        params=render_settings | dict(density="Full"),
        post=dict(save=str(saved)),
    )
    full = render("full")

    def red_marker(image):
        blue, green, red = image.astype(np.int16).transpose(2, 0, 1)
        return (red - np.maximum(green, blue)) > 30

    np.testing.assert_array_equal(preview, full)
    ba(session, "session.shutdown")
    ba(session, "session.open", path=str(saved))
    reopened = render("reopened")
    red = red_marker(reopened)
    assert red.sum() > 10, "the red marker did not render"
    peak = reopened[red, 2].max()
    assert 145 <= peak <= 160, f"the marker did not render at its stored color (red={peak})"
    np.testing.assert_array_equal(full, reopened)
    ba(session, "script.run", code=EVALUATE, params=render_settings | dict(radius=0.05))
    assert 0 < red_marker(render("smaller")).sum() < red.sum()


def check_mirror(root, session, render=False):
    inputs(root, 160, 90, 3 if render else 5, False, False, markers=True)
    output = root / shot(root, "run", "scene")["stages"]["scene"]["output"]
    scene = output.with_name("camera.blend")

    def evaluate(**settings):
        ba(session, "session.open", path=str(scene))
        result = ba(session, "script.run", code=EVALUATE, params=settings)["result"]
        if not render:
            ba(session, "session.shutdown")
        return result

    if render:
        for mode in ("performer", "both"):
            evaluate(mirror=mode, density="Preview", radius=0.14, frame=1, filter=True, render=True)
            for frame in (1, 2, 3):
                image_path = root / f"{mode}-{frame}.png"
                ba(
                    session,
                    "render.frame",
                    path=str(image_path),
                    frame=frame,
                    samples=16,
                    attach="none",
                )
                image = cv2.imread(str(image_path))
                assert image is not None
                blue, green, red = image.astype(np.int16).transpose(2, 0, 1)
                performers = (red - np.maximum(green, blue) > 80).astype(np.uint8)
                assert cv2.connectedComponents(performers)[0] == 3, (mode, frame)
                if frame == 2:
                    overlap = image[42, 64]
                    front_color = [255, 0, 0] if mode == "both" else [0, 0, 255]
                    np.testing.assert_allclose(overlap, front_color, atol=35, err_msg=mode)
                    assert performers[39, 64], f"{mode}: reflected performer hidden beside the rail"
                front = 0 if mode == "both" and frame == 2 else 1
                assert image[45, 64, front] > 150 and image[45, 64, 1 - front] < 40, (
                    mode,
                    frame,
                    image[45, 64],
                )
            ba(session, "session.shutdown")
        return

    expected = [-41 / 9, 26 / 9, 35 / 9]

    def assert_reflected(rows, position):
        matches = [row for row in rows if np.allclose(row[-1], position, atol=2e-6)]
        assert matches, f"Missing reflected world position {position}; got {[r[-1] for r in rows]}"
        return matches[0]

    settings = dict(mirror="geometry", frames=[1, 2, 3, 4, 5], frame=2)
    for density in ("Preview", "Full"):
        settings["density"] = density
        frames = evaluate(**settings)["frames"]
        baseline = evaluate(**settings, withoutMirror=True)["frames"]
        assert frames[0] == frames[4] == baseline[0] == baseline[4]
        assert all(static == baseline[0][0] for static, _ in frames)
        assert [subject[0] for _, subject in frames] == [2, 3, 3, 4, 2]
        original, seam = baseline[0][1][1:]
        assert original[2:4] == seam[2:4] == [1, True]
        assert baseline[0][0][1][3] is False
        seam_copies = [row for row in frames[1][1][1:] if row[1:4] == seam[1:4]]
        assert len(seam_copies) == 2
        for row in seam_copies:
            np.testing.assert_allclose(row[-1], seam[-1], atol=2e-6)
        reflected = assert_reflected(frames[3][1][1:], expected)
        assert reflected[1:4] == original[1:4]

    set_only = evaluate(**settings, setOnly=True)["frames"][3]
    assert [cloud[0] for cloud in set_only] == [2, 2]
    assert set_only[0][1][1:4] == set_only[0][2][1:4] == baseline[0][0][1][1:4]
    upright = evaluate(**settings, upright=True)["frames"][3][1]
    assert_reflected(upright[1:], [-4.2, 3.6, 3])
    bounced = evaluate(**settings, secondBounce=True)["frames"][3][1]
    assert_reflected(bounced[1:], [-5, 2, 3])
    wrong = evaluate(**settings, localSpace=True)["frames"][3][1]
    try:
        assert_reflected(wrong[1:], expected)
    except AssertionError as error:
        assert "Missing reflected world position" in str(error)
    else:
        raise AssertionError("Using local positions passed the world-space assertion")


if __name__ == "__main__":
    scratch = Path(".amp/in").resolve()
    scratch.mkdir(parents=True, exist_ok=True)
    session = f"scene-test-{os.getpid()}"
    with TemporaryDirectory(dir=scratch, prefix="blender-scene-test-") as tmp:
        try:
            check_mirror(Path(tmp) / "mirror", session)
            check_mirror(Path(tmp) / "mirror-render", session, render=True)
            check_nodes(Path(tmp) / "markers", session)
            check_aspect_refusal(Path(tmp) / "changing-aspect")
            for index, (width, height) in enumerate(SIZES):
                check_scene(Path(tmp), session, width, height, 73 if index == 0 else 2, index == 1)
        finally:
            subprocess.run(
                ["ba", "--session", session, "session.shutdown"], capture_output=True, check=False
            )
