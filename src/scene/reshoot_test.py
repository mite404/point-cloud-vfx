import json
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


def refused(root, reason):
    reply = subprocess.run(
        ["bun", "src/shot/cli.ts", "run", str(root), "guide"],
        capture_output=True,
        text=True,
        check=False,
    )
    assert reply.returncode and reason in reply.stderr, reply.stderr
    assert "guide" not in json.loads((root / "shot.json").read_text())["verified"]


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
        ba(session, "session.open", path=str(scene))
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
    rebuilt = root / shot(root, "run", "coverage")["stages"]["coverage"]["output"]
    assert rebuilt.read_bytes() == report.read_bytes(), "tiny edit changed the coverage numbers"
    refused(root, "Stale scene approval")
    approved = shot(root, "plan", "guide")["stages"]["guide"]["inputHash"]
    write_manifest(root, sceneApproval=dict(inputHash=approved, approvedBy="fixture artist"))
    assert shot(root, "run", "guide")["stages"]["guide"]["state"] == "verified"


if __name__ == "__main__":
    scratch = Path(".amp/in").resolve()
    scratch.mkdir(parents=True, exist_ok=True)
    session = f"reshoot-test-{uuid.uuid4()}"
    with TemporaryDirectory(dir=scratch, prefix="reshoot-test-") as directory:
        try:
            check(Path(directory) / "shot", session)
        finally:
            ba(session, "session.shutdown")
