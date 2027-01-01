import ctypes
import json
import os
import shutil
import subprocess
import uuid
from pathlib import Path
from tempfile import TemporaryDirectory

import cv2
import numpy as np

from src.scene.scene_test import EVALUATE, ba, inputs, shot

CAMERAS = """
const source = D.objects.get('Source Camera'), work = D.objects.get('Working Camera');
if (!work) throw new Error('Missing Working Camera');
const { Vector } = await import('mathutils');
const { world_to_camera_view } = await import('bpy_extras.object_utils');
const s = C.scene;
const keys = id => id.animation_data.action.layers[0].strips[0].channelbags[0].fcurves.values()
  .map(curve => [curve.data_path, curve.array_index,
                 curve.keyframe_points.values().map(point => [...point.co])]);
function view(ob, points) {
  return points.map(point => world_to_camera_view(s, ob, Vector(point)).x);
}
return {
  sourceKeys: [keys(source), keys(source.data)],
  independent: [source, source.data].every((id, i) => {
    const other = [work, work.data][i];
    return id.name !== other.name &&
           id.animation_data.action.name !== other.animation_data.action.name;
  }),
  unlocked: [...work.lock_location, ...work.lock_rotation, ...work.lock_scale].every(x => !x),
  frames: [1, 2, 3].map(f => {
    s.frame_set(f);
    const pos = ob => [[...ob.location], [...ob.rotation_quaternion], ob.data.lens];
    const points = [[0,2,0], [0,5,0], [1,5,0], [-1,5,0]];
    return [pos(source), pos(work), view(source, points), view(work, points)];
  }),
};
"""

GEOMETRY = """
const s = C.scene, work = D.objects.get('Working Camera');
work.animation_data_clear();
work.data.animation_data_clear();
work.rotation_mode = 'XYZ';
work.rotation_euler = [Math.PI/2, 0, 0];
work.data.lens = 36;
work.data.shift_x = work.data.shift_y = 0;
s.render.pixel_aspect_x = s.render.pixel_aspect_y = 1;
for (const [frame, x] of [[1, 0], [2, params.x], [3, 0]]) {
  work.location = [x, 0, 0];
  work.keyframe_insert('location', {frame});
}
const subject = D.objects.get('Subject 00000').data;
subject.vertices[0].co = [-1, 4, 0];
subject.vertices[1].co = [1, 4, 0];
subject.update();
const set = D.objects.get('Set').data;
set.vertices[0].co = [0, 4, 0];
set.update();
return true;
"""


def write_manifest(root, **fields):
    path = root / "shot.json"
    path.write_text(json.dumps(json.loads(path.read_text()) | fields))


def open_working_copy(root, session, scene):
    copy = root / "editable.blend"
    shutil.copyfile(scene, copy)
    ba(session, "session.open", path=str(copy))


def refused(root, reason, stage="guide"):
    reply = subprocess.run(
        ["bun", "src/shot/cli.ts", "run", str(root), stage],
        capture_output=True,
        env=os.environ | {"COMFYUI_URL": "http://127.0.0.1:1"},
        text=True,
        check=False,
    )
    assert reply.returncode and reason in reply.stderr, reply.stderr
    return json.loads((root / "shot.json").read_text())


def check_blocked_stage(root):
    inputs(root, 160, 90, 3, False, False, markers=True)
    blocked = refused(root, "Coverage is stale or missing")
    assert blocked["run"]["stage"] == "coverage" and "scene" in blocked["verified"], blocked["run"]


def render(root, session, name, frame=1):
    png = root / f"{name}.png"
    result = ba(session, "render.frame", path=str(png), frame=frame, samples=4, attach="none")
    return result["camera"], cv2.imread(str(png))


def check_editable(root, session):
    inputs(root, 140, 60, 2, False, True)
    shot(root, "run", "scene")
    reply = subprocess.run(["bash", "scripts/edit-scene.sh", str(root)], capture_output=True)
    assert reply.returncode == 0, reply.stderr.decode()
    artist = root / "camera.blend"
    ba(session, "session.open", path=str(artist))
    edited = root / "edited.blend"
    ba(
        session,
        "script.run",
        code=EVALUATE,
        params=dict(density="Full", radius=0.12, render=True),
        post=dict(save=str(edited)),
    )
    edited.replace(artist)
    ba(session, "session.open", path=str(artist))
    plate = ba(
        session,
        "script.run",
        code="""
const clip = C.scene.camera.data.background_images.values()[0].clip;
return [clip.filepath, [...clip.size], clip.frame_duration];
""",
    )["result"]
    assert plate == ["//plate.mov", [140, 60], 2], plate
    _, image = render(root, session, "editable-full")
    b, g, r = image.astype(np.int16).transpose(2, 0, 1)
    assert (g > np.maximum(r, b) + 64).any(), "full-only green marker missing after reopen"
    assert shot(root, "run", "coverage")["stages"]["coverage"]["state"] == "verified"

    ba(
        session,
        "script.run",
        code="""
const marker = C.scene.timeline_markers.new('Wrong camera', {frame:2});
marker.camera = D.objects.get('Source Camera');
""",
        post=dict(save=str(edited)),
    )
    edited.replace(artist)
    refused(root, "Working Camera must be active throughout coverage", "coverage")


def check_preset(root, session):
    inputs(root, 160, 90, 3, False, False, markers=True)
    for move in (dict(kind="slide", amount=0.4), dict(kind="orbit", amount=30, target=[0, 4, 0])):
        write_manifest(root, scene=dict(move=move))
        reviewed = shot(root, "run", "coverage")["stages"]["coverage"]
        scene = (root / reviewed["output"]).with_name("camera.blend")
        ba(session, "session.open", path=str(scene))
        for frame in (1, 3):
            camera, image = render(root, session, f"{move['kind']}-{frame}", frame)
            assert camera == "Working Camera" and image is not None, (move, frame, camera)


def check_repair(root, session):
    inputs(root, 160, 90, 3, False, False, markers=True)
    first = shot(root, "run", "coverage")["stages"]
    write_manifest(
        root,
        sceneApproval=dict(inputHash=first["guide"]["inputHash"], approvedBy="test"),
        standIn=dict(width=160, height=90, frameCount=3),
    )
    refused(root, "Spend approval required.", "generation")
    old = shot(root, "plan", "guide")["stages"]["guide"]
    assert old["state"] == "verified"
    report = root / first["coverage"]["output"]
    report.with_name("camera.blend").unlink()
    fixed = shot(root, "run", "coverage")["stages"]["coverage"]
    assert fixed["output"] != first["coverage"]["output"]
    assert fixed["outputHash"] == first["coverage"]["outputHash"]
    guide = shot(root, "run", "guide")["stages"]["guide"]
    assert guide["output"] != old["output"]
    acceptance = json.loads((root / guide["output"]).read_text())
    assert acceptance["reviewedCoverage"] == fixed["output"]
    ba(session, "session.open", path=str((root / fixed["output"]).with_name("camera.blend")))


def check(root, session):
    inputs(root, 160, 90, 3, False, False, lenses=[(50, 50, 25, 15)] * 3, markers=True)

    def built(**scene):
        write_manifest(root, scene=scene)
        return (root / shot(root, "run", "scene")["stages"]["scene"]["output"]).with_name(
            "camera.blend"
        )

    def inspect(path):
        ba(session, "session.open", path=str(path))
        result = ba(session, "script.run", code=CAMERAS)["result"]
        assert result["independent"] and result["unlocked"]
        return result["sourceKeys"], np.asarray(result["frames"], dtype=object)

    keys, base = inspect(built())
    assert all(source == work for source, work, *_ in base)
    slide_keys, slide = inspect(built(move=dict(kind="slide", amount=0.4)))
    orbit_keys, orbit = inspect(built(move=dict(kind="orbit", amount=30, target=[0, 4, 0])))
    for copy_keys, frames in ((slide_keys, slide), (orbit_keys, orbit)):
        assert copy_keys == keys
        assert frames[:, 0].tolist() == base[:, 0].tolist()
        assert frames[-1, 1] != frames[-1, 0]
    np.testing.assert_allclose(np.linalg.norm(orbit[-1, 1][0] - np.array([0, 4, 0])), 4)
    near, far, flat_right, flat_left = np.subtract(slide[-1, 3], slide[-1, 2])
    assert abs(near) > 2 * abs(far) > 0
    np.testing.assert_allclose([flat_right, flat_left], far, atol=1e-6)

    edited = root / "rolled.blend"
    ba(
        session,
        "script.run",
        code="""
const {Quaternion, Vector} = await import('mathutils');
C.scene.frame_set(2);
const work = D.objects.get('Working Camera');
work.rotation_quaternion = Quaternion(work.rotation_quaternion)
  .matmul(Quaternion(Vector([0,0,1]), 0.2));
work.keyframe_insert('rotation_quaternion', {frame:2});
work.data.lens = 45;
work.data.keyframe_insert('lens', {frame:2});
""",
        post=dict(save=str(edited)),
    )
    edit_keys, edited_frames = inspect(edited)
    assert edit_keys == keys and edited_frames[:, 0].tolist() == base[:, 0].tolist()
    assert edited_frames[1, 1][2] == 45 and edited_frames[1, 1][1] != orbit[1, 1][1]

    scene = built()
    artist = root / "camera.blend"

    def save_move(x):
        open_working_copy(root, session, scene)
        ba(session, "script.run", code=GEOMETRY, params=dict(x=x))
        ba(
            session,
            "script.run",
            code=EVALUATE,
            params=dict(density="Preview", radius=2.3, render=True),
        )
        ba(
            session,
            "script.run",
            code="""
const o = D.objects.get('Subject');
const id = o.modifiers[0].node_group.interface.items_tree.get('Radius').identifier;
o.modifiers[0].properties.inputs[id].value = 0.18;
o.update_tag();
return true;
""",
            post=dict(save=str(artist)),
        )

    save_move(12)
    report = root / shot(root, "run", "coverage")["stages"]["coverage"]["output"]
    data = json.loads(report.read_text())
    frames = data["frames"]
    assert [row["frame"] for row in frames] == [1, 2, 3], "missing middle frame"
    assert [row["frameHoleShare"] for row in frames] == [0, 1, 0], frames
    assert data["worstFrame"] == 2
    assert frames[1]["subjectHoleShare"] is None
    assert 0.4 < frames[0]["subjectHoleShare"] < 0.95, frames[0]
    sheet = cv2.imread(str(report.with_name("coverage.png")))
    assert sheet is not None and np.any(np.all(sheet == [255, 0, 255], axis=2))

    refused(root, "Scene approval required")
    approved = shot(root, "plan", "guide")["stages"]["guide"]["inputHash"]
    write_manifest(root, sceneApproval=dict(inputHash=approved, approvedBy="fixture artist"))
    guide = shot(root, "run", "guide")["stages"]["guide"]
    assert guide["state"] == "verified"
    original = artist.read_bytes()
    revised = root / "revised.blend"
    ba(session, "session.open", path=str(artist))
    ba(
        session,
        "script.run",
        code="""
C.scene.frame_set(2);
const work = D.objects.get('Working Camera');
work.location.x += 0.01;
work.keyframe_insert('location', {frame:2, index:0});
""",
        post=dict(save=str(revised)),
    )
    revised.replace(artist)
    refused(root, "Coverage is stale")
    saved = report.with_name("camera.blend")
    assert saved.is_file() and saved.read_bytes() == original
    assert report.with_name("plate.mov").read_bytes() == scene.with_name("plate.mov").read_bytes()
    for asset in scene.with_name("cloud-full").iterdir():
        assert (saved.parent / "cloud-full" / asset.name).read_bytes() == asset.read_bytes()
    ba(session, "session.open", path=str(saved))
    result = ba(
        session,
        "script.run",
        code="""
C.scene.frame_set(2);
return D.objects.get('Working Camera').location.x;
""",
    )
    assert result["result"] == 12
    rebuilt = root / shot(root, "run", "coverage")["stages"]["coverage"]["output"]
    assert rebuilt.read_bytes() == report.read_bytes(), "tiny edit changed the coverage numbers"
    acceptance = json.loads((root / guide["output"]).read_text())
    assert root / acceptance["reviewedCoverage"] == report
    refused(root, "Stale scene approval")
    approved = shot(root, "plan", "guide")["stages"]["guide"]["inputHash"]
    write_manifest(root, sceneApproval=dict(inputHash=approved, approvedBy="fixture artist"))
    assert shot(root, "run", "guide")["stages"]["guide"]["state"] == "verified"


def check_mirror(root, session):
    inputs(root, 160, 90, 4, False, False, markers=True)
    output = root / shot(root, "run", "scene")["stages"]["scene"]["output"]
    open_working_copy(root, session, output.with_name("camera.blend"))
    ba(session, "script.run", code=GEOMETRY, params=dict(x=0))
    ba(
        session,
        "script.run",
        code=EVALUATE,
        params=dict(density="Preview", radius=0.18, render=True),
    )
    ba(
        session,
        "script.run",
        code="""
const subject = D.objects.get('Subject');
const plane = D.objects.get('Mirror Plane');
const mod = subject.modifiers[0];
const id = mod.node_group.interface.items_tree.get('Mirror Enabled').identifier;
mod.properties.inputs[id].value = true;
subject.update_tag();
for (const [frame, x] of [[1, -0.45], [2, 0.15], [3, 0.15], [4, -1]]) {
    plane.location = [x,0,0];
    plane.keyframe_insert('location', {frame});
    const points = D.objects.get('Subject 0000' + (frame - 1)).data;
    const original = frame === 4 ? -3 : -1;
    points.vertices[0].co = [original,4,0];
    points.vertices[1].co = [frame === 3 ? -0.25 : original,4,0];
    points.update();
}
""",
        post=dict(save=str(root / "camera.blend")),
    )
    report = root / shot(root, "run", "coverage")["stages"]["coverage"]["output"]
    gaps = [row["subjectHoleShare"] for row in json.loads(report.read_text())["frames"]]
    assert max(gaps[:2]) < 0.17 and abs(gaps[1] - gaps[0]) < 0.06, gaps
    assert gaps[2] > max(gaps[:2]) + 0.2, gaps
    assert gaps[3] is not None and gaps[3] < 0.17, gaps


def check_copies(root, session):
    inputs(root, 160, 90, 3, False, False, markers=True)
    output = root / shot(root, "run", "scene")["stages"]["scene"]["output"]
    open_working_copy(root, session, output.with_name("camera.blend"))
    ba(session, "script.run", code=GEOMETRY, params=dict(x=0))
    ba(
        session,
        "script.run",
        code=EVALUATE,
        params=dict(density="Preview", radius=0.18, render=True),
    )
    ba(
        session,
        "script.run",
        code="""
for (const name of ['Subject 00000', 'Subject 00001', 'Subject 00002']) {
  const points = D.objects.get(name).data;
  points.vertices[0].co = [-1, 4, 0];
  points.vertices[1].co = [-1, 4, 0];
  points.update();
}
const copy = D.objects.get('Subject').copy();
C.scene.collection.objects.link(copy);
copy.location = [2, 0, 0];
copy.hide_render = true;
copy.keyframe_insert('hide_render', {frame: 1});
copy.hide_render = false;
copy.keyframe_insert('hide_render', {frame: 2});
""",
        post=dict(save=str(root / "camera.blend")),
    )
    output = root / shot(root, "run", "coverage")["stages"]["coverage"]["output"]
    rows = json.loads(output.read_text())["frames"]
    assert rows[1]["frameHoleShare"] < rows[0]["frameHoleShare"], rows
    assert all(row["subjectHoleShare"] < 0.17 for row in rows), rows


def check_animated_set(root, session):
    inputs(root, 160, 90, 3, False, False, markers=True)
    output = root / shot(root, "run", "scene")["stages"]["scene"]["output"]
    open_working_copy(root, session, output.with_name("camera.blend"))
    ba(session, "script.run", code=GEOMETRY, params=dict(x=0))
    ba(
        session,
        "script.run",
        code=EVALUATE,
        params=dict(density="Preview", radius=0.18, render=True),
    )
    ba(
        session,
        "script.run",
        code="""
const set = D.objects.get('Set');
const tree = set.modifiers.get('Cloud Points').node_group;
const points = tree.nodes.values().find(n => n.bl_idname === 'GeometryNodeMeshToPoints');
const clock = tree.nodes.new('GeometryNodeInputSceneTime');
const grow = tree.nodes.new('ShaderNodeMath');
grow.operation = 'MULTIPLY';
grow.inputs[1].default_value = 0.15;
tree.links.new(clock.outputs['Frame'], grow.inputs[0]);
tree.links.new(grow.outputs[0], points.inputs['Radius']);
// Unused nodes must not stop the review.
tree.nodes.new('GeometryNodeInputSceneTime');
tree.nodes.new('ShaderNodeMath');
// The subject shares this graph, so it would grow too.
D.objects.get('Subject').hide_render = true;
set.update_tag();
""",
        post=dict(save=str(root / "camera.blend")),
    )
    report = root / shot(root, "run", "coverage")["stages"]["coverage"]["output"]
    holes = [row["frameHoleShare"] for row in json.loads(report.read_text())["frames"]]
    assert holes[0] > holes[1] > holes[2], f"the set's own animation must reach coverage: {holes}"


def check_external(root, session):
    inputs(root, 160, 90, 3, False, False, markers=True)
    output = root / shot(root, "run", "scene")["stages"]["scene"]["output"]
    scene = output.with_name("camera.blend")
    external = root / "target.blend"
    ba(session, "session.reset")
    ba(
        session,
        "script.run",
        code="""
const target = D.objects.new('Aim', null);
C.scene.collection.objects.link(target);
target.location = [1,4,0];
""",
        post=dict(save=str(external)),
    )
    open_working_copy(root, session, scene)
    ba(session, "asset.load", path=str(external), datablocks=dict(objects=["Aim"]), link=True)
    artist = root / "camera.blend"
    ba(
        session,
        "script.run",
        code="""
const target = D.objects.get('Aim');
C.scene.collection.objects.link(target);
const track = D.objects.get('Working Camera').constraints.new('TRACK_TO');
track.target = target;
track.track_axis = 'TRACK_NEGATIVE_Z';
track.up_axis = 'UP_Y';
""",
        post=dict(save=str(artist)),
    )
    libc = ctypes.CDLL(None, use_errno=True)
    watch = libc.inotify_init1(os.O_NONBLOCK | os.O_CLOEXEC)
    assert watch >= 0
    try:
        assert libc.inotify_add_watch(watch, os.fsencode(external), 32) >= 0  # IN_OPEN
        ba(session, "session.shutdown")
        ba(session, "session.open", path=str(artist))
        assert os.read(watch, 4096), "positive control did not read the linked target"
        assert "coverage" not in refused(root, "Linked Blender library", "coverage")["verified"]
        try:
            accessed = os.read(watch, 4096)
        except BlockingIOError:
            accessed = b""
        assert not accessed, "coverage read the external target before rejecting it"
    finally:
        os.close(watch)
    artist.unlink()
    open_working_copy(root, session, scene)
    ba(
        session,
        "script.run",
        code="""
const node = D.node_groups.get('Cloud Points').nodes.values()
  .find(n => n.bl_idname === 'FunctionNodeFormatString');
node.inputs['Format'].default_value = '//../frame-{Frame}.ply';
""",
        post=dict(save=str(artist)),
    )
    assert "coverage" not in refused(root, "Unverified PLY path", "coverage")["verified"]


if __name__ == "__main__":
    scratch = Path(".amp/in").resolve()
    scratch.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=scratch, prefix="reshoot-test-") as directory:
        check_blocked_stage(Path(directory) / "check_blocked_stage")
        for case in (
            check_mirror,
            check_animated_set,
            check_copies,
            check_external,
            check,
            check_editable,
            check_preset,
            check_repair,
        ):
            # Baku 0.7.5 can retain stale geometry-node inputs across scene opens.
            session = f"reshoot-test-{uuid.uuid4()}"
            try:
                case(Path(directory) / case.__name__, session)
            finally:
                ba(session, "session.shutdown")
