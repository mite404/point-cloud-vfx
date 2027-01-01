import hashlib
import json
import os
import shutil
import signal
import subprocess
import time
import uuid
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

import cv2
import numpy as np
import OpenEXR

from src.repair.repair import blend
from src.scene.reshoot_test import open_working_copy, refused, write_manifest
from src.scene.scene_test import ba, inputs, seed, shot

CHART = [[25, 92, 180], [200, 70, 33], [45, 177, 88]]
HOLE = [117, 117, 117]
SUBJECT_STEP = 0.36
EDIT = """
const s = C.scene, camera = s.camera;
for (const clip of D.movieclips) clip.filepath = '//plate.mov';
camera.animation_data_clear();
camera.data.animation_data_clear();
camera.location = [params.offset, 0, 0];
camera.scale = [2, 2, 2];
camera.rotation_mode = 'XYZ';
camera.rotation_euler = [Math.PI/2, 0, 0];
camera.data.lens = 36;
camera.data.shift_x = camera.data.shift_y = 0;
if (params.width) s.render.resolution_x = params.width;
// Saved playback settings must not skip a guide frame.
s.frame_start = 3;
s.frame_step = 2;
if (params.boundary) {
  s.cycles.use_layer_samples = 'USE';
  s.view_layers.values().find(v => v.use).samples = 8;
}
const set = D.objects.get('Set'), subject = D.objects.get('Subject');
const group = set.modifiers.get('Cloud Points').node_group;
for (const obj of [set, subject]) {
  const value = key => obj.modifiers.get('Cloud Points').properties.inputs[
    group.interface.items_tree.get(key).identifier];
  value('Density').value = 'Preview';
  value('Radius').value = 0.08;
  if (obj === set && params.mirror) value('Mirror Enabled').value = true;
  obj.update_tag();
}
const points = group.nodes.values().find(n => n.bl_idname === 'GeometryNodeMeshToPoints');
const artist = group.nodes.new('ShaderNodeMath');
artist.operation = 'MULTIPLY';
artist.label = 'Guide radius scale';
artist.inputs[1].default_value = 2;
group.links.new(points.inputs['Radius'].links[0].from_socket, artist.inputs[0]);
group.links.new(artist.outputs[0], points.inputs['Radius']);
function patch(mesh, i, co, rgb) {
  mesh.vertices[i].co = co;
  mesh.color_attributes.get('color').data[i].color_srgb = [...rgb.map(x => x/255), 1];
}
const mesh = set.data;
mesh.vertices.add(1);
patch(mesh, 0, [params.boundary ? -0.01 : -0.48, 2, 0], params.chart[0]);
patch(mesh, 1, [params.boundary ? 0.4 : 1.44, 6, 0], params.chart[2]);
mesh.update();
for (const obj of D.objects.values().filter(o => /^Subject \\d/.test(o.name))) {
  const frame = Number(obj.name.slice('Subject '.length));
  patch(obj.data, 0, [0, 4, params.subjectZ + frame * params.step], params.chart[1]);
  patch(obj.data, 1, [-0.96, 4, 0], params.chart[1]);
  obj.data.update();
}
return true;
"""

OVERLAP = """
import { rm } from "node:fs/promises";
import { renderGuide } from "./src/render/guide.ts";
const [root, width, height] = process.argv.slice(1);
const settings = {
  holeColour: [128, 128, 128],
  percentage: 50,
  plate: { width: Number(width), height: Number(height) },
};
const render = (onFrame) => renderGuide(root, [1, 2, 3, 4, 5], settings, onFrame);
const later = Promise.withResolvers();
const timer = setTimeout(() => later.reject(new Error("saving frame 1 held back frame 2")), 30_000);
const saved = [];
await render(async (frame) => {
  if (frame === 1) await later.promise;
  if (frame === 2) later.resolve();
  saved.push(frame);
});
clearTimeout(timer);
await rm(`${root}/guide.blend`);
const kept = [];
const error = await render(async (frame) => {
  if (frame === 2) throw new Error("disk full");
  kept.push(frame);
}).catch((error) => error.message);
const atFailure = kept.length;
await Bun.sleep(1000);
console.log(JSON.stringify({ saved: saved.sort(), error, kept, late: kept.length - atFailure }));
"""


def approve(root):
    plan = shot(root, "run", "coverage")["stages"]
    key = plan["guide"]["inputHash"]
    write_manifest(root, sceneApproval=dict(inputHash=key, approvedBy="chart fixture"))
    return key


def edit(root, scene, offset=0, *, subject_z=0, width=None, mirror=False, boundary=False):
    shutil.copyfile(scene.with_name("plate.mov"), root / "plate.mov")
    session = str(uuid.uuid4())
    try:
        open_working_copy(root, session, scene)
        ba(
            session,
            "script.run",
            code=EDIT,
            params=dict(
                offset=offset,
                chart=CHART,
                subjectZ=subject_z,
                step=SUBJECT_STEP,
                width=width,
                mirror=mirror,
                boundary=boundary,
            ),
            post=dict(save=str(root / "new-camera.blend")),
        )
        (root / "new-camera.blend").replace(root / "camera.blend")
    finally:
        ba(session, "session.shutdown")


def check_view_transform(root):
    # Leaves AgX saved in the working scene, so the guide must override it.
    session = str(uuid.uuid4())
    try:
        ba(session, "session.open", path=str(root / "camera.blend"))
        for transform, matches in (("Standard", True), ("AgX", False)):
            ba(
                session,
                "script.run",
                code="C.scene.view_settings.view_transform = params.transform; return true;",
                params=dict(transform=transform),
                post=dict(save=str(root / f"{transform}.blend")),
            )
            path = root / f"{transform}.png"
            ba(session, "render.frame", path=str(path), frame=1, samples=8, attach="none")
            image = cv2.imread(str(path))
            assert image is not None
            rgb = image[:, :, ::-1]
            error = np.abs(rgb[48, [24, 48, 71]].astype(int) - CHART).max(axis=1)
            assert np.all((error <= 2) == matches), f"{transform} chart error: {error}"
        (root / "AgX.blend").replace(root / "camera.blend")
    finally:
        ba(session, "session.shutdown")


def frame_files(directory, frame):
    return [
        directory / f"{frame:05}-{suffix}"
        for suffix in ("colour.png", "depth.exr", "coverage.png", "subject.png")
    ]


def swap_files(one, other):
    first, second = one.read_bytes(), other.read_bytes()
    one.write_bytes(second)
    other.write_bytes(first)


def stamp(files):
    return [
        (file.stat().st_mtime_ns, hashlib.sha256(file.read_bytes()).hexdigest()) for file in files
    ]


def read(path):
    return cv2.imread(str(path), cv2.IMREAD_UNCHANGED)


def point_centres(directory, frame, kind=""):
    with OpenEXR.File(str(directory / f"{frame:05}-repair.exr"), separate_channels=True) as image:
        return np.stack([image.channels()[f"{kind}{key}"].pixels for key in "XYZ"], axis=-1)


def check_passes(directory, size, count, offset=0, *, subject_z=0, fy_over_fx=1):
    height, width = size
    for frame in range(1, count + 1):
        colour, depth, coverage, subject = frame_files(directory, frame)
        rgb, mask, matte = read(colour)[:, :, ::-1], read(coverage), read(subject)
        with OpenEXR.File(str(depth)) as image:
            z = image.channels()["Z"].pixels
            assert image.header()["pixelAspectRatio"] == 1
        assert rgb.shape == (height, width, 3) and z.shape == mask.shape == matte.shape == size
        empty = mask == 0
        np.testing.assert_array_equal(empty, np.all(rgb == HOLE, axis=-1))
        assert not matte[empty].any() and np.isposinf(z[empty]).all()
        assert np.all((z[~empty] > 1.5) & (z[~empty] < 6.5)), "covered depth includes background"
        x = (width * (0.26 - offset / 2), width * (0.50 - offset / 4), width * (0.74 - offset / 6))
        # The fixture's 36 mm focal length and sensor make fx equal to the raster width.
        cy = height / 2
        subject_y = cy - width * fy_over_fx * (subject_z + (frame - 1) * SUBJECT_STEP) / 4
        y, x = np.floor([cy, subject_y, cy]).astype(int), np.floor(x).astype(int)
        camera = json.loads((directory / f"{frame:05}-camera.json").read_text())
        pose = np.array(camera["worldFromCamera"])
        np.testing.assert_allclose(pose[:3, 3], [offset, 0, 0], atol=1e-6)
        np.testing.assert_allclose(pose[:3, :3], [[1, 0, 0], [0, 0, -1], [0, 1, 0]], atol=1e-6)
        half_height = height / (2 * width * fy_over_fx)
        np.testing.assert_allclose(
            camera["rays"], [-0.5, 0.5, -half_height, half_height], atol=1e-6
        )
        # The outer sphere distinguishes camera-space Z from distance along the ray.
        np.testing.assert_allclose(z[y[2], x[2]], 6 - 0.16, atol=0.05)
        centres = point_centres(directory, frame)
        np.testing.assert_allclose(centres[y[0], x[0]], [-0.48, 2, 0], atol=1e-5)
        np.testing.assert_allclose(rgb[y, x].astype(int), CHART, atol=2)
        np.testing.assert_allclose(z[y, x], [2 - 0.16, 4 - 0.16, 6 - 0.16], atol=0.2)
        np.testing.assert_array_equal(matte[y, x], [0, 255, 0])
        # Both sides of the near point fail for a halved radius or a different camera.
        sides = np.floor(x[0] + width * np.array([-0.055, 0.055])).astype(int)
        np.testing.assert_allclose(rgb[y[0], sides].astype(int), [CHART[0]] * 2, atol=2)


def check_overlap(root, count):
    reviewed = root / shot(root, "plan", "guide")["stages"]["coverage"]["output"]
    with TemporaryDirectory(prefix="guide-overlap-") as work:
        bundle = Path(work).resolve() / "scene"
        shutil.copytree(reviewed.parent, bundle)
        run = subprocess.run(
            ["bun", "-e", OVERLAP, str(bundle), "96", "96"], capture_output=True, text=True
        )
    assert run.returncode == 0, run.stderr
    result = json.loads(run.stdout)
    assert result["saved"] == list(range(1, count + 1))
    # After a failed save, frames under way may finish. No new ones start, and none run on.
    assert result["error"] == "disk full" and result["late"] == 0, result
    assert not {2, 5} & set(result["kept"]), result


def check(root):
    count = 5
    inputs(root, 96, 96, count, False, False, lenses=[(50, 50, 25, 15)] * count, markers=True)
    scene = (root / shot(root, "run", "scene")["stages"]["scene"]["output"]).with_name(
        "camera.blend"
    )
    edit(root, scene)
    check_view_transform(root)
    write_manifest(root, guide=dict(holeColour=HOLE))
    key = approve(root)
    check_overlap(root, count)
    cache = root / ".shot" / f"guide-frames-{key}"
    args = ["bun", "src/shot/cli.ts"]
    with subprocess.Popen(
        [*args, "run", str(root), "guide"], stdout=subprocess.DEVNULL, stderr=subprocess.PIPE
    ) as run:
        try:
            deadline = time.monotonic() + 45
            while (
                not (cache / "00002.json").exists()
                and run.poll() is None
                and time.monotonic() < deadline
            ):
                time.sleep(0.02)
            assert run.stderr is not None
            assert (cache / "00002.json").is_file(), (
                run.stderr.read().decode() if run.poll() is not None else "no checkpoints"
            )
            # Tiny frames could all finish before the cancel command starts.
            run.send_signal(signal.SIGSTOP)
            subprocess.run([*args, "cancel", str(root)], capture_output=True, check=True)
            run.send_signal(signal.SIGCONT)
            assert b"cancelled" in run.communicate(timeout=30)[1]
        finally:
            if run.poll() is None:
                run.kill()
    assert not (cache / f"{count:05}.json").exists()
    good = stamp(frame_files(cache, 2))
    bad = frame_files(cache, 1)[0]
    bad.write_bytes(b"damaged")
    old = bad.stat().st_mtime_ns
    result = root / shot(root, "resume", "guide")["stages"]["guide"]["output"]
    assert stamp(frame_files(cache, 2)) == good
    assert bad.stat().st_mtime_ns > old and bad.read_bytes() != b"damaged"
    check_passes(result.parent / "frames", (96, 96), count)
    record = json.loads(result.read_text())
    assert record["holeColour"] == HOLE and record["pixelAspect"] == [1, 1]
    radius = record["radiusCheck"]
    assert radius["frame"] == 1
    smaller, reference, larger = radius["variants"]
    assert smaller["holeShare"] > reference["holeShare"] > larger["holeShare"]
    assert 0 < reference["softEdgeShare"] < 1
    with_video = cv2.VideoCapture(str(result.with_name("preview.mp4")))
    assert int(with_video.get(cv2.CAP_PROP_FRAME_COUNT)) == count
    ok, first = with_video.read()
    assert ok and first.shape[:2] == (126, 320), "small previews must leave room for the label"
    with_video.set(cv2.CAP_PROP_POS_FRAMES, count - 1)
    ok, last = with_video.read()
    assert ok and np.count_nonzero(first[:30] != last[:30]) > 20, "preview label must advance"
    with_video.release()

    write_manifest(root, guide=dict(holeColour=HOLE, percentage=50))
    refused(root, "Stale scene approval")
    preview_key = approve(root)
    preview = root / shot(root, "run", "guide")["stages"]["guide"]["output"]
    assert preview_key != key and json.loads(preview.read_text())["percentage"] == 50
    check_passes(preview.parent / "frames", (48, 48), count)

    edit(root, scene, offset=0.08, width=80)
    refused(root, "Coverage is stale or missing")
    moved_key = approve(root)
    assert moved_key not in (key, preview_key)
    store = root / ".shot" / f"guide-frames-{moved_key}"
    shutil.copytree(store.with_name(f"guide-frames-{preview_key}"), store)
    moved = root / shot(root, "run", "guide")["stages"]["guide"]["output"]
    check_passes(moved.parent / "frames", (48, 48), count, offset=0.08)

    for name in (
        "colour.png",
        "depth.exr",
        "coverage.png",
        "subject.png",
        "camera.json",
        "repair.exr",
    ):
        swap_files(store / f"00003-{name}", store / f"00004-{name}")
    swap_files(store / "00003.json", store / "00004.json")
    moved.write_text("damaged")
    repaired = root / shot(root, "run", "guide")["stages"]["guide"]["output"]
    check_passes(repaired.parent / "frames", (48, 48), count, offset=0.08)
    with patch.dict(os.environ, COMFYUI_URL="http://127.0.0.1:1"):
        check_repair(root, repaired.parent, count)

    edit(root, scene, mirror=True)
    approve(root)
    mirrored = root / shot(root, "run", "guide")["stages"]["guide"]["output"]
    directory = mirrored.parent / "frames"
    rgb = read(directory / "00001-colour.png")[24, [12, 35], ::-1]
    # The duplicate's lettering wins over the differently coloured point behind it.
    np.testing.assert_allclose(rgb, [CHART[0], CHART[0]], atol=2)
    centres = point_centres(directory, 1)
    np.testing.assert_allclose(centres[24, 12], [-0.48, 2, 0], atol=1e-5)
    # Both plate taps have Z=2, but only the left tap belongs to the original lettering.
    plate = np.empty((48, 48, 3), dtype=np.uint8)
    plate[:, :24] = [180, 92, 25]
    plate[:, 24:] = [45, 177, 88]
    native = np.zeros_like(plate)
    matte = np.zeros((48, 48), dtype=np.uint8)
    matte[24, [12, 35]] = 255
    blend(
        native,
        matte,
        0,
        plate,
        np.full((48, 48), 2, dtype=np.float16),
        np.eye(3),
        np.array([48, 48, 24, 24]),
        centres[..., [0, 2, 1]],
        point_centres(directory, 1, "mean")[..., [0, 2, 1]],
        [-0.5, 0.5, -0.5, 0.5],
        np.diag([1, -1, -1, 1]),
        (0, 0, 48, 48),
    )
    np.testing.assert_array_equal(native[24, 12], plate[24, 12])
    np.testing.assert_array_equal(native[24, 35], [0, 0, 0])

    edit(root, scene, subject_z=1.5, boundary=True)
    approve(root)
    boundary = root / shot(root, "run", "guide")["stages"]["guide"]["output"]
    check_boundary(boundary.parent / "frames")


def check_boundary(directory):
    rgb = read(directory / "00001-colour.png")[..., ::-1] / 255
    colours = np.asarray([CHART[0], CHART[2]]) / 255
    linear = np.where(colours <= 0.04045, colours / 12.92, ((colours + 0.055) / 1.055) ** 2.4)
    plate_depth = np.zeros((48, 48), dtype=np.float16)
    for hits in range(1, 8):
        mix = (linear[0] * hits + linear[1] * (8 - hits)) / 8
        expected = np.where(mix <= 0.0031308, 12.92 * mix, 1.055 * mix ** (1 / 2.4) - 0.055)
        mixed = np.max(np.abs(rgb - expected), axis=-1) <= 1 / 255
        plate_depth[mixed] = (2 * hits + 6 * (8 - hits)) / 8
    edge = plate_depth > 0
    centres = point_centres(directory, 1)[..., [0, 2, 1]]
    selected = np.where(edge, centres[..., 2], 0).astype(np.float16)
    assert np.isfinite(selected[edge]).any(), "fixture must sample one surface of a mixed pixel"
    # The plate can hold a surface at the blended depth, or the one real surface that was sampled.
    for depth in (plate_depth, np.nan_to_num(selected)):
        native = np.zeros((48, 48, 3), dtype=np.uint8)
        blend(
            native,
            edge.astype(np.uint8),
            0,
            np.full_like(native, 219),
            depth,
            np.eye(3),
            np.array([48, 48, 24, 24]),
            centres,
            point_centres(directory, 1, "mean")[..., [0, 2, 1]],
            [-0.5, 0.5, -0.5, 0.5],
            np.diag([1, -1, -1, 1]),
            (0, 0, 48, 48),
        )
        assert not native.any(), "a repair replaced a pixel that mixes the rail and the wall"


def check_repair(root, guide, count):
    write_manifest(root, standIn=dict(width=56, height=48, frameCount=count))
    native = root / "generation" / "frames"
    native.mkdir(parents=True)
    names = [f"frames/{i + 1:05}.png" for i in range(count)]
    for index, name in enumerate(names):
        image = read(guide / "frames" / f"{index + 1:05}-colour.png")
        assert cv2.imwrite(str(native.parent / name), np.pad(image, [(0, 0), (4, 4), (0, 0)]))
    generation = shot(root, "plan", "generation")["stages"]["generation"]
    plan = generation["dryRun"]
    job = dict(
        id=str(uuid.uuid4()),
        inputHash=generation["inputHash"],
        state="succeeded",
        address=plan["address"],
        promptId="fixture-prompt",
        costCents=0,
    )
    (native.parent / "result.json").write_text(
        json.dumps(
            dict(
                stage="generation",
                label="stand-in",
                inputHash=job["inputHash"],
                clientId=job["id"],
                promptId=job["promptId"],
                output=plan["output"],
            )
        )
    )
    write_manifest(root, attempts=[job])
    generated = seed(root, "generation", ["result.json", *names])
    untouched = stamp([generated / name for name in names])
    folder = root / "repair-mattes"
    folder.mkdir()
    matte = np.zeros((48, 56), dtype=np.uint8)
    matte[17:32, :42] = 255
    mask = folder / "00002.png"
    assert cv2.imwrite(str(mask), matte)
    defect = dict(
        id="edge",
        type="edge",
        likelyStage="generation",
        firstFrame=2,
        lastFrame=2,
        matte=folder.name,
        feather=2,
        decision="accept",
    )
    write_manifest(root, repair=[defect])
    with patch.dict(os.environ):
        os.environ.pop("COMFYUI_URL", None)
        first = root / shot(root, "run", "repair")["stages"]["repair"]["output"]
    report = json.loads(first.read_text())
    assert report["fit"] == dict(x=4, y=0, width=48, height=48)
    (row,) = report["frames"]
    assert row["id"] == "edge" and row["frame"] == 2 and row["noGuideDepth"] >= 4 * 15
    assert row["repaired"] > 0, row
    assert sum(row[k] for k in ["repaired", *report["routes"]]) == np.count_nonzero(matte)
    assert set(report["routes"].values()) == {"new mask", "new camera", "paid repair"}
    repaired = [first.parent / "frames" / f"{i:05}.png" for i in range(count)]
    original = [generated / name for name in names]
    for index, (old, new) in enumerate(zip(original, repaired, strict=True)):
        if index != 2:
            assert old.read_bytes() == new.read_bytes()
        else:
            np.testing.assert_array_equal(read(old)[matte == 0], read(new)[matte == 0])
            np.testing.assert_array_equal(read(old)[:, :4], read(new)[:, :4])
            before, after = read(old), read(new)
            weight = cv2.distanceTransform(matte, cv2.DIST_L2, cv2.DIST_MASK_PRECISE)
            copied = after[(weight >= 2) & (before != after).any(axis=-1)]
            # The plate's green is BT.709 code 128. The guide shows that light as sRGB code 140.
            np.testing.assert_allclose(copied[:, 1].astype(int), 140, atol=2)
            assert len(copied), "fixture must repair a pixel at full strength"
    before = stamp([first, *repaired])
    defect["decision"] = "decline"
    write_manifest(root, repair=[defect])
    mask.unlink()
    with patch.dict(os.environ, COMFYUI_URL="http://127.0.0.1:2"):
        generation = shot(root, "plan", "generation")["stages"]["generation"]
        assert generation["state"] == "stale" and generation["inputHash"] != job["inputHash"]
        second = root / shot(root, "run", "repair")["stages"]["repair"]["output"]
    assert json.loads((root / "shot.json").read_text())["attempts"] == [job]
    assert second != first
    assert json.loads(second.read_text())["defects"] == [defect]
    assert json.loads(second.read_text())["frames"] == []
    assert stamp(original) == untouched and stamp([first, *repaired]) == before
    assert [p.read_bytes() for p in sorted((second.parent / "frames").iterdir())] == [
        p.read_bytes() for p in original
    ]
    with patch.dict(os.environ, COMFYUI_URL="http://127.0.0.1:2"):
        message = "Repair requires verified generation output from the current guide and canvas"
        write_manifest(root, standIn=dict(width=64, height=48, frameCount=count))
        assert refused(root, message, "repair")["attempts"] == [job]
        write_manifest(root, standIn=dict(width=56, height=48, frameCount=count))
        original[0].write_bytes(b"invalid native frame")
        assert refused(root, message, "repair")["attempts"] == [job]


def check_tall(root):
    inputs(root, 72, 100, 1, False, False, lenses=[(50, 100, 25, 15)], markers=True)
    scene = (root / shot(root, "run", "scene")["stages"]["scene"]["output"]).with_name(
        "camera.blend"
    )
    edit(root, scene, subject_z=0.8)
    write_manifest(root, guide=dict(holeColour=HOLE))
    approve(root)
    result = root / shot(root, "run", "guide")["stages"]["guide"]["output"]
    check_passes(result.parent / "frames", (100, 72), 1, subject_z=0.8, fy_over_fx=2)
    write_manifest(root, standIn=dict(width=72, height=100, frameCount=1))
    live_url = os.environ.get("COMFYUI_URL")
    with patch.dict(os.environ, COMFYUI_URL=live_url or "http://127.0.0.1:1"):
        generation = shot(root, "plan", "generation")["stages"]["generation"]
    write_manifest(root, approval=dict(inputHash=generation["inputHash"], ceilingCents=0))
    colour = read(result.parent / "frames" / "00001-colour.png")
    if live_url:
        output = root / shot(root, "run", "generation")["stages"]["generation"]["output"]
        pixels = read(output.parent / "frames" / "00001.png")[:, :, :3]
        np.testing.assert_allclose(pixels[21, 36, ::-1], CHART[1], atol=2)
        np.testing.assert_allclose(pixels, colour, atol=1, rtol=0)
        print("Default stand-in preserved the 72x100 colour pass and the edge landmark.")
    assert generation["dryRun"]["inputs"][0]["dimensions"] == {"width": 72, "height": 100}
    clip = cv2.VideoCapture(str(root / generation["dryRun"]["inputs"][0]["path"]))
    ok, frame = clip.read()
    clip.release()
    assert ok
    np.testing.assert_array_equal(frame, colour)


if __name__ == "__main__":
    with TemporaryDirectory(prefix="guide-test-") as work:
        check(Path(work) / "square")
        check_tall(Path(work) / "tall")
