import argparse
import json
import os
import signal
import subprocess
import sys
from pathlib import Path

import numpy as np
import OpenEXR

# Units per frame, measured from the windows growing 2.9% over Take A's 73 frames.
TAKE_A_PUSH_IN = np.array([0.00017, 0.000245, 0.00157])

parser = argparse.ArgumentParser()
for option in ("video_path", "output_folder", "pi3_model_id", "recon_method", "scene_scale"):
    parser.add_argument(f"--{option}", required=True)
for option in ("height", "width", "num_frames", "pi3_pixel_limit"):
    parser.add_argument(f"--{option}", type=int, required=True)
parser.add_argument("--seg_keywords", nargs="*", required=True)
args = parser.parse_args()
dest = Path(args.output_folder)
mode = os.getenv("TEST_SOLVE_MODE", "")
(dest / "fixture.json").write_text(
    json.dumps({**vars(args), "pid": os.getpid(), "offline": os.getenv("HF_HUB_OFFLINE")})
)
print("fixture started", flush=True)
if mode == "wait":
    signal.pause()
if mode == "exit":
    raise SystemExit(22)
if mode == "network":
    result = subprocess.run(
        [
            sys.executable,
            "-c",
            "import socket; "
            "socket.socket(socket.AF_INET, socket.SOCK_DGRAM).connect(('127.0.0.1', 9))",
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    if result.returncode:
        print(result.stderr)
        raise SystemExit(23)

n, h, w = args.num_frames, args.height, args.width
video = dest / "video.mp4"
command = ["ffmpeg", "-v", "error", "-i", args.video_path, "-an"]
if mode == "121":
    command += ["-vf", f"tpad=stop_mode=clone:stop={121 - n}"]
elif mode == "short":
    command += ["-frames:v", str(n - 1)]
elif mode == "size":
    command += ["-vf", f"scale={w + 2}:{h}"]
elif mode == "crop":
    command += ["-vf", f"crop={w - 16}:{h - 8},scale={w}:{h}"]
elif mode == "duplicate":
    command += ["-vf", "shuffleframes=0 0 2"]
elif mode == "late":
    command += ["-vf", f"tpad=start_mode=clone:start=1,trim=end_frame={n}"]
elif mode == "colour":
    command += ["-vf", "format=yuv420p,lutyuv=u=val+40:v=val-20"]
subprocess.run([*command, "-c:v", "libx264", "-threads", "1", str(video)], check=True)

(dest / "depths").mkdir()
for index in range(n):
    if mode == "gap" and index == 1:
        continue
    depth = np.full((h, w), index + 1, dtype=np.float16)
    if mode == "take-a":
        # A flat set 4 units away and one box around the dancer, so the real clip stays readable.
        depth[:] = 4 - index * TAKE_A_PUSH_IN[2]
        depth[420 * h // 1080 : 770 * h // 1080, 790 * w // 1920 : 1000 * w // 1920] = 2
    if mode == "nan" and index == 1:
        depth[0, 0] = np.nan
    if mode == "unusable" and index == 1:
        depth[:, :-1] = 0
    with OpenEXR.File({}, {"Y": depth}) as exr:
        exr.write(str(dest / "depths" / f"{index:05}.exr"))
if mode == "extra":
    (dest / "depths" / f"{n:05}.exr").write_bytes((dest / "depths/00000.exr").read_bytes())

poses = np.repeat(np.eye(4)[None], n, axis=0)
poses[:, 0, 3] = np.arange(n) * 0.25
intrinsics = np.tile([w * 1.1, h * 1.2, w / 2, h / 2], (n, 1))
if mode == "take-a":
    poses[:, :3, 3] = np.arange(n)[:, None] * TAKE_A_PUSH_IN
    intrinsics[:, :2] = [w * 1120 / 1920, h]
if mode == "focal":
    intrinsics[1, 0] *= -1
if mode == "principal":
    # 72 x 48 rounds to 70 x 42 at the pinned network's multiple of 14.
    intrinsics[1, 2:] = [35, 21]
if mode == "rotation":
    poses[1, 0, 0] *= 2
if mode == "pose-count":
    poses = poses[:-1]
np.savez(dest / "cameras.npz", cam_c2w=poses, intrinsics=intrinsics)
