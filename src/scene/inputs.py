import json
import sys
from pathlib import Path

import numpy as np

from src.solve.validate import cameras


def describe(root, settings):
    solve = json.loads((root / "solve.json").read_text())
    cloud = json.loads((root / "cloud.json").read_text())
    count = solve["frameCount"]
    if (
        len(cloud["subjectCounts"]) != count
        or cloud["frameCount"] != count
        or solve["fps"] != 24
        or cloud["fps"] != 24
        or cloud["pixelTransform"] != solve["pixelTransform"]
        or cloud["scale"] != solve["scale"]
    ):
        raise ValueError("Scene inputs disagree on frame count, timing, scale or pixel transform")
    pixel = np.asarray(solve["pixelTransform"]["solveToPlate"], dtype=float)
    if (
        pixel.shape != (3, 3)
        or not np.isfinite(pixel).all()
        or not np.array_equal(pixel[2], [0, 0, 1])
        or pixel[0, 1] != 0
        or pixel[1, 0] != 0
        or min(pixel[0, 0], pixel[1, 1]) <= 0
    ):
        raise ValueError("Scene requires an axis-aligned solve-to-plate pixel transform")

    origin = np.zeros(3)
    up = np.array([0, -1, 0])
    if "ground" in settings:
        ground = settings["ground"]
        origin, up = np.asarray(ground["origin"]), np.asarray(ground["normal"])
        length = np.linalg.norm(up)
        if not np.isfinite(length) or length == 0:
            raise ValueError("Ground normal must have a finite, nonzero length")
        up = up / length
    right = np.array([1.0, 0, 0])
    if abs(right @ up) > 0.99:
        right = np.array([0, 0, -1.0])
    right = right - (right @ up) * up
    right /= np.linalg.norm(right)
    basis = np.stack((right, np.cross(up, right), up))

    factor = 1.0
    scale = dict(units=solve["scale"]["units"])
    if "distance" in settings:
        distance = settings["distance"]
        length = np.linalg.norm(np.asarray(distance["toPoint"]) - distance["fromPoint"])
        if not np.isfinite(length) or length == 0:
            raise ValueError("Scale anchor endpoints must be a finite, nonzero distance apart")
        factor = distance["metres"] / length
        scale = dict(units="metres", metresPerUnit=factor)
    elif scale["units"] == "metres":
        scale["metresPerUnit"] = 1  # The solve already used metres.
    affine = np.column_stack((basis * factor, -(basis @ origin) * factor))

    width, height = (solve["plate"][k] for k in ("width", "height"))
    # Horizontal sensor fit uses the plate width even for portrait plates.
    # Pi3X local +Y/+Z become camera-local -Y/-Z in Blender.
    camera_axes = np.diag([1, -1, -1])
    frames = []
    for pose, k in cameras(root / "cameras.npz", count):
        fx, fy = pixel.diagonal()[:2] * k[:2]
        cx, cy = (pixel @ [*k[2:], 1])[:2]
        lens = 36 * fx / width
        if not np.isfinite([*pose.ravel(), fx, fy, cx, cy]).all() or fx <= 0 or fy <= 0:
            raise ValueError("Non-finite camera or non-positive focal length")
        aspect = fx / fy
        if not 1 / 200 <= aspect <= 200 or lens < 1:
            raise ValueError("Camera intrinsics fall outside Blender lens or pixel aspect limits")
        frames.append(
            dict(
                location=(affine @ pose[:, 3]).tolist(),
                rotation=(basis @ pose[:3, :3] @ camera_axes).tolist(),
                lens=lens,
                shift=[(width / 2 - cx) / width, (cy - height / 2) * aspect / width],
                aspect=[max(1, 1 / aspect), max(1, aspect)],
            )
        )
    return dict(
        plate=solve["plate"],
        fps=24,
        frameCount=count,
        scale=scale,
        geometry=solve.get("geometry"),
        setCount=cloud["setCount"],
        subjectCounts=cloud["subjectCounts"],
        transform=affine.tolist(),
        frames=frames,
    )


if __name__ == "__main__":
    try:
        print(json.dumps(describe(Path(sys.argv[1]), json.loads(sys.argv[2])), allow_nan=False))
    except (KeyError, OSError, ValueError) as error:
        print(json.dumps(dict(error=str(error))))
