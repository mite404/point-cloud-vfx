import json
import subprocess
import sys
from collections import Counter
from pathlib import Path
from tempfile import TemporaryDirectory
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
        expected = set()
        for y, x in zip(*np.nonzero(subject & ~sky), strict=True):
            z = quantized[y, x]
            if not np.isfinite(z) or z <= 0:
                continue
            for ny, nx in ((y - 1, x), (y + 1, x), (y, x - 1), (y, x + 1)):
                if 0 <= ny < H and 0 <= nx < W:
                    other = quantized[ny, nx]
                    if np.isfinite(other) and other > 0 and abs(z - other) > min(z, other) / 20:
                        break
            else:
                expected.add((x, y))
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
    assert len(np.unique(np.floor(xyz.astype(np.float64) / spacing), axis=0)) == len(xyz)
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
    return dict(density=density, pointSpacing=0.173, subjectMarginPixels=4)


def run_worker(root, out, density):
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
            json.dumps(settings(density)),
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
                (out / "subject").rename(out / "original-subject")
                (out / "subject").symlink_to(outside, target_is_directory=True)
            yield frame

    with patch.object(worker, "decoded_pictures", move_directory):
        worker.build(root / "plate.mov", root / "solve", root / "masks", out, settings("full"))
    assert not list(outside.iterdir()), "cloud followed the replacement subject link"
    assert (out / "original-subject/00001-source.npy").is_file()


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
            case "report":
                check_report(root)
            case "subject":
                check_subject(root)
