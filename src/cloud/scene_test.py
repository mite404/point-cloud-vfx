import json
import subprocess
import sys
from collections import Counter
from pathlib import Path
from tempfile import TemporaryDirectory, TemporaryFile
from unittest.mock import patch

import cv2
import numpy as np
import OpenEXR

from src.cloud import cloud as worker

W, H = 40, 28
DX, DY = 2, 1
PW, PH = 44, 30
K = (27, 37, 17.25, 15.75)
VIEWS = [(0, np.zeros(3)), (0.19, np.array([0.65, -0.16, 0.21]))]
MARGIN = 4


def turn(vector, angle):
    x, y, z = np.moveaxis(vector, -1, 0)
    cos, sin = np.cos(angle), np.sin(angle)
    return np.stack((cos * x + sin * z, y, cos * z - sin * x), axis=-1)


def project(points, view):
    angle, origin = view
    x, y, z = turn(points - origin, -angle).T
    return np.column_stack((K[0] * x / z + K[2], K[1] * y / z + K[3]))


def scene(index):
    angle, origin = VIEWS[index]
    y, x = np.indices((H, W))
    rays = turn(np.stack(((x + 0.5 - K[2]) / K[0], (y + 0.5 - K[3]) / K[1], x * 0 + 1), -1), angle)
    front = (4 - origin[2]) / rays[..., 2]
    back = (6 - origin[2]) / rays[..., 2]
    depth = np.where(origin[0] + rays[..., 0] * front < 0, front, back)
    lo = [-0.65 + index * 0.65, -0.35, 2]
    hi = [0.25 + index * 0.65, 0.37, 2.4]
    with np.errstate(divide="ignore"):
        a, b = (lo - origin) / rays, (hi - origin) / rays
    enter, leave = np.minimum(a, b).max(axis=-1), np.maximum(a, b).min(axis=-1)
    box = (leave >= enter) & (enter > 0) & (enter < depth)
    depth[box] = enter[box]
    points = origin + rays * depth[..., None]
    depth[5, 4:7] = [0, -1, np.nan]
    depth[5, 7] = np.inf
    sky = y < 3
    subject = cv2.erode(box.astype(np.uint8), np.ones((5, 5), np.uint8)) > 0
    texture = np.round(points[..., :2] * 100).astype(int)
    picture = np.zeros((PH, PW, 3), np.uint8)
    picture[DY : DY + H, DX : DX + W] = np.stack(
        (texture[..., 0] % 256, texture[..., 1] % 256, np.where(box, 210, 31 + index * 55)), -1
    )
    return depth, points, box, sky, subject, picture


def write_inputs(root, scenes):
    for folder in ("solve/depths", "masks/subject", "masks/sky"):
        (root / folder).mkdir(parents=True)
    poses = np.tile(np.eye(4), (len(VIEWS), 1, 1))
    for i, (angle, origin) in enumerate(VIEWS):
        poses[i, :3, :3] = turn(np.eye(3), angle).T
        poses[i, :3, 3] = origin
    np.savez(root / "solve/cameras.npz", cam_c2w=poses, intrinsics=[K] * len(VIEWS))
    (root / "solve/result.json").write_text(
        json.dumps(
            dict(
                plate=dict(width=PW, height=PH),
                solve=dict(width=W, height=H),
                frameCount=len(VIEWS),
                fps=24,
                scale=dict(units="relative"),
                pixelTransform=dict(solveToPlate=[[1, 0, DX], [0, 1, DY], [0, 0, 1]]),
            )
        )
    )
    for i, (depth, _, _, sky, subject, _) in enumerate(scenes):
        with OpenEXR.File({}, {"Y": depth.astype(np.float16)}) as exr:
            exr.write(str(root / f"solve/depths/{i:05}.exr"))
        for name, mask in (("sky", sky), ("subject", subject)):
            assert cv2.imwrite(str(root / f"masks/{name}/{i:05}.png"), mask.astype(np.uint8) * 255)
    subprocess.run(
        [
            "ffmpeg",
            "-v",
            "error",
            "-f",
            "rawvideo",
            "-pixel_format",
            "rgb24",
            "-video_size",
            f"{PW}x{PH}",
            "-framerate",
            "24",
            "-i",
            "pipe:",
            "-vf",
            "scale=out_color_matrix=bt709:out_range=tv",
            "-pix_fmt",
            "yuv444p",
            "-c:v",
            "libx264",
            "-threads",
            "1",
            "-qp",
            "0",
            str(root / "plate.mov"),
        ],
        input=b"".join(s[-1].tobytes() for s in scenes),
        check=True,
    )


def read_cloud(prefix):
    xyz, rgb, source = (np.load(f"{prefix}-{name}.npy") for name in ("xyz", "rgb", "source"))
    assert xyz.shape == rgb.shape == source.shape == (len(xyz), 3)
    assert (xyz.dtype.str, rgb.dtype.str, source.dtype.str) == ("<f4", "|u1", "<u4")
    return xyz, rgb, source


def usable_pixels(depth, selected):
    for y, x in zip(*np.nonzero(selected), strict=True):
        z = depth[y, x]
        if not np.isfinite(z) or z <= 0:
            continue
        for ny, nx in ((y - 1, x), (y + 1, x), (y, x - 1), (y, x + 1)):
            if 0 <= ny < H and 0 <= nx < W:
                other = depth[ny, nx]
                if np.isfinite(other) and other > 0 and abs(z - other) > min(z, other) / 20:
                    break
        else:
            yield x, y


def static_voxels(scene, index, spacing):
    depth, geometry, _, sky, subject, _ = scene
    quantized = depth.astype(np.float16).astype(float)
    origin = VIEWS[index][1]
    voxels = {}
    for x, y in usable_pixels(quantized, ~sky):
        if subject[max(0, y - MARGIN) : y + MARGIN + 1, max(0, x - MARGIN) : x + MARGIN + 1].any():
            continue
        ray = geometry[y, x] - origin
        point = origin + ray * (quantized[y, x] / depth[y, x])
        cell = tuple(np.floor(point.astype(np.float32).astype(float) / spacing))
        voxels.setdefault(cell, (index, x, y))
    return voxels


def verify_merge(xyz, source, scenes, spacing):
    cells = np.floor(xyz.astype(float) / spacing)
    actual = {tuple(cell): tuple(pixel) for cell, pixel in zip(cells, source, strict=True)}
    assert len(actual) == len(xyz), "duplicate set voxel"
    first, second = (static_voxels(scene, i, spacing) for i, scene in enumerate(scenes))
    for index, (view, other) in enumerate(((first, second), (second, first))):
        unique = view.keys() - other.keys()
        assert unique, f"fixture needs a voxel unique to view {index}"
        assert unique <= actual.keys(), f"lost static voxels unique to view {index}"
    shared = first.keys() & second.keys()
    assert shared, "fixture needs shared static voxels"
    assert all(actual.get(cell) == first[cell] for cell in shared), "shared voxel lost first sample"


def verify(root, out, scenes, spacing, density):
    decoded = subprocess.check_output(
        [
            "ffmpeg",
            "-v",
            "error",
            "-i",
            str(root / "plate.mov"),
            "-vf",
            "scale=in_color_matrix=bt709:in_range=tv",
            "-f",
            "rawvideo",
            "-pix_fmt",
            "rgb24",
            "pipe:",
        ]
    )
    plates = np.frombuffer(decoded, np.uint8).reshape(len(VIEWS), PH, PW, 3)
    clouds = [read_cloud(out / "set")]
    for i in range(len(VIEWS)):
        cloud = read_cloud(out / f"subject/{i:05}")
        assert len(cloud[0]) > 0 and (cloud[2][:, 0] == i).all()
        depth, geometry, _, sky, subject, _ = scenes[i]
        quantized = depth.astype(np.float16).astype(float)
        expected = set(usable_pixels(quantized, subject & ~sky))
        actual = [tuple(pixel) for pixel in cloud[2][:, 1:]]
        assert len(set(actual)) == len(actual) and set(actual) <= expected
        if density == "full":
            assert set(actual) == expected, "full mode lost usable subject pixels"
        else:
            cells = {(x, y): tuple(np.floor(geometry[y, x] / spacing)) for x, y in expected}
            counts = Counter(cells.values())
            assert max(counts.values()) > 1, "fixture must put usable pixels in the same voxel"
            assert Counter(cells[pixel] for pixel in actual) == dict.fromkeys(counts, 1)
        clouds.append(cloud)
    for layer, (xyz, rgb, source) in enumerate(clouds):
        assert np.isfinite(xyz).all()
        for i, (depth, points, _, sky, subject, _) in enumerate(scenes):
            saved = source[:, 0] == i
            x, y = source[saved, 1:].T
            assert (np.isfinite(depth[y, x]) & (depth[y, x] > 0)).all()
            assert not sky[y, x].any()
            assert np.array_equal(rgb[saved], plates[i, y + DY, x + DX])
            if layer:
                assert subject[y, x].all()
            assert not ((y == 5) & (x >= 4) & (x <= 7)).any()
            for dy, dx in ((-1, 0), (1, 0), (0, -1), (0, 1)):
                neighbour = depth[
                    (y.astype(int) + dy).clip(0, H - 1), (x.astype(int) + dx).clip(0, W - 1)
                ]
                actual = depth[y, x]
                usable = np.isfinite(neighbour) & (neighbour > 0)
                assert np.all(
                    np.abs(actual[usable] - neighbour[usable])
                    <= 0.05 * np.minimum(actual[usable], neighbour[usable])
                )
            for view, expected in (
                (i, np.column_stack((x + 0.5, y + 0.5))),
                (1 - i, project(points[y, x], VIEWS[1 - i])),
            ):
                errors = np.linalg.norm(project(xyz[saved], VIEWS[view]) - expected, axis=1)
                assert np.all(errors <= 0.5), ("projection", layer, i, view, errors.max())
    xyz, _, source = clouds[0]
    verify_merge(xyz, source, scenes, spacing)
    # The second camera sees beyond the first camera's frame. Those points must survive the merge.
    assert np.any(project(xyz, VIEWS[0])[:, 0] > W + 1)
    # This swept volume includes both box positions and the unmasked silhouette fringe.
    swept = ((xyz >= [-0.651, -0.351, 1.999]) & (xyz <= [0.901, 0.371, 2.401])).all(axis=1)
    assert not swept.any(), "subject ghosts in set"
    for i, (_, _, box, _, _, _) in enumerate(scenes):
        x, y = source[source[:, 0] == i, 1:].T
        assert not box[y, x].any()
    report = json.loads((out / "result.json").read_text())
    assert report["setCount"] == len(clouds[0][0])
    assert report["subjectCounts"] == [len(c[0]) for c in clouds[1:]]


def settings(density):
    # These checks compare every point with its own plate pixel, which edge cleanup may move.
    return dict(density=density, pointSpacing=0.173, subjectMarginPixels=MARGIN, cleanEdges=False)


def run_worker(root, out, density, **changes):
    return subprocess.check_output(
        [
            sys.executable,
            "-B",
            "-m",
            "src.cloud.cloud",
            str(root / "plate.mov"),
            str(root / "solve"),
            str(root / "masks"),
            str(out),
            json.dumps({**settings(density), **changes}),
        ],
        text=True,
    )


def check_geometry(root, scenes):
    for density in ("full", "preview"):
        out = root / density
        out.mkdir()
        result = run_worker(root, out, density)
        assert not result.strip(), result
        verify(root, out, scenes, settings(density)["pointSpacing"], density)


WALL, PILLAR, NEAR, FAR = (
    (12, (90, 110, 150)),
    (6, (200, 180, 150)),
    (5, (40, 30, 30)),
    (9, (30, 60, 40)),
)


def blurred_scene(performers):
    """A pillar and two performers before a wall, with the blur a real solve leaves at outlines."""
    depth = np.full((H, W), WALL[0], np.float32)
    picture = np.full((H, W, 3), WALL[1], np.uint8)
    subject = np.zeros((H, W), bool)
    depth[:, 100:200], picture[:, 100:200] = PILLAR
    if performers:
        for left, (z, colour) in ((400, NEAR), (700, FAR)):
            box = np.s_[150:400, left : left + 60]
            depth[box], picture[box] = z, colour
            # The matte holds some wall on every side but the right, where it stops short.
            subject[146:404, left - 4 : left + 57] = True
    depth, picture = cv2.blur(depth, (5, 5)), cv2.blur(picture, (5, 5))
    if performers:
        depth[250:256, 425:431] = WALL[0]  # The wall's depth showing through a performer.
        subject[60:65, 560:565] = True
    return depth, None, None, np.zeros((H, W), bool), subject, picture


def check_edges(root):
    still = [(0, np.zeros(3))] * 2
    lens = (900, 900, 960, 270)
    with patch.multiple(
        sys.modules[__name__], VIEWS=still, W=1920, H=540, PW=1920, PH=540, DX=0, DY=0, K=lens
    ):
        # The second frame has no performer.
        write_inputs(root, [blurred_scene(True), blurred_scene(False)])
    clouds = {}
    for clean in (False, True):
        out = root / str(clean)
        out.mkdir()
        changes = dict(cleanEdges=clean, pointSpacing=0.001, subjectMarginPixels=3)
        result = run_worker(root, out, "full", **changes)
        assert not result.strip(), result
        clouds[clean] = [read_cloud(out / name) for name in ("set", "subject/00000")]
        assert len(read_cloud(out / "subject/00001")[0]) == 0

    def on(cloud, surface):
        return np.isclose(cloud[0][:, 2], surface[0], rtol=0.01)

    (hall, performers), (raw_hall, _) = clouds[True], clouds[False]
    assert (on(hall, PILLAR) | on(hall, WALL)).all(), "a point floats between two surfaces"
    for surface in (PILLAR, WALL):
        colours = hall[1][on(hall, surface)].astype(int)
        assert np.abs(colours - surface[1]).max() <= 6, "an outline kept the other surface's colour"
    width, raw_width = (
        len(np.unique(cloud[2][on(cloud, PILLAR), 1])) for cloud in (hall, raw_hall)
    )
    assert raw_width < width <= 100, ("pillar width", raw_width, width)

    x, y = performers[2][:, 1:].T
    for surface, left in ((NEAR, 400), (FAR, 700)):
        mine = (x >= left - 4) & (x < left + 64)
        assert on(performers, surface)[mine].all(), "a performer left their own depth"
        assert 54 * 250 <= mine.sum() <= 58 * 254, ("performer area", mine.sum())
        assert np.abs(performers[1][mine].astype(int) - WALL[1]).max(axis=1).min() > 10
    assert ((x == 428) & (y == 253)).any(), "the hole in the performer stayed open"
    assert not ((x > 500) & (x < 650)).any(), "a loose speck survived"


def check_report(root):
    for linked in (True, False):
        out = root / str(linked)
        out.mkdir()
        report = out / "result.json"
        target = root / "preserved.json" if linked else report
        target.write_text("preserve me")
        if linked:
            report.symlink_to(target)
        result = run_worker(root, out, "full")
        assert target.read_text() == "preserve me", "cloud overwrote an existing report target"
        assert "exists" in result and "result.json" in result, result


def check_subject(root):
    out, outside = root / "cloud", root / "outside"
    out.mkdir()
    outside.mkdir()
    original_decode = worker.decoded_pictures

    def move_directory(*args):
        for i, frame in enumerate(original_decode(*args)):
            if i == 1:
                assert {path.name for path in out.iterdir()} == {"subject"}, (
                    "temporary voxel storage must stay outside staging"
                )
                (out / "subject").rename(out / "original-subject")
                (out / "subject").symlink_to(outside, target_is_directory=True)
            yield frame

    with patch.object(worker, "decoded_pictures", move_directory):
        worker.build(root / "plate.mov", root / "solve", root / "masks", out, settings("full"))
    assert not list(outside.iterdir()), "cloud followed the replacement subject link"
    assert (out / "original-subject/00001-source.npy").is_file()


def check_voxels():
    rng = np.random.default_rng(3)
    # The second view reaches past the 2^20 cells that pack into one integer, on both sides.
    views = [np.zeros(2000, worker.POINT) for _ in range(3)]
    for index, (rows, reach) in enumerate(zip(views, (4, 2**21, 4), strict=True)):
        rows["xyz"] = rng.uniform(-4, 4, (2000, 3))
        rows["xyz"][::2, index] *= reach / 4
        rows["source"][:] = [[index, i, i] for i in range(2000)]
    expected: dict[tuple, bytes] = {}
    for row in np.concatenate(views):
        expected.setdefault(tuple(np.floor(row["xyz"].astype(float))), row.tobytes())
    with TemporaryFile() as file:
        voxels = worker.Voxels(file, 1)
        for rows in views:
            voxels.add(rows)
        saved = b"".join(batch.tobytes() for batch in voxels.batches())
    assert saved == b"".join(expected[cell] for cell in sorted(expected)), (
        "lost voxel order or point"
    )


if __name__ == "__main__":
    scratch = Path(".amp/in").resolve()
    scratch.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=scratch, prefix="cloud-test-") as tmp:
        root = Path(tmp)
        scenes = [scene(i) for i in range(len(VIEWS))]
        write_inputs(root, scenes)
        match sys.argv[1]:
            case "geometry":
                check_geometry(root, scenes)
            case "edges":
                check_edges(root / "blurred")
            case "report":
                check_report(root)
            case "subject":
                check_subject(root)
            case "voxels":
                check_voxels()
