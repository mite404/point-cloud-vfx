import hashlib
import json
import os
import shutil
import subprocess
import uuid
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

import numpy as np

from src.cloud import scene_test as fixture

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
const s = C.scene, camera = s.camera, r = s.render;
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
  const visible = subjects.filter(o => !o.hide_render && !o.hide_viewport);
  if (subjects.some(o => o.hide_render !== o.hide_viewport))
    throw new Error('Subject visibility disagrees at frame ' + f);
  return {
    origin: [...camera.location], aspect: r.pixel_aspect_y / r.pixel_aspect_x,
    active: visible.map(cloud),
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
        resident:D.meshes.values().reduce((total, mesh) => total + mesh.vertices.length, 0)};
"""


def command(args, data=None):
    response = subprocess.run(args, input=data, text=True, capture_output=True, check=False)
    assert response.returncode == 0, f"{args[:5]}: {response.stderr or response.stdout}"
    return json.loads(response.stdout)


def shot(root, verb, stage):
    return command(["bun", "src/shot/cli.ts", verb, str(root), stage])


def ba(session, tool, **params):
    return command(["ba", "--session", session, tool, "--json", "-"], json.dumps(params))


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


def inputs(root, width, height, count, anchor, oversized, lenses=None):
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
    if oversized:
        # The set and each subject fit alone, but together they exceed the budget.
        for prefix in ("set", "subject/00000", "subject/00001"):
            for kind in ("xyz", "rgb", "source"):
                path = root / "cloud" / f"{prefix}-{kind}.npy"
                np.save(path, np.resize(np.load(path), (400_000, 3)))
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
    assert result["resident"] <= PREVIEW_CAP, f"resident preview has {result['resident']} vertices"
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
        if oversized:
            assert 0 < data[0] < len(xyz) == 400_000
        else:
            assert data[0] == len(xyz)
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
    subjects = [sum(subject[0] for subject in frame["active"]) for frame in saved_frames[:count]]
    assert result["resident"] == result["set"][0] + sum(subjects)
    record = json.loads(scene.with_name("result.json").read_text())
    assert record["preview"] == dict(setCount=result["set"][0], subjectCounts=subjects)
    for i, saved in zip(visits, saved_frames, strict=True):
        assert np.linalg.norm(saved["pixels"] - expected[i], axis=1).max() <= 0.5
        np.testing.assert_allclose(saved["origin"], world(views[i][1], anchor), atol=2e-6)
        assert abs(saved["aspect"] - lenses[i][0] / lenses[i][1]) < 1e-6
        (subject,) = saved["active"]
        points(subject, f"subject/{i:05}")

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


if __name__ == "__main__":
    scratch = Path(".amp/in").resolve()
    scratch.mkdir(parents=True, exist_ok=True)
    session = f"scene-test-{os.getpid()}"
    with TemporaryDirectory(dir=scratch, prefix="blender-scene-test-") as tmp:
        try:
            check_aspect_refusal(Path(tmp) / "changing-aspect")
            for index, (width, height) in enumerate(SIZES):
                check_scene(Path(tmp), session, width, height, 73 if index == 0 else 2, index == 1)
        finally:
            subprocess.run(
                ["ba", "--session", session, "session.shutdown"], capture_output=True, check=False
            )
