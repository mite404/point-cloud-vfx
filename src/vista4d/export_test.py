import json
import shlex
import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory
from time import monotonic, sleep
from unittest.mock import patch

import cv2
import numpy as np

from src.render.guide_test import approve
from src.scene.reshoot_test import open_working_copy, write_manifest
from src.scene.scene_test import ba, fixture, inputs, shot
from src.vista4d.export import camera_archive

PROMPT = "-- It's a walk; $(false) stays text."
EDGES = [[255, 0, 0], [0, 255, 0], [0, 0, 255], [255, 255, 0]]  # RGB
POINT = np.array([0.5, 0, 2, 1])


def read_gray(path):
    image = cv2.imread(str(path), cv2.IMREAD_GRAYSCALE)
    assert image is not None
    return image


def export(root, name, failure=None):
    output = root / name
    run = subprocess.run(
        ["bun", "run", "vista4d", str(root / "shot.json"), str(output)],
        capture_output=True,
        text=True,
        check=False,
    )
    if failure:
        assert run.returncode and failure in run.stderr.lower(), run.stderr
        assert not output.exists() and not list(output.parent.glob(".vista4d-*"))
    else:
        assert run.returncode == 0, run.stderr
    return output


def check_moved_parent(root):
    parent, original = root / "export-parent", root / "original-parent"
    parent.mkdir()
    args = ["bun", "run", "vista4d", str(root / "shot.json"), str(parent / "trial")]
    with subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True) as run:
        deadline = monotonic() + 20
        while run.poll() is None and monotonic() < deadline:
            if list(parent.glob(".vista4d-*")):
                parent.rename(original)
                parent.mkdir()
                break
            sleep(0.01)
        else:
            if run.poll() is None:
                run.kill()
            raise AssertionError(f"export did not stage: {run.communicate()}")
        try:
            _, error = run.communicate(timeout=180)
        except subprocess.TimeoutExpired:
            run.kill()
            run.communicate()
            raise
    assert not list(parent.iterdir()) and not list(original.iterdir()), error
    assert run.returncode and "output parent moved" in error.lower(), error


def mark_plate(root, scenes):
    for *_, rgb in scenes:
        rgb[:, :3], rgb[:, -3:], rgb[:3, :], rgb[-3:, :] = EDGES
    return fixture_write(root, scenes)


fixture_write = fixture.write_inputs


def within_pixel(pose, k, video, support):
    x, y, z, _ = np.linalg.solve(pose, POINT)
    projected = k[:2] * [x / z, y / z] + k[2:]
    b, g, r = video.astype(np.int16).transpose(2, 0, 1)
    green = np.maximum(g - np.maximum(b, r), 0)
    rows, cols = np.where((green > 0) & support)
    assert len(rows), "missing green landmark"
    weights = green[rows, cols]
    centre = np.average([cols, rows], axis=1, weights=weights) + 0.5
    error = np.linalg.norm(projected - centre)
    assert error <= 1, (projected, centre, error)
    return projected, centre


def read_bundle(output, width, height, top):
    recipe = json.loads((output / "recipe.json").read_text())
    assert recipe["padding"] == dict(left=0, right=0, top=top, bottom=top)
    assert recipe["seed"] == 42 and recipe["frameCount"] == 49
    checkpoint = "384p49_step=30000" if top else "720p49_step=3000"
    assert f"./checkpoints/vista4d/{checkpoint}/dit.pth" in recipe["modelFiles"]
    args = shlex.split(recipe["command"])
    assert args[:3] == ["python3", "-m", "scripts.inference.inference"]
    assert f"--prompt={PROMPT}" in args
    for flag, value in {
        "seed": "42",
        "width": str(width),
        "height": str(height),
        "num_frames": "49",
        "input_folder": f"./{output.name}",
    }.items():
        assert args[args.index(f"--{flag}") + 1] == value
    folders = ["alpha_mask_src", "dynamic_mask_src", "alpha_mask_pc", "dynamic_mask_pc"]
    names = [f"{i:05}.png" for i in range(49)]
    for folder in folders:
        assert sorted(p.name for p in (output / folder).iterdir()) == names
    with np.load(output / "cameras_tgt.npz", allow_pickle=False) as data:
        poses, intrinsics = data["cam_c2w"], data["intrinsics"]
    assert poses.shape == (49, 4, 4) and intrinsics.shape == (49, 4)
    plate, guide = [cv2.VideoCapture(str(output / f"video_{kind}.mp4")) for kind in ("src", "pc")]
    assert all(clip.get(cv2.CAP_PROP_FPS) == 24 for clip in (plate, guide))
    try:
        for i, name in enumerate(names):
            ok, source = plate.read()
            guide_ok, point_cloud = guide.read()
            assert ok and guide_ok and source.shape == point_cloud.shape == (height, width, 3)
            alpha_src, dynamic_src, alpha_pc, dynamic_pc = [
                read_gray(output / folder / name) > 127 for folder in folders
            ]
            assert all(
                m.shape == (height, width) for m in (alpha_src, dynamic_src, alpha_pc, dynamic_pc)
            )
            assert alpha_src.sum() == width * (height - 2 * top)
            assert dynamic_src.any() and not np.any(dynamic_src & ~alpha_src)
            assert dynamic_pc.any() and not np.any(dynamic_pc & ~alpha_pc)
            assert not alpha_pc[:top].any() and not alpha_pc[height - top :].any()
            assert (~alpha_pc).any() and point_cloud[~alpha_pc].max() <= 2
            edge_pixels = source[
                [height // 2, height // 2, top, height - 1 - top],
                [0, width - 1, width // 2, width // 2],
                ::-1,
            ]
            np.testing.assert_allclose(edge_pixels, EDGES, atol=4)
            if i in (0, 1, 48):
                projected, centre = within_pixel(poses[i], intrinsics[i], point_cloud, dynamic_pc)
                wrong_k = intrinsics[i].copy()
                # Push away from the observed centre so the extra error cannot cancel raster noise.
                wrong_k[2] += 1.1 if projected[0] >= centre[0] else -1.1
                try:
                    within_pixel(poses[i], wrong_k, point_cloud, dynamic_pc)
                except AssertionError:
                    pass
                else:
                    raise AssertionError("a 1.1 pixel principal-point offset must miss the centre")
            if i == 1:
                wrong = poses[i].copy()
                wrong[:3, 1] *= -1
                try:
                    within_pixel(wrong, intrinsics[i], point_cloud, dynamic_pc)
                except AssertionError:
                    pass
                else:
                    raise AssertionError("one flipped camera axis must miss the landmark")
        assert not plate.read()[0] and not guide.read()[0]
    finally:
        plate.release()
        guide.release()


def check(root):
    root.mkdir()
    settings = dict(prompt=PROMPT, seed=42)
    for count in (48, 73):
        write_manifest_path = root / "shot.json"
        write_manifest_path.write_text(
            json.dumps(
                dict(
                    version=1,
                    source="missing.mov",
                    conform=dict(startSeconds=0, frameCount=count),
                    vista4d=settings,
                )
            )
        )
        export(root, f"wrong-{count}", "49")
    write_manifest_path.unlink()
    root.rmdir()
    with patch.multiple(fixture, write_inputs=mark_plate, W=320, H=180, DX=0, DY=0):
        inputs(root, 320, 180, 49, True, False, lenses=[(260, 216, 148, 96)] * 49, markers=True)
    write_manifest(root, vista4d=settings, guide=dict(holeColour=[117, 117, 117]))
    manifest = json.loads((root / "shot.json").read_text())
    write_manifest(root, scene=manifest["scene"] | dict(move=dict(kind="slide", amount=0.3)))
    scene = root / shot(root, "run", "scene")["stages"]["scene"]["output"]
    session = "vista4d-" + root.parent.name
    try:
        open_working_copy(root, session, scene.with_name("camera.blend"))
        ba(
            session,
            "script.run",
            code="""
const camera = D.objects.get('Working Camera');
camera.delta_location.x = 0.04;
// Scale does not change the picture, and the exported camera must leave it out.
camera.scale = [2, 2, 2];
const rig = D.collections.new('Camera Rig');
C.scene.collection.children.link(rig);
const aim = D.objects.new('Aim', null);
for (const obj of [camera, aim]) rig.objects.link(obj);
C.scene.collection.objects.unlink(camera);
return true;
""",
            post=dict(save=str(root / "camera.blend")),
        )
    finally:
        ba(session, "session.shutdown")
    approve(root)
    guide = root / shot(root, "run", "guide")["stages"]["guide"]["output"]
    outside = root.parent / "sibling"
    outside.mkdir()
    (root / "escape").symlink_to(outside, target_is_directory=True)
    for destination in (outside / "raw", root / "escape" / "redirected"):
        export(root, destination, "inside the shot directory")
    assert not list(outside.iterdir())
    read_bundle(export(root, "trial-384p"), 672, 384, 3)
    write_manifest(root, vista4d=settings | dict(size="720p"))
    read_bundle(export(root, "trial-720p"), 1280, 720, 0)
    check_moved_parent(root)
    mask = guide.parent / "frames/00049-subject.png"
    mask.rename(mask.with_suffix(".held"))
    export(root, "missing-mask", "mask")
    mask.with_suffix(".held").rename(mask)

    try:
        ba(session, "session.open", path=str(root / "camera.blend"))
        ba(
            session,
            "script.run",
            code="""
const subject = D.objects.get('Subject');
const mod = subject.modifiers.get('Cloud Points');
const id = mod.node_group.interface.items_tree.get('Mirror Enabled').identifier;
mod.properties.inputs[id].value = true;
subject.update_tag();
return true;
""",
            post=dict(save=str(root / "mirror.blend")),
        )
        (root / "mirror.blend").replace(root / "camera.blend")
    finally:
        ba(session, "session.shutdown")
    approve(root)
    shot(root, "run", "guide")
    export(root, "mirror", "mirror")

    mirror = root / "mirror-reference.blend"
    (root / "camera.blend").rename(mirror)
    for edit in ("camera-rays", "holdout", "translation"):
        check_offscreen_edit(root, session, mirror, edit)


def check_offscreen_edit(root, session, mirror, edit):
    try:
        ba(session, "session.open", path=str(mirror))
        ba(
            session,
            "script.run",
            code="""
const subject = D.objects.get('Subject');
const mod = subject.modifiers.get('Cloud Points');
const id = mod.node_group.interface.items_tree.get('Mirror Enabled').identifier;
mod.properties.inputs[id].value = false;
if (params.edit === 'camera-rays') subject.visible_camera = false;
else if (params.edit === 'holdout') subject.is_holdout = true;
else subject.location.x += 0.25;
subject.update_tag();
const { Vector } = await import('mathutils');
const { world_to_camera_view } = await import('bpy_extras.object_utils');
C.scene.frame_set(1);
const evaluated = subject.evaluated_get(C.evaluated_depsgraph_get());
if (evaluated.visible_camera !== (params.edit !== 'camera-rays'))
  throw new Error('Unexpected Subject camera-ray visibility');
for (const x of [0.75, 1.0]) {
  const p = world_to_camera_view(C.scene, D.objects.get('Source Camera'), Vector([x, 0.6, 3.3]));
  if (!(p.z > 0 && p.x > 0 && p.x < 1 && p.y > 0 && p.y < 1))
    throw new Error('The source camera must see both Subject positions');
}
D.objects.get('Working Camera').delta_location.x = 100;
return true;
""",
            params=dict(edit=edit),
            post=dict(save=str(root / "offscreen.blend")),
        )
        (root / "offscreen.blend").replace(root / "camera.blend")
    finally:
        ba(session, "session.shutdown")
    approve(root)
    offscreen = root / shot(root, "run", "guide")["stages"]["guide"]["output"]
    masks = list((offscreen.parent / "frames").glob("*-subject.png"))
    assert len(masks) == 49
    for path in masks:
        assert not read_gray(path).any()
    export(root, edit, "geometry")


def check_integer_cameras(root):
    rows = json.loads('[{"pose":[[1,0,0,1],[0,1,0,2],[0,0,1,3],[0,0,0,1]],"k":[500,500,320,180]}]')
    target = root / "integer-cameras.npz"
    camera_archive(
        target,
        rows,
        {"distance": {"fromPoint": [0, 0, 0], "toPoint": [1, 0, 0], "metres": 2}},
        (640, 360),
        (672, 378),
        {"left": 0, "top": 3},
    )
    with np.load(target) as archive:
        np.testing.assert_allclose(archive["intrinsics"], [[525, 525, 336, 192]])
        np.testing.assert_allclose(archive["cam_c2w"][0, :3, 3], [0.5, -1.5, 1])


if __name__ == "__main__":
    with TemporaryDirectory(prefix="vista4d-test-") as tmp:
        check(Path(tmp) / "shot")
        check_integer_cameras(Path(tmp))
