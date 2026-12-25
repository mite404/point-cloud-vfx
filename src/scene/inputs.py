import json
import sys
from itertools import accumulate, pairwise
from math import isclose
from pathlib import Path

import cv2
import numpy as np

from src.masks.masks import mask_at
from src.solve.validate import cameras

PREVIEW_LIMIT = 1_000_000
PLY_FIELDS = (
    ("float", "x", "<f4"),
    ("float", "y", "<f4"),
    ("float", "z", "<f4"),
    ("uchar", "red", "u1"),
    ("uchar", "green", "u1"),
    ("uchar", "blue", "u1"),
    ("float", "source_frame", "<f4"),
    ("uchar", "cloud_edge", "u1"),
)
POINT = np.dtype([(name, dtype) for _, name, dtype in PLY_FIELDS])
CODE = np.arange(256) / 255
LINEAR = np.where(CODE < 0.081, CODE / 4.5, ((CODE + 0.099) / 1.099) ** (20 / 9))
SRGB = np.rint(
    255 * np.where(LINEAR <= 0.0031308, 12.92 * LINEAR, 1.055 * LINEAR ** (1 / 2.4) - 0.055)
).astype(np.uint8)


def preview_counts(counts):
    if any(type(count) is not int or count < 0 for count in counts):
        raise ValueError("Cloud point counts must be nonnegative integers")
    total = sum(counts)
    if total <= PREVIEW_LIMIT:
        return counts

    # Reserve a sample per nonempty mesh, then apportion the rest without rounding over budget.
    nonempty = sum(count > 0 for count in counts)
    if nonempty > PREVIEW_LIMIT:
        raise ValueError("The scene has more nonempty clouds than the preview point limit")
    spare = PREVIEW_LIMIT - nonempty
    extras = accumulate((max(0, count - 1) for count in counts), initial=0)
    shares = (extra * spare // (total - nonempty) for extra in extras)
    return [
        int(count > 0) + end - start
        for count, (start, end) in zip(counts, pairwise(shares), strict=True)
    ]


def write_points(root, counts, preview, size, affine):
    width, height = size["width"], size["height"]
    cache = root / "cloud-full"
    cache.mkdir(exist_ok=True)
    for frame, (count, keep) in enumerate(zip(counts, preview, strict=True)):
        prefix = root / ("set" if frame == 0 else f"subject/{frame - 1:05}")
        arrays = []
        for name, dtype in (("xyz", "<f4"), ("rgb", "u1"), ("source", "<u4")):
            rows = np.load(f"{prefix}-{name}.npy", mmap_mode="r", allow_pickle=False)
            if rows.shape != (count, 3) or rows.dtype != np.dtype(dtype):
                raise ValueError(f"Unexpected point layout: {prefix.name}-{name}.npy")
            arrays.append(rows)
        xyz, rgb, source = arrays
        if frame:
            matte = mask_at(
                prefix.with_suffix(".png"), prefix.name, width, height, 2 * width * height + 65536
            )
            interior = cv2.erode(
                matte.astype(np.uint8),
                np.ones((3, 3), np.uint8),
                borderType=cv2.BORDER_CONSTANT,
                borderValue=0,
            )
        path = cache / (f"frame-{frame}.ply" if frame else "set.ply")
        header = (
            f"ply\nformat binary_little_endian 1.0\nelement vertex {count}\n"
            + "".join(f"property {kind} {name}\n" for kind, name, _ in PLY_FIELDS)
            + "end_header\n"
        ).encode("ascii")
        with path.open("wb") as out:
            out.write(header)
            for start in range(0, count, 262144):
                part = slice(start, start + 262144)
                rows = np.zeros(len(xyz[part]), dtype=POINT)
                for column, axis in enumerate("xyz"):
                    rows[axis] = (
                        np.einsum("ij,j->i", xyz[part], affine[column, :3]) + affine[column, 3]
                    )
                rows["red"], rows["green"], rows["blue"] = SRGB[rgb[part]].T
                source_frame, x, y = source[part].T
                rows["source_frame"] = source_frame
                if frame:
                    if (
                        np.any(source_frame != frame - 1)
                        or np.any(x >= width)
                        or np.any(y >= height)
                    ):
                        raise ValueError(f"Subject points outside source frame {frame - 1}")
                    rows["cloud_edge"] = 1 - interior[y, x]
                rows.tofile(out)
        # ponytail: sample ordered rows; use spatial voxels if rows alias in preview.
        with Path(f"{prefix}-preview.bin").open("wb") as out:
            if keep:
                points = np.memmap(path, dtype=POINT, mode="r", offset=len(header), shape=(count,))
                points[np.arange(keep, dtype=np.int64) * count // keep].tofile(out)
                del points


def scene_transform(settings):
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
    if "distance" in settings:
        distance = settings["distance"]
        length = np.linalg.norm(np.asarray(distance["toPoint"]) - distance["fromPoint"])
        if not np.isfinite(length) or length == 0:
            raise ValueError("Scale anchor endpoints must be a finite, nonzero distance apart")
        factor = distance["metres"] / length
    return basis, origin, factor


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

    basis, origin, factor = scene_transform(settings)
    scale = dict(units=solve["scale"]["units"])
    if "distance" in settings:
        scale = dict(units="metres", metresPerUnit=factor)
    elif scale["units"] == "metres":
        scale["metresPerUnit"] = 1  # The solve already used metres.
    affine = np.column_stack((basis * factor, -(basis @ origin) * factor))

    width, height = (solve["plate"][k] for k in ("width", "height"))
    # Horizontal sensor fit uses the plate width even for portrait plates.
    # Pi3X local +Y/+Z become camera-local -Y/-Z in Blender.
    camera_axes = np.diag([1, -1, -1])
    frames = []
    aspect = 1.0
    for frame, (pose, k) in enumerate(cameras(root / "cameras.npz", count), start=1):
        fx, fy = pixel.diagonal()[:2] * k[:2]
        cx, cy = (pixel @ [*k[2:], 1])[:2]
        lens = 36 * fx / width
        if not np.isfinite([*pose.ravel(), fx, fy, cx, cy]).all() or fx <= 0 or fy <= 0:
            raise ValueError("Non-finite camera or non-positive focal length")
        ratio = fx / fy
        if frame == 1:
            aspect = ratio
        # Blender uses one scene aspect. Allow float32 rounding in the solve intrinsics.
        if not isclose(ratio, aspect, rel_tol=1e-6):
            raise ValueError(
                f"Camera frame {frame}: focal ratio fx/fy changed from {aspect:.9g} to "
                f"{ratio:.9g}; Blender requires a constant ratio"
            )
        if not 1 / 200 <= aspect <= 200 or lens < 1:
            raise ValueError("Camera intrinsics fall outside Blender lens or pixel aspect limits")
        frames.append(
            dict(
                location=(affine @ pose[:, 3]).tolist(),
                rotation=(basis @ pose[:3, :3] @ camera_axes).tolist(),
                lens=lens,
                shift=[(width / 2 - cx) / width, (cy - height / 2) * aspect / width],
            )
        )
    counts = [cloud["setCount"], *cloud["subjectCounts"]]
    preview = preview_counts(counts)
    set_count, *subjects = preview
    write_points(root, counts, preview, solve["solve"], affine)
    return dict(
        plate=solve["plate"],
        fps=24,
        frameCount=count,
        scale=scale,
        geometry=solve.get("geometry"),
        setCount=cloud["setCount"],
        subjectCounts=cloud["subjectCounts"],
        preview=dict(setCount=set_count, subjectCounts=subjects),
        aspect=[max(1, 1 / aspect), max(1, aspect)],
        frames=frames,
    )


if __name__ == "__main__":
    try:
        print(json.dumps(describe(Path(sys.argv[1]), json.loads(sys.argv[2])), allow_nan=False))
    except (KeyError, OSError, ValueError) as error:
        print(json.dumps(dict(error=str(error))))
