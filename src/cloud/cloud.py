import json
import os
import sqlite3
import stat
import sys
from contextlib import ExitStack, closing, contextmanager
from pathlib import Path
from tempfile import TemporaryDirectory

import cv2
import numpy as np

from src.conform.plate import decoded_pictures
from src.masks.masks import mask_at
from src.solve.validate import cameras, read_depth

FIELDS = {"xyz": "<f4", "rgb": "|u1", "source": "<u4"}
POINT = np.dtype([(name, dtype, (3,)) for name, dtype in FIELDS.items()])
EDGE_JUMP = 0.05


@contextmanager
def pinned(path, directory=False):
    flags = os.O_DIRECTORY if directory else os.O_NONBLOCK
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | flags)
    try:
        if not directory and not stat.S_ISREG(os.fstat(fd).st_mode):
            raise ValueError(f"Expected a regular file: {path.name}")
        yield Path(f"/proc/self/fd/{fd}")
    finally:
        os.close(fd)


def usable(depth):
    valid = np.isfinite(depth) & (depth > 0)
    edges = np.zeros_like(valid)
    for a, b in ((np.s_[:, :-1], np.s_[:, 1:]), (np.s_[:-1, :], np.s_[1:, :])):
        with np.errstate(invalid="ignore"):
            jump = np.abs(depth[a] - depth[b]) > EDGE_JUMP * np.minimum(depth[a], depth[b])
        edge = valid[a] & valid[b] & jump
        edges[a] |= edge
        edges[b] |= edge
    return valid & ~edges


def unproject(x, y, depth, pose, lens):
    # NumPy adaptation of Vista4D (Apache-2.0), utils/point_cloud/point_cloud.py at
    # 0aebdee6384af74868c1ce392719bbe619a405ef: pixel centres and camera-z (not ray length).
    fx, fy, cx, cy = lens
    local = np.column_stack(((x + 0.5 - cx) * depth / fx, (y + 0.5 - cy) * depth / fy, depth))
    return (np.einsum("ij,nj->ni", pose[:3, :3], local) + pose[:3, 3]).astype("<f4")


def plate_pixels(transform, width, height, plate_size):
    y, x = np.indices((height, width), dtype=np.float64)
    matrix = np.asarray(transform, dtype=np.float64)
    if matrix.shape != (3, 3) or not np.isfinite(matrix).all() or np.linalg.det(matrix) == 0:
        raise ValueError("Invalid solve-to-plate pixel transform")
    u, v, w = np.einsum("ij,jhw->ihw", matrix, [x + 0.5, y + 0.5, np.ones_like(x)])
    with np.errstate(divide="ignore", invalid="ignore"):
        u, v = u / w, v / w
    pw, ph = plate_size
    if not ((u >= 0) & (u < pw) & (v >= 0) & (v < ph)).all():
        raise ValueError("Solve pixel maps outside the prepared plate")
    return u.astype(np.intp), v.astype(np.intp)


def points(selected, depth, pose, lens, picture, pixels, index):
    y, x = np.nonzero(selected)
    u, v = pixels
    rows = np.empty(len(x), dtype=POINT)
    rows["xyz"] = unproject(x, y, depth[y, x], pose, lens)
    rows["rgb"] = picture[v[y, x], u[y, x]]
    rows["source"] = np.column_stack((np.full(len(x), index), x, y))
    if not np.isfinite(rows["xyz"]).all():
        raise ValueError("Point coordinates exceed float32 range")
    return rows


def first_per_voxel(rows, spacing):
    with np.errstate(over="ignore"):
        cells = np.floor(rows["xyz"].astype(np.float64) / spacing)
    if not ((cells >= -(2**63)) & (cells < 2**63)).all():
        raise ValueError("Point spacing is too small for these coordinates")
    keys, first = np.unique(cells.astype(np.int64), axis=0, return_index=True)
    return keys, rows[first]


def write_cloud(prefix, count, batches):
    with ExitStack() as opened:
        files = {}
        for name, dtype in FIELDS.items():
            file = opened.enter_context(prefix.with_name(f"{prefix.name}-{name}.npy").open("xb"))
            np.lib.format.write_array_header_1_0(
                file, dict(descr=dtype, fortran_order=False, shape=(count, 3))
            )
            files[name] = file
        for batch in batches:
            for name, file in files.items():
                file.write(batch[name].tobytes())


def set_batches(db):
    cursor = db.execute("SELECT point FROM voxels")
    while batch := cursor.fetchmany(16384):
        yield np.frombuffer(b"".join(row[0] for row in batch), POINT)


def collect(db, plate, solve, masks, out, settings, record):
    db.execute("PRAGMA cache_size = -32768")
    db.execute("CREATE TABLE voxels (x, y, z, point, PRIMARY KEY (x, y, z)) WITHOUT ROWID")
    width, height = (record["solve"][key] for key in ("width", "height"))
    plate_size = tuple(record["plate"][key] for key in ("width", "height"))
    count = record["frameCount"]
    pixels = plate_pixels(record["pixelTransform"]["solveToPlate"], width, height, plate_size)
    margin = settings["subjectMarginPixels"]
    kernel = cv2.getStructuringElement(cv2.MORPH_RECT, (2 * margin + 1,) * 2)
    spacing = settings["pointSpacing"]
    (out / "subject").mkdir()
    subjects = []
    with ExitStack() as inputs:
        subject_out = inputs.enter_context(pinned(out / "subject", directory=True))
        depths = inputs.enter_context(pinned(solve / "depths", directory=True))
        sky_masks = inputs.enter_context(pinned(masks / "sky", directory=True))
        subject_masks = inputs.enter_context(pinned(masks / "subject", directory=True))
        camera_file = inputs.enter_context(pinned(solve / "cameras.npz"))
        pictures = inputs.enter_context(
            closing(
                decoded_pictures(
                    plate, plate_size, "scale=in_color_matrix=bt709:in_range=tv,format=rgb24"
                )
            )
        )
        for index, ((pose, lens), picture) in enumerate(
            zip(cameras(camera_file, count), pictures, strict=True)
        ):
            name = f"{index:05}"
            with (
                pinned(depths / f"{name}.exr") as exr,
                pinned(sky_masks / f"{name}.png") as sky_file,
                pinned(subject_masks / f"{name}.png") as subject_file,
            ):
                depth = read_depth(exr, width, height).astype(np.float32)
                limit = 2 * width * height + 64 * 1024
                sky = mask_at(sky_file, f"sky/{name}.png", width, height, limit)
                subject = mask_at(subject_file, f"subject/{name}.png", width, height, limit)
            valid = usable(depth) & ~sky
            subject_rows = points(valid & subject, depth, pose, lens, picture, pixels, index)
            if settings["density"] == "preview":
                _, subject_rows = first_per_voxel(subject_rows, spacing)
            write_cloud(subject_out / name, len(subject_rows), [subject_rows])
            subjects.append(len(subject_rows))
            excluded = cv2.dilate(subject.astype(np.uint8), kernel) != 0
            set_rows = points(valid & ~excluded, depth, pose, lens, picture, pixels, index)
            keys, rows = first_per_voxel(set_rows, spacing)
            with db:
                db.executemany(
                    "INSERT OR IGNORE INTO voxels VALUES (?, ?, ?, ?)",
                    ((*map(int, key), row.tobytes()) for key, row in zip(keys, rows, strict=True)),
                )
    (set_count,) = db.execute("SELECT COUNT(*) FROM voxels").fetchone()
    write_cloud(out / "set", set_count, set_batches(db))
    return set_count, subjects


def build(plate, solve, masks, out, settings):
    with pinned(solve / "result.json") as report:
        record = json.loads(report.read_text())
    # The voxel index lives on disk so memory scales with one frame, not the shot's spatial extent.
    with TemporaryDirectory(dir=out) as work, closing(sqlite3.connect(Path(work) / "voxels")) as db:
        set_count, subjects = collect(db, plate, solve, masks, out, settings, record)
    result = dict(
        version=1,
        frameCount=record["frameCount"],
        fps=record["fps"],
        axes=dict(x="right", y="down", z="forward", origin="first camera"),
        scale=record["scale"],
        colorSpace=dict(primaries="bt709", transfer="bt709", range="full", order="RGB"),
        sampling={**settings, "depthEdgeRelativeJump": EDGE_JUMP},
        pixelTransform=record["pixelTransform"],
        sourceColumns=["plateIndex", "solveX", "solveY"],
        setCount=set_count,
        subjectCounts=subjects,
    )
    with (out / "result.json").open("x", encoding="utf-8") as report:
        report.write(json.dumps(result, indent=2) + "\n")


if __name__ == "__main__":
    plate, solve, masks, out, settings = sys.argv[1:]
    cv2.setNumThreads(2)
    try:
        build(plate, Path(solve), Path(masks), Path(out), json.loads(settings))
    except (OSError, ValueError, KeyError, RuntimeError, sqlite3.Error, cv2.error) as error:
        print(str(error))
