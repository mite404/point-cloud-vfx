import hashlib
import json
import shutil
import subprocess
import sys
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory

import cv2
import numpy as np
import OpenEXR

from src.conform.plate import decoded_pictures

WIDTH, HEIGHT, COUNT = 1280, 720, 73
TAKE_A = "4bd91ddd539a1ea1c4996fc6c0b35afab4452375e1f0ba920d3f6da650f180df"


def prepare(master, work):
    with master.open("rb") as source:
        if hashlib.file_digest(source, "sha256").hexdigest() != TAKE_A:
            raise ValueError("Expected the checksum-pinned Mixkit Take A master")
    shutil.copyfile(master, work / "take.mp4")
    (work / "shot.json").write_text(
        json.dumps(
            dict(
                version=1,
                source="take.mp4",
                conform=dict(
                    startSeconds=0,
                    frameCount=COUNT,
                    crop=dict(x=320, y=180, width=WIDTH, height=HEIGHT),
                ),
            )
        )
    )
    result = subprocess.check_output(["bun", "run", "shot", "run", str(work), "prepare"])
    mapping = work / json.loads(result)["stages"]["prepare"]["output"]
    return mapping.with_name("plate.mov")


def make_up_geometry(work):
    for name in ("solve/depths", "masks/subject", "masks/sky"):
        (work / name).mkdir(parents=True)
    solve = work / "solve"
    poses = np.tile(np.eye(4), (COUNT, 1, 1))
    poses[:, 0, 3] = np.arange(COUNT) * 0.008
    np.savez(
        solve / "cameras.npz",
        cam_c2w=poses,
        intrinsics=np.tile(
            [1120, 1080, WIDTH / 2, HEIGHT / 2],
            (COUNT, 1),
        ),
    )
    size = dict(width=WIDTH, height=HEIGHT)
    (solve / "result.json").write_text(
        json.dumps(
            dict(
                geometry="made-up; not a reconstruction",
                frameCount=COUNT,
                fps=24,
                plate=size,
                solve=size,
                scale=dict(units="relative"),
                pixelTransform=dict(solveToPlate=np.eye(3).tolist()),
            )
        )
    )
    sky = np.zeros((HEIGHT, WIDTH), np.uint8)
    sky[:70] = 255
    for i in range(COUNT):
        subject = np.zeros_like(sky)
        left = 300 + i * 5
        subject[190:620, left : left + 200] = 255
        depth = np.full(sky.shape, 4, dtype=np.float16)
        depth[:, WIDTH // 2 :] = 6
        depth[subject != 0] = 2
        with OpenEXR.File({}, {"Y": depth}) as exr:
            exr.write(str(solve / f"depths/{i:05}.exr"))
        for name, matte in (("subject", subject), ("sky", sky)):
            assert cv2.imwrite(str(work / f"masks/{name}/{i:05}.png"), matte)


def verify_colours(plate, out):
    set_source = np.load(out / "set-source.npy")
    set_rgb = np.load(out / "set-rgb.npy")
    checked = 0
    with closing(
        decoded_pictures(
            plate, (WIDTH, HEIGHT), "scale=in_color_matrix=bt709:in_range=tv,format=rgb24"
        )
    ) as frames:
        for i, picture in enumerate(frames):
            selected = set_source[:, 0] == i
            x, y = set_source[selected, 1:].T
            np.testing.assert_array_equal(set_rgb[selected], picture[y, x])
            subject = out / f"subject/{i:05}"
            index, x, y = np.load(f"{subject}-source.npy").T
            assert np.all(index == i)
            np.testing.assert_array_equal(np.load(f"{subject}-rgb.npy"), picture[y, x])
            checked += selected.sum() + len(x)
    return int(checked)


def measure(plate, work, density, spacing):
    out = work / density
    out.mkdir()
    timer = work / "time.txt"
    reply = subprocess.check_output(
        [
            "/usr/bin/time",
            "-f",
            "%e %M",
            "-o",
            str(timer),
            sys.executable,
            "-B",
            "-m",
            "src.cloud.cloud",
            str(plate),
            str(work / "solve"),
            str(work / "masks"),
            str(out),
            json.dumps(
                dict(density=density, pointSpacing=spacing, subjectMarginPixels=3, cleanEdges=False)
            ),
        ],
        text=True,
    )
    if reply.strip():
        raise ValueError(reply.strip())
    seconds, kib = timer.read_text().split()
    record = json.loads((out / "result.json").read_text())
    total = record["setCount"] + sum(record["subjectCounts"])
    assert verify_colours(plate, out) == total
    print(
        json.dumps(
            dict(
                geometry="made-up; not a reconstruction",
                density=density,
                pointSpacing=spacing,
                frames=COUNT,
                width=WIDTH,
                height=HEIGHT,
                setPoints=record["setCount"],
                subjectPoints=sum(record["subjectCounts"]),
                exactColourMatches=total,
                diskBytes=sum(path.stat().st_size for path in out.rglob("*") if path.is_file()),
                seconds=float(seconds),
                peakRssKiB=int(kib),
            )
        ),
        flush=True,
    )


if __name__ == "__main__":
    scratch = Path(".amp/in").resolve()
    scratch.mkdir(parents=True, exist_ok=True)
    master = Path(sys.argv[1] if len(sys.argv) > 1 else "shots/source/mixkit-43213.mp4")
    with TemporaryDirectory(dir=scratch, prefix="made-up-cloud-") as temp:
        work = Path(temp)
        take = prepare(master, work)
        make_up_geometry(work)
        for mode, step in (("preview", 0.04), ("full", 0.01)):
            measure(take, work, mode, step)
