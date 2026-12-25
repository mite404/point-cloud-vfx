import hashlib
import json
import os
import shutil
import subprocess
import time
import uuid
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

import cv2
import numpy as np
import OpenEXR

from src.scene.reshoot_test import open_working_copy, refused, write_manifest
from src.scene.scene_test import ba, inputs, shot

CHART = [[25, 92, 180], [200, 70, 33], [45, 177, 88]]
HOLE = [117, 117, 117]
SUBJECT_STEP = 0.36
EDIT = """
const s = C.scene, camera = s.camera;
for (const clip of D.movieclips) clip.filepath = '//plate.mov';
camera.animation_data_clear();
camera.data.animation_data_clear();
camera.location = [params.offset, 0, 0];
camera.rotation_mode = 'XYZ';
camera.rotation_euler = [Math.PI/2, 0, 0];
camera.data.lens = 36;
camera.data.shift_x = camera.data.shift_y = 0;
if (params.width) s.render.resolution_x = params.width;
const set = D.objects.get('Set'), subject = D.objects.get('Subject');
const group = set.modifiers.get('Cloud Points').node_group;
for (const obj of [set, subject]) {
  const value = key => obj.modifiers.get('Cloud Points').properties.inputs[
    group.interface.items_tree.get(key).identifier];
  value('Density').value = 'Preview';
  value('Radius').value = 0.08;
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
patch(mesh, 0, [-0.48, 2, 0], params.chart[0]);
patch(mesh, 1, [1.44, 6, 0], params.chart[2]);
mesh.update();
for (const obj of D.objects.values().filter(o => /^Subject \\d/.test(o.name))) {
  const frame = Number(obj.name.slice('Subject '.length));
  patch(obj.data, 0, [0, 4, params.subjectZ + frame * params.step], params.chart[1]);
  patch(obj.data, 1, [-0.96, 4, 0], params.chart[1]);
  obj.data.update();
}
return true;
"""


def approve(root):
    plan = shot(root, "run", "coverage")["stages"]
    key = plan["guide"]["inputHash"]
    write_manifest(root, sceneApproval=dict(inputHash=key, approvedBy="chart fixture"))
    return key


def edit(root, scene, offset=0, *, subject_z=0, width=None):
    shutil.copyfile(scene.with_name("plate.mov"), root / "plate.mov")
    session = str(uuid.uuid4())
    try:
        open_working_copy(root, session, scene)
        ba(
            session,
            "script.run",
            code=EDIT,
            params=dict(
                offset=offset, chart=CHART, subjectZ=subject_z, step=SUBJECT_STEP, width=width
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
            rgb = cv2.imread(str(path))[:, :, ::-1]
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
        np.testing.assert_allclose(rgb[y, x].astype(int), CHART, atol=2)
        np.testing.assert_allclose(z[y, x], [2 - 0.16, 4 - 0.16, 6 - 0.16], atol=0.2)
        np.testing.assert_array_equal(matte[y, x], [0, 255, 0])
        # Both sides of the near point fail for a halved radius or a different camera.
        sides = np.floor(x[0] + width * np.array([-0.055, 0.055])).astype(int)
        np.testing.assert_allclose(rgb[y[0], sides].astype(int), [CHART[0]] * 2, atol=2)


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
            assert (cache / "00002.json").is_file(), (
                run.stderr.read().decode() if run.poll() is not None else "no checkpoints"
            )
            subprocess.run([*args, "cancel", str(root)], capture_output=True, check=True)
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

    for name in ("colour.png", "depth.exr", "coverage.png", "subject.png"):
        swap_files(store / f"00003-{name}", store / f"00004-{name}")
    swap_files(store / "00003.json", store / "00004.json")
    moved.write_text("damaged")
    repaired = root / shot(root, "run", "guide")["stages"]["guide"]["output"]
    check_passes(repaired.parent / "frames", (48, 48), count, offset=0.08)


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
