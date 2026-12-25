"""Drives real footage through the shot runner, then judges the point cloud picture.

Run from the repository root:
  PYTHONPATH=. uv run --locked --offline python -B .agents/skills/verify-shot/scripts/take_a.py \
    run <new-evidence-dir>
  PYTHONPATH=. uv run --locked --offline python -B .agents/skills/verify-shot/scripts/take_a.py \
    judge <guide-frames-dir | preview-master.mov> <plate.mov> <sheet.jpg>
"""

import json
import subprocess
import sys
import time
from pathlib import Path

import cv2
import numpy as np
import OpenEXR

from scripts.measure_cloud import COUNT, HEIGHT, WIDTH, make_up_geometry, prepare
from src.scene.inputs import SRGB
from src.scene.reshoot_test import write_manifest
from src.scene.scene_test import seed, shot

TAKE_A = Path("shots/source/mixkit-43213.mp4")
# The dancer stays inside this box of the cropped plate for all 73 frames.
DANCER = np.s_[240:590, 470:680]
# The windows grow 2.9% over the shot: a slow push-in towards a wall 4 units away.
PUSH_IN = np.array([0.00017, 0.000245, 0.00157])
SAMPLES = (0, 20, 44, 72)
MAX_ERROR = 6  # Mean 8-bit levels. Measured: readable 0.5 to 3.6, wrong camera speed 11.7 to 17.2.


def stand_in_solve(root):
    """Replaces the GPU solve and mattes with a flat set and one matte that covers the dancer."""
    make_up_geometry(root)
    with np.load(root / "solve/cameras.npz") as saved:
        cameras = dict(saved)
    cameras["cam_c2w"][:, :3, 3] = np.arange(COUNT)[:, None] * PUSH_IN
    np.savez(root / "solve/cameras.npz", **cameras)
    matte = np.zeros((HEIGHT, WIDTH), np.uint8)
    matte[DANCER] = 255
    for i in range(COUNT):
        depth = np.where(matte, 2, 4 - i * PUSH_IN[2]).astype(np.float16)
        with OpenEXR.File({}, {"Y": depth}) as exr:
            exr.write(str(root / f"solve/depths/{i:05}.exr"))
        assert cv2.imwrite(str(root / f"masks/subject/{i:05}.png"), matte)
        assert cv2.imwrite(str(root / f"masks/sky/{i:05}.png"), np.zeros_like(matte))
    names = [f"{i:05}" for i in range(COUNT)]
    depths = [f"depths/{name}.exr" for name in names]
    seed(root, "solve", ["result.json", "solve.log", "video.mp4", "cameras.npz", *depths])
    layers = [f"{layer}/{name}.png" for layer in ("subject", "sky", "overlays") for name in names]
    seed(root, "masks", ["result.json", *layers])


def plate_frames(path, size):
    video = cv2.VideoCapture(str(path))
    try:
        while True:
            ok, image = video.read()
            if not ok:
                return
            # The guide stores sRGB; the plate is BT.709.
            yield cv2.resize(SRGB[image], size, interpolation=cv2.INTER_AREA)
    finally:
        video.release()


def judged_area(plate, size):
    """The central 1280 x 720 of the plate, where MAX_ERROR was measured.

    The stand-in set is one flat wall. Towards the edges of the full frame the real floor and near
    columns move up to 90 pixels further than that wall, which says nothing about the runner.
    """
    video = cv2.VideoCapture(str(plate))
    full = [video.get(key) for key in (cv2.CAP_PROP_FRAME_WIDTH, cv2.CAP_PROP_FRAME_HEIGHT)]
    video.release()
    x, y = (
        max(0, round(side * (1 - kept / whole) / 2))
        for side, kept, whole in zip(size, (WIDTH, HEIGHT), full, strict=True)
    )
    return np.s_[y : size[1] - y, x : size[0] - x]


def guide_frames(folder):
    """Lists the guide's picture and the pixels its points cover, for every frame."""
    return [
        (
            cv2.imread(str(path)),
            cv2.imread(str(path).replace("-colour", "-coverage"), cv2.IMREAD_GRAYSCALE) > 127,
        )
        for path in sorted(folder.glob("*-colour.png"))
    ]


def write_comparison(source, pictures, name, path):
    """Plays the plate on the left and the result on the right, locked to the same frame."""
    height, width = source[0].shape[:2]
    label = "fontsize=20:fontcolor=white:box=1:boxcolor=black@0.6:boxborderw=6:y=10"
    # Both halves are sRGB here, so they are converted to BT.709 together.
    filters = (
        "scale=out_color_matrix=bt709:out_range=pc,format=yuv444p10le,"
        "colorspace=ispace=bt709:iprimaries=bt709:itrc=iec61966-2-1:irange=pc"
        ":all=bt709:range=tv:format=yuv420p,"
        f"drawtext=text='original  frame %{{n}}':x=10:{label},"
        f"drawtext=text='{name}  frame %{{n}}':x={width}+10:{label}"
    )
    command = ["ffmpeg", "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "bgr24"]
    command += ["-video_size", f"{2 * width}x{height}", "-framerate", "24", "-i", "pipe:0"]
    command += ["-vf", filters, "-c:v", "libx264", "-crf", "16", "-movflags", "+faststart"]
    pairs = [np.hstack([a, b]) for a, (b, _) in zip(source, pictures, strict=True)]
    subprocess.run([*command, str(path)], input=np.stack(pairs).tobytes(), check=True)


def judge(result, plate, sheet):
    """Fails unless the source-camera guide or neutral master looks like the plate."""
    if result.is_dir():
        name, pictures = "point cloud", guide_frames(result)
    else:
        master = plate_frames(result, (768, 432))
        name, pictures = "master", [(p, np.full(p.shape[:2], True)) for p in master]
    size = pictures[0][0].shape[1::-1]
    area = judged_area(plate, size)
    source = list(plate_frames(plate, size))
    movie = sheet.with_suffix(".mp4")
    write_comparison(source, pictures, name, movie)
    errors, late, rows = [], [], []
    for i in SAMPLES:
        cloud, covered = pictures[i]

        def error(index, cloud=cloud, covered=covered):
            # A small blur compares the picture, not the gaps between points.
            pair = [cv2.GaussianBlur(p, (0, 0), 2).astype(float) for p in (cloud, source[index])]
            return float(np.abs(pair[0] - pair[1])[area][covered[area]].mean())

        errors.append(round(error(i), 1))
        near = [j for j in (i - 9, i, i + 9) if 0 <= j < len(source)]
        if min(near, key=error) != i:
            late.append(i)
        rows.append(np.hstack([source[i], cloud]))
    cv2.imwrite(str(sheet), np.vstack(rows), [cv2.IMWRITE_JPEG_QUALITY, 90])
    report = dict(
        meanError=errors, limit=MAX_ERROR, wrongFrame=late, sheet=str(sheet), movie=str(movie)
    )
    print(json.dumps(report), flush=True)
    if late or max(errors) > MAX_ERROR:
        raise SystemExit("FAIL: the picture does not look like the plate. Open the sheet.")


def run(evidence):
    evidence.mkdir(parents=True)
    root = evidence / "shot"
    root.mkdir()
    prepare(TAKE_A, root)
    stand_in_solve(root)
    write_manifest(root, guide=dict(percentage=50))
    key = shot(root, "run", "coverage")["stages"]["guide"]["inputHash"]
    write_manifest(root, sceneApproval=dict(inputHash=key, approvedBy="verify-shot"))
    for stage in ("guide", "pair"):
        started = time.monotonic()
        stages = shot(root, "run", stage)["stages"]
        assert stages[stage]["state"] == "verified", stages[stage]
        print(json.dumps(dict(stage=stage, seconds=round(time.monotonic() - started, 1))))
    before = (root / stages["guide"]["output"]).stat().st_mtime_ns
    resumed = shot(root, "resume", "guide")["stages"]["guide"]
    assert (root / resumed["output"]).stat().st_mtime_ns == before, "a verified guide ran again"
    pair = json.loads((root / stages["pair"]["output"]).read_text())
    assert pair["frameCount"] == COUNT, pair["frameCount"]
    plate = (root / stages["prepare"]["output"]).with_name("plate.mov")
    judge((root / stages["guide"]["output"]).with_name("frames"), plate, evidence / "sheet.jpg")
    print("PASS")


if __name__ == "__main__":
    match sys.argv[1:]:
        case ["run", evidence]:
            run(Path(evidence).resolve())
        case ["judge", result, plate, sheet]:
            judge(Path(result), Path(plate), Path(sheet))
        case _:
            raise SystemExit(__doc__)
