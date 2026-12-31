import json
import os
import stat
import sys
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, closing, contextmanager
from pathlib import Path
from tempfile import TemporaryFile

import cv2
import numpy as np

from src.cloud.edges import EDGE_JUMP, REACH, clean_set, clean_subject, grow, scaled, usable
from src.conform.plate import decoded_pictures
from src.masks.masks import mask_at
from src.solve.validate import cameras, read_depth

FIELDS = {"xyz": "<f4", "rgb": "|u1", "source": "<u4"}
POINT = np.dtype([(name, dtype, (3,)) for name, dtype in FIELDS.items()])
# Three 21-bit voxel coordinates fit in one integer, which sorts far faster than a row of three.
PACKED = 2**20
# Frames in progress at once. Each one adds memory, so this stays below what a big CPU could run.
WORKERS = min(4, os.cpu_count() or 1)


@contextmanager
def pinned(path, directory=False):
    flags = os.O_DIRECTORY if directory else os.O_NONBLOCK
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | flags)
    try:
        info = os.fstat(fd)
        if not directory and not stat.S_ISREG(info.st_mode):
            raise ValueError(f"Expected a regular file: {path.name}")
        # macOS has no /proc, but it can address an open file by volume and inode.
        mac = sys.platform == "darwin"
        yield Path(f"/.vol/{info.st_dev}/{info.st_ino}" if mac else f"/proc/self/fd/{fd}")
    finally:
        os.close(fd)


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


def points(selected, depth, pose, lens, colours, index):
    y, x = np.nonzero(selected)
    rows = np.empty(len(x), dtype=POINT)
    rows["xyz"] = unproject(x, y, depth[y, x], pose, lens)
    rows["rgb"] = colours[y, x]
    rows["source"] = np.column_stack((np.full(len(x), index), x, y))
    if not np.isfinite(rows["xyz"]).all():
        raise ValueError("Point coordinates exceed float32 range")
    return rows


def voxel_cells(rows, spacing):
    with np.errstate(over="ignore"):
        cells = np.floor(rows["xyz"].astype(np.float64) / spacing)
    if not ((cells >= -(2**63)) & (cells < 2**63)).all():
        raise ValueError("Point spacing is too small for these coordinates")
    return cells.astype(np.int64)


def fits(cells):
    return ((cells >= -PACKED) & (cells < PACKED)).all()


def pack(cells):
    """Turns each cell into one integer that sorts like its x, y and z. Needs cells that fit."""
    x, y, z = (cells + PACKED).T
    return x << 42 | y << 21 | z


def unpack(keys):
    return (
        np.column_stack((keys >> 42, keys >> 21 & 2 * PACKED - 1, keys & 2 * PACKED - 1)) - PACKED
    )


def wide(cells):
    """Gives cells beyond the packed range a slower key with the same order."""
    return np.ascontiguousarray(cells).view([(axis, np.int64) for axis in "xyz"]).ravel()


def first_per_voxel(rows, spacing):
    cells = voxel_cells(rows, spacing)
    _, first = np.unique(pack(cells) if fits(cells) else wide(cells), return_index=True)
    return rows[first]


class Voxels:
    """Keeps the first point added to each voxel. Points wait in a file, their keys in memory."""

    def __init__(self, file, spacing):
        self.file, self.spacing, self.key = file, spacing, pack
        self.known = np.empty(0, np.int64)
        self.added = [self.known]

    def add(self, rows):
        cells = voxel_cells(rows, self.spacing)
        if self.key is pack and not fits(cells):
            self.key = wide
            self.known = wide(unpack(self.known))
            self.added = [wide(unpack(keys)) for keys in self.added]
        keys, first = np.unique(self.key(cells), return_index=True)
        at = np.searchsorted(self.known, keys)
        new = at == len(self.known)
        new[~new] = self.known[at[~new]] != keys[~new]
        self.file.write(rows[first[new]].tobytes())
        self.added.append(keys[new])
        self.known = np.insert(self.known, at[new], keys[new])

    def batches(self):
        """Yields the kept points in voxel order."""
        order = np.argsort(np.concatenate(self.added))
        if not len(order):
            return
        self.file.flush()
        points = np.memmap(self.file, POINT, "r")
        for start in range(0, len(order), 2**18):
            yield points[order[start : start + 2**18]]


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


def frame_points(plate_view, inputs, pixels, settings):
    """Places one frame's performer and set points. Runs beside other frames."""
    index, ((pose, lens), picture) = plate_view
    depths, sky_masks, subject_masks = inputs
    u, v = pixels
    height, width = u.shape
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
    colours = picture[v, u]
    if settings["cleanEdges"]:
        set_depth, in_set, set_colours, outline = clean_set(depth, colours)
        subject_depth, in_subject = clean_subject(depth, set_depth, subject, colours)
        # Near the performer an outline can snap onto them and leave a ghost in the set.
        in_set &= ~(outline & grow(subject, 2 * scaled(REACH, depth.shape)))
    else:
        subject_depth, set_depth, set_colours = depth, depth, colours
        in_set = usable(depth)
        in_subject = in_set & subject
    subject_rows = points(in_subject & ~sky, subject_depth, pose, lens, colours, index)
    if settings["density"] == "preview":
        subject_rows = first_per_voxel(subject_rows, settings["pointSpacing"])
    kernel = cv2.getStructuringElement(
        cv2.MORPH_RECT, (2 * settings["subjectMarginPixels"] + 1,) * 2
    )
    excluded = cv2.dilate(subject.astype(np.uint8), kernel) != 0
    in_set &= ~sky & ~excluded
    return subject_rows, points(in_set, set_depth, pose, lens, set_colours, index)


def in_order(work, items):
    """Runs `work` on up to WORKERS items at once and yields the results in the items' order."""
    with ThreadPoolExecutor(WORKERS) as pool:
        waiting = deque()
        for item in items:
            waiting.append(pool.submit(work, item))
            if len(waiting) == WORKERS:
                yield waiting.popleft().result()
        while waiting:
            yield waiting.popleft().result()


def collect(voxels, plate, solve, masks, out, settings, record):
    width, height = (record["solve"][key] for key in ("width", "height"))
    plate_size = tuple(record["plate"][key] for key in ("width", "height"))
    count = record["frameCount"]
    pixels = plate_pixels(record["pixelTransform"]["solveToPlate"], width, height, plate_size)
    (out / "subject").mkdir()
    subjects = []
    with ExitStack() as opened:
        subject_out = opened.enter_context(pinned(out / "subject", directory=True))
        folders = [
            opened.enter_context(pinned(folder, directory=True))
            for folder in (solve / "depths", masks / "sky", masks / "subject")
        ]
        camera_file = opened.enter_context(pinned(solve / "cameras.npz"))
        pictures = opened.enter_context(
            closing(
                decoded_pictures(
                    plate, plate_size, "scale=in_color_matrix=bt709:in_range=tv,format=rgb24"
                )
            )
        )
        views = enumerate(zip(cameras(camera_file, count), pictures, strict=True))
        frames = opened.enter_context(
            closing(in_order(lambda view: frame_points(view, folders, pixels, settings), views))
        )
        for index, (subject_rows, set_rows) in enumerate(frames):
            write_cloud(subject_out / f"{index:05}", len(subject_rows), [subject_rows])
            subjects.append(len(subject_rows))
            voxels.add(set_rows)
    set_count = len(voxels.known)
    write_cloud(out / "set", set_count, voxels.batches())
    return set_count, subjects


def build(plate, solve, masks, out, settings):
    with pinned(solve / "result.json") as report:
        record = json.loads(report.read_text())
    # The file has no name, so nothing in the shot tree can replace it.
    with TemporaryFile() as spill:
        voxels = Voxels(spill, settings["pointSpacing"])
        set_count, subjects = collect(voxels, plate, solve, masks, out, settings, record)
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
    except (OSError, ValueError, KeyError, RuntimeError, cv2.error) as error:
        print(str(error))
